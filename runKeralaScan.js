const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { callGroqWithFallback, FALLBACK_MODELS, INTER_CALL_DELAY_MS } = require('./groqHelper');
const { sendTelegramAlert, sendHighMatchAlerts } = require('./telegramHelper');
const { cleanupOldResults, pruneExpiredSeenJobs } = require('./cleanupHelper');
const { isCompanyIgnored, isUrlIgnored, shouldIgnoreJob } = require('./appliedFilter');
const {
  MIN_MATCH_SCORE,
  isBlockedJobTitle,
  isQaTitleCandidate,
  isExperienceMatch,
  meetsMatchScoreThreshold,
  extractHrEmail,
  isKeralaOrIndiaRemote,
  getTodayIstInfo,
  isPortalListingActive
} = require('./filterHelpers');
const {
  USER_AGENT,
  MAX_TEXT_CHARS,
  stripHtml,
  extractRelevantJdText,
  resolveOfficialApplyLink,
  fetchAllAtsCompanies
} = require('./atsHelper');
const { processHighMatchResumes } = require('./resumeHelper');

// File paths
const ATS_COMPANIES_FILE = path.join(__dirname, 'kerala_ats_companies.json');
const ARCHIVE_CSV_FILE = path.join(__dirname, 'kerala_jobs_archive.csv');
const SEEN_JOBS_FILE = path.join(__dirname, 'kerala_seen_jobs.json');
const RESULTS_DIR = path.join(__dirname, 'results');

const PORTAL_TIMEOUT_MS = 25000;
const DETAIL_TIMEOUT_MS = 18000;

const PORTAL_HOST_SET = new Set([
  'infopark.in',
  'www.infopark.in',
  'technopark.in',
  'www.technopark.in',
  'technopark.org',
  'www.technopark.org',
  'cyberparks.in',
  'www.cyberparks.in',
  'ulcyberpark.com',
  'www.ulcyberpark.com'
]);

/**
 * Returns today's date in IST formatted as YYYY-MM-DD.
 */
function getIstDateKey() {
  return getTodayIstInfo().key;
}

/**
 * Escapes a string for safe CSV output.
 */
function escapeCsv(value) {
  if (value === null || value === undefined) return '""';
  let str = String(value).replace(/\r\n|\r|\n/g, ' ').trim();
  if (str.includes('"') || str.includes(',')) {
    str = '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

/**
 * Escapes special Markdown characters.
 */
function escapeMd(str) {
  if (!str) return '';
  return String(str)
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ')
    .trim();
}

/**
 * Normalizes a job URL to serve as a robust unique fingerprint.
 */
function normalizeJobUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    let clean = rawUrl.trim();
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
      clean = 'https://' + clean;
    }
    const u = new URL(clean);
    u.hash = '';

    const trackingParams = [
      'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
      'ref', 'source', 'fbclid', 'gclid', 'trk', 'tracking', '_branch_match_id'
    ];
    for (const p of trackingParams) {
      u.searchParams.delete(p);
    }

    const pathname = u.pathname.replace(/\/+$/, '') || '';
    const search = u.searchParams.toString();
    const cleanSearch = search ? `?${search}` : '';

    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${cleanSearch}`;
  } catch {
    return String(rawUrl).split('#')[0].replace(/\/+$/, '').toLowerCase().trim();
  }
}

/**
 * Computes deduplication keys using lowercased companyName+jobTitle and underlying job URL.
 */
function computeFingerprints(job) {
  const underlyingUrl = job.underlyingUrl || job.atsJobUrl || job.directJobLink || job.directJobUrl || '';
  const urlKey = normalizeJobUrl(underlyingUrl);
  const normCompany = (job.companyName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const normTitle = (job.jobTitle || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const titleKey = `${normCompany}:::${normTitle}`;
  return { urlKey, titleKey };
}

function isPortalDomainUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return PORTAL_HOST_SET.has(host);
  } catch {
    return false;
  }
}

function isSocialOrShareLink(rawUrl) {
  return /(facebook\.com|twitter\.com|x\.com|linkedin\.com\/share|whatsapp\.com|t\.me\/share|instagram\.com|youtube\.com|mailto:|tel:|javascript:|#)/i.test(
    rawUrl || ''
  );
}

/**
 * Loads seen_jobs.json and prunes entries strictly older than 60 days.
 */
function loadAndPruneSeenJobs(dateKey) {
  let seenJobs = [];
  if (fs.existsSync(SEEN_JOBS_FILE)) {
    try {
      seenJobs = JSON.parse(fs.readFileSync(SEEN_JOBS_FILE, 'utf8'));
      if (!Array.isArray(seenJobs)) seenJobs = [];
    } catch {
      seenJobs = [];
    }
  }

  const pruned = pruneExpiredSeenJobs(seenJobs, dateKey, 60);
  const seenFingerprints = new Set();
  for (const item of pruned.activeSeenJobs) {
    if (item.urlKey) seenFingerprints.add(item.urlKey);
    if (item.titleKey) seenFingerprints.add(item.titleKey);
    if (item.fingerprint) seenFingerprints.add(item.fingerprint);
  }
  return { seenJobs: pruned.activeSeenJobs, seenFingerprints };
}

// =========================================================================
// TIER 1: 4 OFFICIAL KERALA IT PARK JOB PORTALS
// =========================================================================

async function scrapeInfoparkPortal(context, runErrors) {
  const listings = [];
  const page = await context.newPage();
  const visitedPages = new Set();
  let nextUrl = 'https://infopark.in/companies-job';
  let pageCount = 0;

  try {
    while (nextUrl && !visitedPages.has(nextUrl) && pageCount < 25) {
      visitedPages.add(nextUrl);
      pageCount++;
      await page.goto(nextUrl, { waitUntil: 'domcontentloaded', timeout: PORTAL_TIMEOUT_MS });
      await page.waitForTimeout(800);

      const pageData = await page.evaluate(() => {
        const cards = [];
        document.querySelectorAll('.company-area.job-area').forEach(card => {
          const linkEl =
            card.querySelector('a[href*="/jobs/"]') ||
            card.querySelector('h4 a, h3 a, h5 a, .job-title a') ||
            card.querySelector('a[href]');
          const compEl = card.querySelector('.job-comp-name');
          const text = (card.innerText || '').replace(/\s+/g, ' ').trim();

          const createdMatch = text.match(/Created\s*Date\s*:?\s*([0-9A-Za-z-/, ]+?)(?=\s+End\s*Date|$)/i);
          const endMatch = text.match(/End\s*Date\s*:?\s*([0-9A-Za-z-/, ]+?)(?=\s+View|\s+Apply|$)/i);

          let title = (linkEl?.innerText || '').trim();
          if (!title) {
            const heading = card.querySelector('h1, h2, h3, h4, h5');
            title = (heading?.innerText || '').trim();
          }

          if (title && linkEl?.href) {
            cards.push({
              jobTitle: title,
              companyName: (compEl?.innerText || '').trim() || 'Infopark Company',
              postedDateStr: createdMatch ? createdMatch[1].trim() : '',
              closingDateStr: endMatch ? endMatch[1].trim() : '',
              jobUrl: linkEl.href,
              park: 'Infopark Kochi'
            });
          }
        });

        let nextHref = null;
        const pagLinks = Array.from(document.querySelectorAll('.pagination a'));
        const nextLink =
          pagLinks.find(a => /next|›|»/i.test(a.innerText || '') || a.getAttribute('rel') === 'next') ||
          null;
        if (nextLink && nextLink.href && !nextLink.parentElement?.classList.contains('disabled')) {
          nextHref = nextLink.href;
        } else {
          const activeLi = document.querySelector('.pagination li.active, .pagination .active');
          const nextLi = activeLi?.nextElementSibling;
          const a = nextLi?.querySelector('a');
          if (a && a.href) nextHref = a.href;
        }

        return { cards, nextHref };
      });

      for (const c of pageData.cards) {
        listings.push(c);
      }

      nextUrl = pageData.nextHref && !visitedPages.has(pageData.nextHref) ? pageData.nextHref : null;
    }
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[Infopark Portal] ⚠️ Crawl error: ${errMsg}`);
    runErrors.push({
      type: 'Portal Crawl Error',
      target: 'Infopark Portal',
      message: errMsg
    });
  } finally {
    await page.close().catch(() => {});
  }

  console.log(`[Infopark Portal] Collected ${listings.length} total job card(s) across ${pageCount} page(s).`);
  return listings;
}

async function scrapeTechnoparkPortal(context, runErrors) {
  const listings = [];
  const page = await context.newPage();

  try {
    await page.goto('https://technopark.in/job-search', { waitUntil: 'domcontentloaded', timeout: PORTAL_TIMEOUT_MS });
    await page.waitForSelector('article.tp-v2', { timeout: 15000 }).catch(() => {});

    // Click "Show more" up to 10 times cleanly to expose recent active postings
    for (let clickIdx = 0; clickIdx < 10; clickIdx++) {
      const beforeCount = await page.locator('article.tp-v2').count();
      const showMoreBtn = page.locator('button:has-text("Show more"), a:has-text("Show more")').first();
      const visible = await showMoreBtn.isVisible().catch(() => false);
      if (!visible) break;

      await showMoreBtn.click().catch(() => {});
      await page.waitForTimeout(1300);
      const afterCount = await page.locator('article.tp-v2').count();
      if (afterCount <= beforeCount) break;
    }

    const cards = await page.evaluate(() => {
      const items = [];
      document.querySelectorAll('article.tp-v2').forEach(art => {
        const linkEl = art.querySelector('a[href*="/job-details/"]') || art.querySelector('a[href]');
        const text = (art.innerText || '').trim();
        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

        const closesMatch = text.match(/Closes\s*:?\s*([0-9A-Za-z, -]+)/i);
        const postedLine = lines.find(l => /^\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}$/i.test(l)) || '';

        const headingEl = art.querySelector('h2, h3, h4, .job-title') || linkEl;
        const jobTitle = (headingEl?.innerText || lines[1] || lines[0] || '').trim();

        let companyName = '';
        const compEl = art.querySelector('[class*="company"], p, span');
        if (lines.length >= 3) {
          companyName =
            lines.find(
              l =>
                l !== jobTitle &&
                l !== postedLine &&
                !/^Closes\b/i.test(l) &&
                !/^View\b/i.test(l) &&
                !/^Apply\b/i.test(l)
            ) || '';
        }
        if (!companyName && compEl) companyName = (compEl.innerText || '').trim();

        if (jobTitle && linkEl?.href) {
          items.push({
            jobTitle,
            companyName: companyName || 'Technopark Company',
            postedDateStr: postedLine,
            closingDateStr: closesMatch ? closesMatch[1].trim() : '',
            jobUrl: linkEl.href,
            park: 'Technopark Trivandrum'
          });
        }
      });
      return items;
    });

    listings.push(...cards);
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[Technopark Portal] ⚠️ Crawl error: ${errMsg}`);
    runErrors.push({
      type: 'Portal Crawl Error',
      target: 'Technopark Portal',
      message: errMsg
    });
  } finally {
    await page.close().catch(() => {});
  }

  console.log(`[Technopark Portal] Collected ${listings.length} total job card(s).`);
  return listings;
}

async function scrapeCyberparkPortal(context, runErrors) {
  const listings = [];
  const seenUrls = new Set();

  // 1) Try WP Job Manager RSS feed first (fast & reliable)
  try {
    const rssUrl =
      'https://cyberparks.in/?feed=job_feed&job_types=freelance%2Cfull-time%2Cinternship%2Cpart-time%2Ctemporary';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(rssUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml' }
    });
    clearTimeout(timer);

    if (res.ok) {
      const xml = await res.text();
      const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
      let match;
      while ((match = itemRegex.exec(xml)) !== null) {
        const block = match[1];
        const extractTag = tag => {
          const m = block.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i'));
          return m ? stripHtml(m[1]).trim() : '';
        };
        const title = extractTag('title');
        const jobUrl = extractTag('link');
        const pubDate = extractTag('pubDate');
        const creator = extractTag('dc:creator') || extractTag('job_listing:company') || '';
        const description = extractTag('description');

        if (title && jobUrl && !seenUrls.has(jobUrl)) {
          seenUrls.add(jobUrl);
          listings.push({
            jobTitle: title,
            companyName: creator || 'Cyberpark Company',
            postedDateStr: pubDate,
            closingDateStr: '',
            jobUrl,
            inlineJdText: description,
            park: 'Cyberpark Kozhikode'
          });
        }
      }
    }
  } catch (err) {
    console.warn(`[Cyberpark RSS] Fallback to Playwright page scrape (${err.message})`);
  }

  // 2) Also scrape Cyberpark web listing via Playwright with normal Chrome UA (avoids 403)
  const page = await context.newPage();
  try {
    await page.goto('https://cyberparks.in/careers/', { waitUntil: 'domcontentloaded', timeout: PORTAL_TIMEOUT_MS });
    await page.waitForTimeout(1000);

    const cards = await page.evaluate(() => {
      const items = [];
      document.querySelectorAll('div.job_listings li.job_listing, ul.job_listings li').forEach(li => {
        const linkEl = li.querySelector('a[href*="/job/"]') || li.querySelector('a[href]');
        const titleEl = li.querySelector('.position h3, h3, .job-title');
        const compEl = li.querySelector('.company strong, .company');
        const dateEl = li.querySelector('.date, time');
        const text = (li.innerText || '').trim();

        const postedMatch = text.match(/Posted\s+on\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i);
        const title = (titleEl?.innerText || linkEl?.innerText || '').trim();

        if (title && linkEl?.href) {
          items.push({
            jobTitle: title,
            companyName: (compEl?.innerText || '').trim() || 'Cyberpark Company',
            postedDateStr: postedMatch ? postedMatch[1].trim() : (dateEl?.innerText || '').trim(),
            closingDateStr: '',
            jobUrl: linkEl.href,
            park: 'Cyberpark Kozhikode'
          });
        }
      });
      return items;
    });

    for (const c of cards) {
      if (!seenUrls.has(c.jobUrl)) {
        seenUrls.add(c.jobUrl);
        listings.push(c);
      }
    }
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.warn(`[Cyberpark Portal] ⚠️ Page scrape warning: ${errMsg}`);
    if (listings.length === 0) {
      runErrors.push({
        type: 'Portal Crawl Error',
        target: 'Cyberpark Kozhikode Portal',
        message: errMsg
      });
    }
  } finally {
    await page.close().catch(() => {});
  }

  console.log(`[Cyberpark Portal] Collected ${listings.length} total job listing(s).`);
  return listings;
}

async function scrapeUlCyberparkPortal(context, runErrors) {
  const listings = [];
  const page = await context.newPage();
  const visitedPages = new Set();
  let nextUrl = 'https://www.ulcyberpark.com/jobs';
  let pageCount = 0;

  try {
    while (nextUrl && !visitedPages.has(nextUrl) && pageCount < 10) {
      visitedPages.add(nextUrl);
      pageCount++;
      await page.goto(nextUrl, { waitUntil: 'domcontentloaded', timeout: PORTAL_TIMEOUT_MS });
      await page.waitForTimeout(800);

      const pageData = await page.evaluate(() => {
        const items = [];
        document.querySelectorAll('.table-job tr, table tr').forEach(tr => {
          const cells = tr.querySelectorAll('td');
          if (cells.length < 2) return;

          const cell0Text = (cells[0]?.innerText || '').trim();
          const companyName = (cells[1]?.innerText || '').trim() || 'UL CyberPark Company';
          const linkEl = tr.querySelector('a[href*="job_vacancy"], a[href*="job_id"], td a[href]');

          const closeMatch = cell0Text.match(/closing\s*date\s*:?\s*(\d{1,2}[-/]\d{1,2}[-/]\d{4})/i);
          const titleLines = cell0Text
            .split('\n')
            .map(l => l.trim())
            .filter(l => l && !/closing\s*date/i.test(l));
          const jobTitle = titleLines[0] || '';

          if (jobTitle && linkEl?.href) {
            items.push({
              jobTitle,
              companyName,
              postedDateStr: '',
              closingDateStr: closeMatch ? closeMatch[1].trim() : '',
              jobUrl: linkEl.href,
              park: 'UL CyberPark Kozhikode'
            });
          }
        });

        let nextHref = null;
        const nextLink = Array.from(document.querySelectorAll('.pagination a, a[rel="next"]')).find(a =>
          /next|›|»/i.test(a.innerText || '') || a.getAttribute('rel') === 'next'
        );
        if (nextLink && nextLink.href) {
          nextHref = nextLink.href;
        }
        return { items, nextHref };
      });

      if (pageData.items.length === 0) break;
      listings.push(...pageData.items);

      nextUrl = pageData.nextHref && !visitedPages.has(pageData.nextHref) ? pageData.nextHref : null;
    }
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[UL CyberPark Portal] ⚠️ Crawl error: ${errMsg}`);
    runErrors.push({
      type: 'Portal Crawl Error',
      target: 'UL CyberPark Portal',
      message: errMsg
    });
  } finally {
    await page.close().catch(() => {});
  }

  console.log(`[UL CyberPark Portal] Collected ${listings.length} total job row(s) across ${pageCount} page(s).`);
  return listings;
}

/**
 * Visits a portal job detail page to grab full JD text, HR email, and external apply link if present.
 */
async function enrichPortalListingDetail(context, listing) {
  const page = await context.newPage();
  try {
    await page.goto(listing.jobUrl, { waitUntil: 'domcontentloaded', timeout: DETAIL_TIMEOUT_MS });
    await page.waitForTimeout(700);

    const detail = await page.evaluate(() => {
      const mainEl =
        document.querySelector('main, article, .job-details, .job_description, .single-job, .content') ||
        document.body;
      const bodyText = (mainEl?.innerText || document.body?.innerText || '').trim();
      const anchors = Array.from(document.querySelectorAll('a[href]')).map(a => ({
        href: a.href,
        text: (a.innerText || '').trim()
      }));
      const mailtos = anchors.filter(a => /^mailto:/i.test(a.href)).map(a => a.href);
      return { bodyText, anchors, mailtos };
    });

    const combinedText = [listing.inlineJdText || '', detail.bodyText || ''].filter(Boolean).join('\n\n');
    const hrEmail = extractHrEmail(combinedText, detail.mailtos);

    // Check if detail page provides an official external company apply link
    let officialApplyUrl = '';
    for (const a of detail.anchors) {
      if (!a.href || !/^https?:\/\//i.test(a.href)) continue;
      if (isSocialOrShareLink(a.href) || isPortalDomainUrl(a.href)) continue;
      if (/apply|career|job|position|opening|website/i.test(`${a.text} ${a.href}`)) {
        officialApplyUrl = a.href;
        break;
      }
    }

    const directJobUrl = resolveOfficialApplyLink({
      companyCareersUrl: officialApplyUrl,
      atsJobUrl: listing.jobUrl
    });

    return {
      companyName: listing.companyName,
      jobTitle: listing.jobTitle,
      park: listing.park,
      locationText: listing.park,
      directJobUrl,
      atsJobUrl: listing.jobUrl,
      hrEmail,
      jdSnippet: extractRelevantJdText(combinedText, MAX_TEXT_CHARS),
      source: listing.park
    };
  } catch {
    return {
      companyName: listing.companyName,
      jobTitle: listing.jobTitle,
      park: listing.park,
      locationText: listing.park,
      directJobUrl: listing.jobUrl,
      atsJobUrl: listing.jobUrl,
      hrEmail: extractHrEmail(listing.inlineJdText || ''),
      jdSnippet: extractRelevantJdText(listing.inlineJdText || `${listing.jobTitle} at ${listing.companyName}`, MAX_TEXT_CHARS),
      source: listing.park
    };
  } finally {
    await page.close().catch(() => {});
  }
}

// =========================================================================
// GROQ VERIFICATION & SCORING
// =========================================================================

async function verifyCandidateWithGroq(candidate, itemNum, total, runErrors = []) {
  const prompt = `You are an expert technical recruiter verifying a job opening for Software QA / Test Engineering vacancies in Kerala, India (Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode, Calicut, or India Remote).

Candidate Profile:
- Experienced Mid/Senior QA / Software Test Engineer with 4 years and 5 months of relevant software testing experience.
- Target roles: Software QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, or Software Test Automation (web, mobile, API, game, ERP/PoS).
- Core Tech Stack to score against (0-100):
  1. Selenium + Java (POM, TestNG, Maven)
  2. Playwright + JS/TS
  3. Postman & REST API Testing
  4. SQL
  5. JMeter
  6. Azure DevOps & JIRA
  7. Manual Testing, PoS / Retail ERP, Android & iOS Mobile Testing

CRITICAL INSTRUCTIONS:
1. ONLY accept Software QA, Quality Analyst, Software Tester, Test Engineer, SDET, or Software Test Automation roles.
2. STRICTLY REJECT hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, manufacturing automation, or SAP-only functional testing roles.
3. STRICTLY REJECT junior, associate, entry-level, intern, trainee, or fresher roles.
4. Location MUST be Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode, Calicut, Kerala, or India Remote. Reject all other cities/countries.
5. Extract exact experienceText, minYears (number or null), maxYears (number or null), matchScore (0-100), and matchingSkills array.
6. If an official company website career/apply URL appears in the JD text, return it as "officialWebsiteUrl" (otherwise null). If an HR/recruitment email appears, return it as "hrEmail" (otherwise null).

Candidate Details:
Company: ${candidate.companyName}
Job Title: ${candidate.jobTitle}
Location / Park: ${candidate.locationText || candidate.park || ''}
Primary URL: ${candidate.directJobUrl}
Detected HR Email: ${candidate.hrEmail || 'None'}
Source: ${candidate.source}

Job Description (~2,500 chars):
${candidate.jdSnippet}

Respond ONLY with valid JSON:
If genuine matching QA opening:
{
  "isMatch": true,
  "companyName": "${candidate.companyName}",
  "jobTitle": "${candidate.jobTitle}",
  "location": "Kochi / Trivandrum / Kozhikode / India Remote",
  "experienceText": "Exact text from JD or 'Not specified'",
  "minYears": 4,
  "maxYears": 7,
  "matchScore": 80,
  "matchingSkills": ["Playwright", "REST API", "SQL"],
  "officialWebsiteUrl": null,
  "hrEmail": null
}

If NOT matching:
{
  "isMatch": false,
  "reason": "Brief reason"
}`;

  try {
    const messages = [
      {
        role: 'system',
        content: 'You are a strict technical recruiting assistant. Respond only with valid JSON matching the schema.'
      },
      { role: 'user', content: prompt }
    ];

    const { content, modelUsed } = await callGroqWithFallback(messages);
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (parseErr) {
      console.error(`[Groq] [${itemNum}/${total}] ⚠️ JSON parse error for ${candidate.companyName} - ${candidate.jobTitle}: ${parseErr.message}`);
      runErrors.push({
        type: 'JSON Parse Error',
        target: `${candidate.companyName} - ${candidate.jobTitle}`,
        message: parseErr.message
      });
      return null;
    }

    if (!parsed.isMatch) {
      console.log(`[Groq] [${itemNum}/${total}] ⚪ Rejected: ${candidate.companyName} - ${candidate.jobTitle} (${parsed.reason || 'No match'})`);
      return null;
    }

    const finalApplyUrl = resolveOfficialApplyLink({
      companyCareersUrl: candidate.companyCareersUrl || candidate.directJobUrl,
      atsJobUrl: candidate.atsJobUrl || candidate.directJobUrl,
      extractedOfficialUrl: parsed.officialWebsiteUrl
    });

    const verifiedJob = {
      companyName: parsed.companyName || candidate.companyName,
      jobTitle: parsed.jobTitle || candidate.jobTitle,
      location: parsed.location || candidate.locationText || candidate.park || 'Kerala',
      park: parsed.location || candidate.locationText || candidate.park || 'Kerala',
      experience: parsed.experienceText || 'Not specified',
      experienceRequired: parsed.experienceText || 'Not specified',
      minYears: typeof parsed.minYears === 'number' ? parsed.minYears : null,
      maxYears: typeof parsed.maxYears === 'number' ? parsed.maxYears : null,
      matchScore: Math.max(0, Math.min(100, Math.round(Number(parsed.matchScore) || 0))),
      matchingSkills: Array.isArray(parsed.matchingSkills)
        ? parsed.matchingSkills.map(s => String(s).trim()).filter(Boolean).join(', ')
        : '',
      hrEmail: candidate.hrEmail || extractHrEmail(parsed.hrEmail || '') || '',
      jdSnippet: candidate.jdSnippet || '',
      directJobLink: finalApplyUrl || candidate.directJobUrl,
      directJobUrl: finalApplyUrl || candidate.directJobUrl,
      underlyingUrl: candidate.atsJobUrl || candidate.directJobUrl,
      source: candidate.source
    };

    if (isBlockedJobTitle(verifiedJob.jobTitle) || !isExperienceMatch(verifiedJob)) {
      console.log(`[Groq] [${itemNum}/${total}] ⚪ Filtered (experience/title): ${verifiedJob.companyName} - ${verifiedJob.jobTitle} (${verifiedJob.experience})`);
      return null;
    }

    if (!meetsMatchScoreThreshold(verifiedJob, MIN_MATCH_SCORE)) {
      console.log(`[Groq] [${itemNum}/${total}] ⚪ Filtered (matchScore ${verifiedJob.matchScore} < ${MIN_MATCH_SCORE}): ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`);
      return null;
    }

    console.log(`[Groq] [${itemNum}/${total}] 🎯 ACCEPTED (${modelUsed}, ${verifiedJob.matchScore}%): ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`);
    return verifiedJob;
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[Groq] [${itemNum}/${total}] ⚠️ Error:`, errMsg);
    runErrors.push({
      type: 'Groq API Error',
      target: `${candidate.companyName} - ${candidate.jobTitle}`,
      message: errMsg
    });
    return null;
  }
}

// =========================================================================
// REPORTING HELPERS (ALIGNED COLUMNS WITH BANGALORE)
// =========================================================================

function formatErrorsMarkdown(runErrors) {
  if (!runErrors || runErrors.length === 0) return '';

  const errorMap = new Map();
  for (const err of runErrors) {
    const type = typeof err === 'string' ? 'Warning' : (err.type || 'Runtime Error');
    const message = typeof err === 'string' ? err : (err.message || 'Unknown error occurred');
    const target = typeof err === 'string' ? 'Scanner' : (err.target || 'General');
    const key = `${type}:::${message}`;

    if (!errorMap.has(key)) {
      errorMap.set(key, { type, message, targets: [] });
    }
    const entry = errorMap.get(key);
    if (!entry.targets.includes(target)) {
      entry.targets.push(target);
    }
  }

  let md = `## ⚠️ Errors & Warnings\n\n`;
  md += `| Error Type | Affected Target(s) | Occurrences | Error Message / Details |\n`;
  md += `| :--- | :--- | :--- | :--- |\n`;

  for (const entry of errorMap.values()) {
    const occurrences = entry.targets.length;
    let targetDisplay = '';
    if (entry.targets.length === 1) {
      targetDisplay = escapeMd(entry.targets[0]);
    } else if (entry.targets.length <= 3) {
      targetDisplay = entry.targets.map(t => escapeMd(t)).join(', ');
    } else {
      const sample = entry.targets.slice(0, 2).map(t => escapeMd(t)).join(', ');
      targetDisplay = `${sample} *(and ${entry.targets.length - 2} others)*`;
    }
    md += `| **${escapeMd(entry.type)}** | ${targetDisplay} | ${occurrences} | \`${escapeMd(entry.message)}\` |\n`;
  }
  md += `\n`;
  return md;
}

function generateLatestMarkdownReport(newJobs, stats, runErrors = []) {
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(new Date());

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Warning(s)/Error(s)`;

  let md = `# Kerala QA Scanner - Verified Active Openings\n\n`;
  md += `### 📋 Run Summary\n`;
  md += `- **Last Run:** ${istDateString}\n`;
  md += `- **Status:** ${statusStr}\n`;
  md += `- **Tier 1 (IT Park Portals):** ${stats.portalCardsTotal} card(s) across Infopark, Technopark, Cyberpark Kozhikode, UL CyberPark\n`;
  md += `- **Tier 2 (Enterprise ATS):** ${stats.atsCompaniesCount} verified ATS companies (6-platform engine)\n`;
  md += `- **Candidates Verified via Groq:** ${stats.groqEvaluatedCount}\n`;
  md += `- **New Openings Found (Match >= ${MIN_MATCH_SCORE}%):** ${newJobs.length}\n`;
  md += `- **AI Verification:** Groq Multi-Model Fallback (\`${FALLBACK_MODELS.join('` / `')}\`)\n\n`;
  md += `---\n\n`;

  md += `## 🎯 Brand-New Verified Openings\n\n`;

  if (newJobs.length === 0) {
    md += `*0 new roles found since the last run. All active vacancies are already tracked in the archive.*\n\n`;
  } else {
    md += `| # | Company Name | Job Title | Location / Park | Experience | Match | HR Email | Direct Job Link |\n`;
    md += `|---|---|---|---|---|---|---|---|\n`;
    newJobs.forEach((job, idx) => {
      const linkText = job.directJobLink.startsWith('http')
        ? `[Apply / View Role](${job.directJobLink})`
        : escapeMd(job.directJobLink);
      const hrDisplay = job.hrEmail ? escapeMd(job.hrEmail) : '-';
      md += `| ${idx + 1} | **${escapeMd(job.companyName)}** | ${escapeMd(job.jobTitle)} | ${escapeMd(job.location)} | ${escapeMd(job.experience)} | ${job.matchScore}% | ${hrDisplay} | ${linkText} |\n`;
    });
    md += `\n`;
  }

  md += formatErrorsMarkdown(runErrors);
  return md;
}

// =========================================================================
// MAIN ORCHESTRATOR
// =========================================================================

async function runKeralaScan() {
  const startTime = Date.now();
  const dateKey = getIstDateKey();

  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
  }

  const latestMdFile = path.join(RESULTS_DIR, `KERALA_ROLES_${dateKey}.md`);
  const latestCsvFile = path.join(RESULTS_DIR, `kerala_roles_${dateKey}.csv`);

  console.log(`\n🚀 Starting Kerala QA Job Scanner (V2+ Direct Portals + 6-ATS) for ${dateKey}...`);

  const runErrors = [];
  let appliedSkippedCount = 0;

  // Load & 60-day prune seen jobs FIRST so Tier 1 detail pages & Tier 2 ATS skip already-seen jobs
  const { seenJobs, seenFingerprints } = loadAndPruneSeenJobs(dateKey);
  console.log(`Loaded ${seenJobs.length} active tracked jobs from ${path.basename(SEEN_JOBS_FILE)}.`);

  function shouldSkipBeforeDetailOrGroq({ companyName, jobTitle, atsJobUrl }) {
    if (
      shouldIgnoreJob({
        companyName,
        directJobUrl: atsJobUrl,
        sourceUrl: atsJobUrl
      })
    ) {
      appliedSkippedCount++;
      return true;
    }
    const { urlKey, titleKey } = computeFingerprints({ companyName, jobTitle, atsJobUrl });
    return seenFingerprints.has(urlKey) || seenFingerprints.has(titleKey);
  }

  // =========================================================================
  // TIER 1: 4 OFFICIAL KERALA IT PARK JOB PORTALS
  // =========================================================================
  console.log(`\n================== TIER 1: KERALA IT PARK PORTALS ==================`);
  let allPortalCards = [];
  const tier1Candidates = [];
  let portalExpiredOrStaleCount = 0;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      userAgent: USER_AGENT
    });

    const portalResults = await Promise.all([
      scrapeInfoparkPortal(context, runErrors),
      scrapeTechnoparkPortal(context, runErrors),
      scrapeCyberparkPortal(context, runErrors),
      scrapeUlCyberparkPortal(context, runErrors)
    ]);

    allPortalCards = portalResults.flat();

    // Pure-JS Pre-Filter BEFORE opening individual job detail pages
    const matchingCards = [];
    const cardSeenKeys = new Set();

    for (const card of allPortalCards) {
      if (!isPortalListingActive({ postedDateStr: card.postedDateStr, closingDateStr: card.closingDateStr })) {
        portalExpiredOrStaleCount++;
        continue;
      }
      if (!isQaTitleCandidate(card.jobTitle) || isBlockedJobTitle(card.jobTitle)) {
        continue;
      }
      if (isCompanyIgnored(card.companyName) || isUrlIgnored(card.jobUrl)) {
        appliedSkippedCount++;
        continue;
      }
      const { urlKey, titleKey } = computeFingerprints({
        companyName: card.companyName,
        jobTitle: card.jobTitle,
        atsJobUrl: card.jobUrl
      });
      if (seenFingerprints.has(urlKey) || seenFingerprints.has(titleKey)) {
        continue;
      }
      if (cardSeenKeys.has(urlKey) || cardSeenKeys.has(titleKey)) {
        continue;
      }
      cardSeenKeys.add(urlKey);
      cardSeenKeys.add(titleKey);
      matchingCards.push(card);
    }

    console.log(
      `[Tier 1 Pre-Filter] ${allPortalCards.length} total card(s) -> ${portalExpiredOrStaleCount} expired/stale dropped -> ${matchingCards.length} unseen QA card(s) to open.`
    );

    for (let i = 0; i < matchingCards.length; i++) {
      const card = matchingCards[i];
      console.log(`[Tier 1 Detail] [${i + 1}/${matchingCards.length}] Fetching ${card.park}: ${card.companyName} - ${card.jobTitle}`);
      const enriched = await enrichPortalListingDetail(context, card);
      tier1Candidates.push(enriched);
    }
  } finally {
    await browser.close().catch(() => {});
  }

  // =========================================================================
  // TIER 2: KERALA ENTERPRISE ATS (6-PLATFORM ENGINE)
  // =========================================================================
  console.log(`\n================== TIER 2: KERALA ENTERPRISE ATS ==================`);
  let atsCompanies = [];
  if (fs.existsSync(ATS_COMPANIES_FILE)) {
    try {
      atsCompanies = JSON.parse(fs.readFileSync(ATS_COMPANIES_FILE, 'utf8'));
      if (!Array.isArray(atsCompanies)) atsCompanies = [];
    } catch (err) {
      console.warn(`Warning: failed to read ${ATS_COMPANIES_FILE}: ${err.message}`);
    }
  }

  const atsResult = await fetchAllAtsCompanies(atsCompanies, isKeralaOrIndiaRemote, {
    isCompanyIgnored,
    shouldSkipCandidate: shouldSkipBeforeDetailOrGroq,
    concurrency: 8
  });

  appliedSkippedCount += atsResult.stats.ignoredCompaniesCount || 0;
  for (const w of atsResult.errors) {
    console.warn(`[Tier 2 ATS Warning] ${w}`);
    runErrors.push({ type: 'ATS Fetch Warning', target: 'Kerala Enterprise ATS', message: w });
  }
  console.log(
    `[Tier 2 ATS] Checked ${atsCompanies.length} companies -> ${atsResult.candidates.length} unseen candidate(s) (${atsResult.stats.staleFiltered} stale >14d dropped).`
  );

  // =========================================================================
  // MERGE, DEDUPLICATE, VERIFY VIA GROQ, AND FILTER SCORE >= 45
  // =========================================================================
  const rawCandidates = [...tier1Candidates, ...atsResult.candidates];
  const uniqueCandidates = [];
  const batchFingerprints = new Set();

  for (const c of rawCandidates) {
    if (shouldIgnoreJob({ companyName: c.companyName, directJobUrl: c.directJobUrl, sourceUrl: c.atsJobUrl })) {
      appliedSkippedCount++;
      continue;
    }
    const { urlKey, titleKey } = computeFingerprints(c);
    if (seenFingerprints.has(urlKey) || seenFingerprints.has(titleKey)) continue;
    if (batchFingerprints.has(urlKey) || batchFingerprints.has(titleKey)) continue;
    batchFingerprints.add(urlKey);
    batchFingerprints.add(titleKey);
    uniqueCandidates.push(c);
  }

  console.log(`\n================== GROQ VERIFICATION (${uniqueCandidates.length} candidates) ==================`);
  const verifiedJobs = [];

  for (let i = 0; i < uniqueCandidates.length; i++) {
    if (i > 0) {
      await new Promise(r => setTimeout(r, INTER_CALL_DELAY_MS));
    }
    const verified = await verifyCandidateWithGroq(uniqueCandidates[i], i + 1, uniqueCandidates.length, runErrors);
    if (verified) {
      if (shouldIgnoreJob({ companyName: verified.companyName, directJobUrl: verified.directJobUrl, sourceUrl: verified.underlyingUrl })) {
        appliedSkippedCount++;
        continue;
      }
      verifiedJobs.push(verified);
    }
  }

  verifiedJobs.sort((a, b) => (b.matchScore || 0) - (a.matchScore || 0));

  // Final delta deduplication & append to seen_jobs
  const brandNewJobs = [];
  const nowIso = new Date().toISOString();
  const nowIstString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: 'Asia/Kolkata'
  }).format(new Date());

  for (const job of verifiedJobs) {
    const { urlKey, titleKey } = computeFingerprints(job);
    if (seenFingerprints.has(urlKey) || seenFingerprints.has(titleKey)) {
      continue;
    }
    brandNewJobs.push(job);
    seenFingerprints.add(urlKey);
    seenFingerprints.add(titleKey);
    seenJobs.push({
      urlKey,
      titleKey,
      fingerprint: urlKey,
      companyName: job.companyName,
      jobTitle: job.jobTitle,
      location: job.location,
      directJobLink: job.directJobLink,
      hrEmail: job.hrEmail || '',
      firstSeen: nowIso
    });
  }

  console.log(`🚫 Skipped ${appliedSkippedCount} item(s) via applied.json ignore filter.`);
  console.log(`\nBrand-new verified Kerala roles (matchScore >= ${MIN_MATCH_SCORE}): ${brandNewJobs.length}`);

  // =========================================================================
  // WRITE REPORTS, CSV, ARCHIVE & SEEN JOBS
  // =========================================================================
  const mdContent = generateLatestMarkdownReport(
    brandNewJobs,
    {
      portalCardsTotal: allPortalCards.length,
      atsCompaniesCount: atsCompanies.length,
      groqEvaluatedCount: uniqueCandidates.length
    },
    runErrors
  );
  fs.writeFileSync(latestMdFile, mdContent, 'utf8');
  console.log(`Saved daily Markdown report to: ${latestMdFile}`);

  const latestCsvHeader = 'Company Name,Job Title,Location,Experience,Match Score,HR Email,Direct Job Link\n';
  const latestCsvRows =
    brandNewJobs
      .map(job =>
        [
          escapeCsv(job.companyName),
          escapeCsv(job.jobTitle),
          escapeCsv(job.location),
          escapeCsv(job.experience),
          escapeCsv(`${job.matchScore}%`),
          escapeCsv(job.hrEmail || ''),
          escapeCsv(job.directJobLink)
        ].join(',')
      )
      .join('\n') + (brandNewJobs.length > 0 ? '\n' : '');

  fs.writeFileSync(latestCsvFile, latestCsvHeader + latestCsvRows, 'utf8');
  console.log(`Saved daily CSV results to: ${latestCsvFile} (${brandNewJobs.length} rows)`);

  if (!fs.existsSync(ARCHIVE_CSV_FILE)) {
    const archiveHeader =
      'Company Name,Job Title,Location,Experience,Match Score,HR Email,Direct Job Link,First Seen\n';
    fs.writeFileSync(ARCHIVE_CSV_FILE, archiveHeader, 'utf8');
  }

  if (brandNewJobs.length > 0) {
    const archiveRows =
      brandNewJobs
        .map(job =>
          [
            escapeCsv(job.companyName),
            escapeCsv(job.jobTitle),
            escapeCsv(job.location),
            escapeCsv(job.experience),
            escapeCsv(`${job.matchScore}%`),
            escapeCsv(job.hrEmail || ''),
            escapeCsv(job.directJobLink),
            escapeCsv(nowIstString)
          ].join(',')
        )
        .join('\n') + '\n';
    fs.appendFileSync(ARCHIVE_CSV_FILE, archiveRows, 'utf8');
    console.log(`Appended ${brandNewJobs.length} new records to archive: ${ARCHIVE_CSV_FILE}`);
  }

  fs.writeFileSync(SEEN_JOBS_FILE, JSON.stringify(seenJobs, null, 2), 'utf8');
  console.log(`Updated seen jobs repository: ${SEEN_JOBS_FILE} (${seenJobs.length} tracked jobs)`);

  // Telegram summary + clickable high-match alerts + tailored PDF resumes
  const reportUrl = `https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/KERALA_ROLES_${dateKey}.md`;
  await sendTelegramAlert({
    stateName: 'Kerala',
    dateStr: dateKey,
    newJobs: brandNewJobs,
    errors: runErrors,
    reportUrl
  });

  await sendHighMatchAlerts(brandNewJobs, 'Kerala');
  await processHighMatchResumes(brandNewJobs, '/tmp/resumes');

  cleanupOldResults(RESULTS_DIR, dateKey);

  const elapsedSec = Math.round((Date.now() - startTime) / 1000);
  console.log(`\n🏁 Kerala QA Scan completed in ${elapsedSec}s (${(elapsedSec / 60).toFixed(1)} mins).`);
  return brandNewJobs;
}

if (require.main === module) {
  runKeralaScan()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal error in runKeralaScan:', err);
      process.exit(1);
    });
}

module.exports = {
  runKeralaScan,
  normalizeJobUrl,
  computeFingerprints,
  isExperienceMatch,
  isBlockedJobTitle,
  extractRelevantJdText,
  formatErrorsMarkdown,
  getIstDateKey
};
