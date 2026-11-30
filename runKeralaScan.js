const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { callGroqWithFallback, FALLBACK_MODELS, INTER_CALL_DELAY_MS } = require('./groqHelper');
const { sendTelegramAlert } = require('./telegramHelper.js');
const { cleanupOldResults } = require('./cleanupHelper.js');
const { isCompanyIgnored, isUrlIgnored, shouldIgnoreJob } = require('./appliedFilter.js');

// File paths
const COMPANIES_FILE = path.join(__dirname, 'kerala_companies.json');
const ARCHIVE_CSV_FILE = path.join(__dirname, 'kerala_jobs_archive.csv');
const SEEN_JOBS_FILE = path.join(__dirname, 'kerala_seen_jobs.json');
const RESULTS_DIR = path.join(__dirname, 'results');

// Scanner configurations
const CONCURRENCY = 5;
const TIMEOUT_MS = 15000;
const COMPANY_HARD_TIMEOUT_MS = 30000;

// Token & Link Limits for Groq free-tier optimization
const MAX_TEXT_CHARS = 2500;
const MAX_LINKS_COUNT = 15;

// Tavily search configuration
const TAVILY_API_URL = 'https://api.tavily.com/search';
const EXCLUDE_DOMAINS = [
  'naukri.com',
  'indeed.com',
  'linkedin.com',
  'glassdoor.co.in',
  'glassdoor.com',
  'foundit.in',
  'shine.com',
  'timesjobs.com',
  'ambitionbox.com',
  'jooble.org',
  'simplyhired.co.in'
];

// Expanded 5 Search Queries covering Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode (Calicut), Non-Park Hubs, Kerala
const TAVILY_SEARCH_QUERIES = [
  '("Quality Analyst" OR "QA Engineer" OR "Test Engineer") ("Kochi" OR "Ernakulam" OR "Kozhikode" OR "Calicut") ("careers" OR "jobs" OR "apply")',
  '("Quality Analyst" OR "QA Engineer" OR "Test Engineer") ("Trivandrum" OR "Thiruvananthapuram") ("careers" OR "jobs" OR "apply")',
  '("SDET" OR "Automation Engineer" OR "Software Tester") ("Kochi" OR "Trivandrum" OR "Kozhikode" OR "Calicut" OR "Kerala") ("careers" OR "jobs")',
  '(site:zohorecruit.in OR site:keka.com OR site:darwinbox.in OR site:lever.co OR site:greenhouse.io OR site:bamboohr.com) ("QA" OR "Test Engineer" OR "Quality Analyst" OR "SDET") ("Kochi" OR "Trivandrum" OR "Kozhikode" OR "Kerala")',
  '("Quality Analyst" OR "QA Engineer" OR "Test Engineer" OR "SDET" OR "Software Tester") ("SmartCity Kochi" OR "KINFRA" OR "HiLITE Business Park" OR "Kazhakuttam" OR "Kakkanad") ("careers" OR "jobs" OR "apply")'
];

// Pre-filter regex for Phase 1 Playwright scanner
const QA_PREFILTER_REGEX = /\b(QA|Quality\s+Analyst|Quality\s+Assurance|Software\s+Tester|Test\s+Engineer|Tester|Testing|SDET|Automation\s+Engineer|Selenium|Playwright|Cypress|Test\s+Automation)\b/i;

// Strict blocked terms for junior and non-software automation roles
const BLOCKED_TITLE_KEYWORDS = [
  'junior',
  'jr.',
  'jr ',
  'intern',
  'trainee',
  'fresher',
  'entry level',
  'entry-level',
  'graduate',
  'vehicle',
  'automotive',
  'mechanical',
  'plc',
  'scada',
  'industrial automation',
  'hardware test',
  'embedded'
];

/**
 * Returns today's date in IST formatted as YYYY-MM-DD.
 */
function getIstDateKey() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Strict JavaScript post-filter on jobTitle (case-insensitive).
 * Drops any title matching junior, entry-level, intern, trainee, or non-software automation (vehicle, mechanical, plc, etc.).
 */
function isBlockedJobTitle(jobTitle) {
  if (!jobTitle) return true;
  const lower = String(jobTitle).toLowerCase().trim();
  for (const term of BLOCKED_TITLE_KEYWORDS) {
    if (lower.includes(term)) {
      return true;
    }
  }
  if (/\bjr\b/i.test(lower)) {
    return true;
  }
  return false;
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
 * Strips hash fragments, trailing slashes, and common tracking query parameters.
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

    let pathname = u.pathname.replace(/\/+$/, '');
    if (!pathname) pathname = '';

    const search = u.searchParams.toString();
    const cleanSearch = search ? `?${search}` : '';

    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${cleanSearch}`;
  } catch (e) {
    return rawUrl.split('#')[0].replace(/\/+$/, '').toLowerCase().trim();
  }
}

/**
 * Computes primary URL key and fallback Company+Title key for delta deduplication.
 */
function computeFingerprints(job) {
  const urlKey = normalizeJobUrl(job.directJobLink || job.directJobUrl);
  const normCompany = (job.companyName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const normTitle = (job.jobTitle || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const titleKey = `${normCompany}:::${normTitle}`;
  return { urlKey, titleKey };
}

/**
 * Extracts up to maxChars prioritizing sections containing requirements, skills, experience.
 */
function extractRelevantJdText(fullText, maxChars = MAX_TEXT_CHARS) {
  if (!fullText || fullText.length <= maxChars) {
    return fullText || '';
  }

  const lines = fullText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const priorityRegex = /\b(experience|years?|yrs?|requirements?|qualifications?|skills?|responsibilities|eligibility|qa|test|tester|testing|sdet|automation)\b/i;

  const selectedIndices = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (priorityRegex.test(lines[i])) {
      if (i > 0) selectedIndices.add(i - 1);
      selectedIndices.add(i);
      if (i < lines.length - 1) selectedIndices.add(i + 1);
    }
  }

  const prioritizedLines = [];
  let currentLen = 0;
  const sortedIndices = Array.from(selectedIndices).sort((a, b) => a - b);
  let lastIdx = -10;

  for (const idx of sortedIndices) {
    const line = lines[idx];
    if (currentLen + line.length + 5 > maxChars) break;
    if (lastIdx !== -10 && idx > lastIdx + 1) {
      prioritizedLines.push('---');
      currentLen += 4;
    }
    prioritizedLines.push(line);
    currentLen += line.length + 1;
    lastIdx = idx;
  }

  let result = prioritizedLines.join('\n');
  if (result.length < 400) {
    result = fullText.slice(0, maxChars);
  }
  return result.slice(0, maxChars);
}

/**
 * Strict JavaScript Experience & Role Filter for a candidate with 4 years and 5 months experience.
 * - REJECT if title matches blocked non-software terms (vehicle, mechanical, plc, etc.)
 * - REJECT if title indicates junior, intern, trainee, or fresher
 * - REJECT if minYears !== null && minYears >= 5 (excludes 5+, 5-8, 6+, etc.)
 * - REJECT if maxYears !== null && maxYears <= 2 (excludes fresher, intern, 0-2 years)
 * - ACCEPT if minYears <= 4 && (maxYears === null || maxYears >= 4) (e.g. 4-7, 2-8, 3-5, 3+, 4+)
 * - ACCEPT if both minYears and maxYears are null (unstated), unless title indicates intern/fresher
 */
function isExperienceMatch(job) {
  const title = job.jobTitle || '';

  // 1. Strict filter against junior and non-software automation roles
  if (isBlockedJobTitle(title)) {
    return false;
  }

  const min = (typeof job.minYears === 'number' && !isNaN(job.minYears)) ? job.minYears : null;
  const max = (typeof job.maxYears === 'number' && !isNaN(job.maxYears)) ? job.maxYears : null;

  // 2. REJECT if minYears >= 5
  if (min !== null && min >= 5) {
    return false;
  }

  // 3. REJECT if maxYears <= 2
  if (max !== null && max <= 2) {
    return false;
  }

  // 4. ACCEPT if minYears <= 4 and (maxYears === null || maxYears >= 4)
  if (min !== null && min <= 4) {
    if (max === null || max >= 4) {
      return true;
    }
    return false;
  }

  // 5. If minYears is unstated (null):
  if (min === null) {
    if (max === null) {
      return true;
    }
    return max >= 4;
  }

  return false;
}

/**
 * Quick fetch with an 8-second timeout for discovery fallback.
 */
async function fetchPageTextWithTimeout(url, timeoutMs = 8000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });
    clearTimeout(timer);

    if (!res.ok) return '';
    const html = await res.text();

    return html
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
      .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  } catch (err) {
    return '';
  }
}

/**
 * Extracts visible text and links from page and embedded ATS iframes
 * (e.g., Zoho Recruit, Keka, Freshteam, Breezy, Greenhouse, Lever).
 */
async function extractPageTextAndLinks(page) {
  let combinedText = '';
  const allLinks = [];

  try {
    const mainData = await page.evaluate(() => {
      const text = document.body ? document.body.innerText : '';
      const links = Array.from(document.querySelectorAll('a'))
        .map(a => ({
          text: (a.innerText || '').trim().replace(/\s+/g, ' '),
          href: a.href || ''
        }))
        .filter(l => l.href && !l.href.startsWith('javascript:') && !l.href.startsWith('#'));

      const iframeLinks = Array.from(document.querySelectorAll('iframe'))
        .map(f => ({
          text: f.title ? `Iframe: ${f.title.trim()}` : 'Embedded Job Board',
          href: f.src || ''
        }))
        .filter(l => l.href && /^https?:\/\//i.test(l.href));

      return { text, links, iframeLinks };
    });

    if (mainData.text) combinedText += mainData.text;
    allLinks.push(...mainData.links);
    for (const il of mainData.iframeLinks) {
      if (/zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io|smartrecruiters|recruitee|freshteam|breezy|personio/i.test(il.href)) {
        allLinks.push(il);
      }
    }
  } catch (err) {}

  try {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
        const frameUrl = frame.url() || '';
        if (/zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io|smartrecruiters|recruitee|freshteam|breezy|personio/i.test(frameUrl)) {
          await frame.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
        }

        const frameData = await frame.evaluate(() => {
          const text = document.body ? document.body.innerText : '';
          const links = Array.from(document.querySelectorAll('a'))
            .map(a => ({
              text: (a.innerText || '').trim().replace(/\s+/g, ' '),
              href: a.href || ''
            }))
            .filter(l => l.href && !l.href.startsWith('javascript:') && !l.href.startsWith('#'));
          return { text, links };
        });

        if (frameData.text && frameData.text.trim().length > 10) {
          combinedText += `\n\n[Iframe: ${frameUrl}]\n` + frameData.text.trim();
        }
        allLinks.push(...frameData.links);
      } catch (fErr) {}
    }
  } catch (err) {}

  const uniqueLinks = [];
  const seenHrefs = new Set();
  for (const l of allLinks) {
    if (!seenHrefs.has(l.href)) {
      seenHrefs.add(l.href);
      uniqueLinks.push(l);
    }
  }

  return { text: combinedText, links: uniqueLinks };
}

/**
 * Locates Career page or ATS portal from homepage.
 */
async function findCareersUrl(page, originUrl) {
  try {
    return await page.evaluate((currentOrigin) => {
      const iframes = Array.from(document.querySelectorAll('iframe'));
      for (const f of iframes) {
        const src = f.src || '';
        if (/zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io|smartrecruiters|recruitee|freshteam|breezy|personio/i.test(src)) {
          return src;
        }
      }

      const anchors = Array.from(document.querySelectorAll('a'));
      const candidates = [];

      for (const a of anchors) {
        const text = (a.innerText || '').trim();
        const href = a.href || '';
        if (!href || href.startsWith('javascript:') || href === currentOrigin || href === currentOrigin + '/') continue;

        let score = 0;

        if (/zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io/i.test(href)) {
          score += 150;
        } else if (/\b(?:careers?|jobs?)\.[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/i.test(href)) {
          score += 120;
        }

        if (/^(?:careers?|jobs?|current openings|open positions|view openings|join us|work with us)$/i.test(text)) {
          score += 100;
        } else if (/\b(?:careers?|jobs?|openings?|join\s*us|work\s*with\s*us|we(?:'re| are) hiring|now hiring)\b/i.test(text)) {
          score += 60;
        }

        if (/\/(?:careers?|jobs?|current-openings|open-positions|join-us|work-with-us|join-our-team|join-with-us)\/?$/i.test(href)) {
          score += 80;
        } else if (/\b(?:careers?|jobs?|openings?|join-us|work-with-us|vacancies|job-openings)\b/i.test(href)) {
          score += 40;
        }

        if (href.includes('#')) score -= 50;
        if (/blog|news|article|case-study|case-studies|privacy|terms|cookie|portfolio/i.test(href)) score -= 90;

        if (score > 0) {
          candidates.push({ href, score });
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      return candidates.length > 0 ? candidates[0].href : null;
    }, originUrl);
  } catch (err) {
    return null;
  }
}

/**
 * Phase 1 Groq Verification for Park Companies
 */
async function verifyParkJobsWithGroq(companyName, careersUrl, text, links, runErrors = []) {
  if (!process.env.GROQ_API_KEY) {
    const msg = 'GROQ_API_KEY environment variable not set.';
    runErrors.push({ type: 'Configuration Error', target: companyName, message: msg });
    return [];
  }

  const relevantLinks = links
    .filter(l => /job|career|opening|position|apply|detail|view|req|recruit|qa|test|engineer|sdet/i.test(l.text + ' ' + l.href) || l.href.includes(new URL(careersUrl).hostname))
    .slice(0, MAX_LINKS_COUNT);

  const linksList = relevantLinks.map(l => `- [${l.text || 'Link'}](${l.href})`).join('\n');
  const focusedText = extractRelevantJdText(text, MAX_TEXT_CHARS);

  const prompt = `You are an expert technical recruiter analyzing a company's career page for QA / Test Engineering job vacancies.

Candidate Profile:
- Experienced Mid/Senior QA / Software Test Engineer with 4 years and 5 months of relevant software testing experience.
- Target roles: Software QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, or Software Test Automation (web, mobile, API, game, ERP/PoS).

CRITICAL INSTRUCTIONS:
1. ONLY accept Software QA, Quality Analyst, Software Tester, Test Engineer, SDET, or Software Test Automation (web, mobile, API, game, ERP/PoS) roles.
2. STRICTLY REJECT hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, or manufacturing automation roles.
3. STRICTLY REJECT junior, associate, entry-level, intern, trainee, or fresher roles.
4. STRICTLY IGNORE company service descriptions, capabilities, software testing services offered to clients, testimonials, blog posts, or closed/expired roles.
5. For directJobUrl, find the exact clickable URL pointing to that specific job opening from the provided list of links. If the job is listed inline without its own URL, use "${careersUrl}".
6. EXPERIENCE PARSING:
   - Extract:
     * experienceText: exact snippet from the JD (e.g. "4-7 years", "3+ yrs", "2-8 years", "5+ years", or "Not specified")
     * minYears: numeric lower bound (e.g. 4 for "4-7 years", 3 for "3+ yrs", 0 for "Fresher", or null if unstated)
     * maxYears: numeric upper bound (e.g. 7 for "4-7 years", null for "3+ yrs", or null if unstated)

Company: ${companyName}
Career Page: ${careersUrl}

Clickable Links on Career Page (Max 15):
${linksList || '(No separate job links detected)'}

Career Page Text Excerpt (~2,500 chars focused on requirements & qualifications):
${focusedText}

Respond ONLY with a valid JSON object in this exact format:
{
  "matchingJobs": [
    {
      "jobTitle": "Exact Job Title",
      "experienceText": "Exact text from JD or 'Not specified'",
      "minYears": 4,
      "maxYears": 7,
      "directJobUrl": "Direct URL or career page URL"
    }
  ]
}

If no active software QA vacancies are found, return {"matchingJobs": []}.`;

  try {
    const messages = [
      {
        role: 'system',
        content: 'You are a strict technical recruiting assistant. Respond only with valid JSON containing the matchingJobs array.'
      },
      {
        role: 'user',
        content: prompt
      }
    ];

    const { content, modelUsed } = await callGroqWithFallback(messages);

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (parseErr) {
      const msg = `JSON parse failed: ${parseErr.message}`;
      runErrors.push({ type: 'JSON Parse Error', target: companyName, message: msg });
      return [];
    }

    const rawJobs = Array.isArray(parsed.matchingJobs) ? parsed.matchingJobs : [];
    const filteredJobs = [];

    for (const job of rawJobs) {
      const normalizedJob = {
        jobTitle: job.jobTitle || 'QA Role',
        experienceText: job.experienceText || 'Not specified',
        minYears: typeof job.minYears === 'number' ? job.minYears : null,
        maxYears: typeof job.maxYears === 'number' ? job.maxYears : null,
        directJobUrl: job.directJobUrl || careersUrl
      };

      if (isExperienceMatch(normalizedJob)) {
        filteredJobs.push(normalizedJob);
      } else {
        console.log(`  [Filter] ⚪ Excluded by experience/title filter: ${companyName} - ${normalizedJob.jobTitle} (${normalizedJob.experienceText}, min: ${normalizedJob.minYears}, max: ${normalizedJob.maxYears})`);
      }
    }

    return filteredJobs;
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`  [Groq Error] ${companyName}:`, errMsg);
    runErrors.push({ type: 'Groq API Error', target: companyName, message: errMsg });
    return [];
  }
}

/**
 * Scans a single company with deep JD retrieval.
 */
async function scanSingleCompany(context, comp, itemNum, total, workerId, runErrors = []) {
  if (!comp.url) return [];

  const page = await context.newPage();
  let careersUrl = null;
  let pageText = '';
  let pageLinks = [];

  try {
    await page.goto(comp.url, {
      timeout: TIMEOUT_MS,
      waitUntil: 'domcontentloaded'
    });

    careersUrl = await findCareersUrl(page, comp.url);

    if (!careersUrl) {
      console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⏩ Skipped: ${comp.name} (No career page / job board found)`);
      return [];
    }

    console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🔍 Found Career Page: ${comp.name} -> ${careersUrl}`);

    await page.goto(careersUrl, {
      timeout: TIMEOUT_MS,
      waitUntil: 'domcontentloaded'
    });
    await page.waitForTimeout(2000);

    const extracted = await extractPageTextAndLinks(page);
    pageText = extracted.text;
    pageLinks = extracted.links;

    // Deeper JD Extraction: open direct QA link if experience not explicit
    const hasExplicitExperience = /\b\d+\s*(?:[-–to]+|\+)?\s*\d*\s*(?:years?|yrs?)\b/i.test(pageText);
    if (!hasExplicitExperience && QA_PREFILTER_REGEX.test(pageText) && pageLinks.length > 0) {
      const directQaLink = pageLinks.find(l =>
        QA_PREFILTER_REGEX.test(l.text) &&
        l.href !== careersUrl &&
        !l.href.endsWith('#')
      );

      if (directQaLink && directQaLink.href) {
        try {
          console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🔎 Opening direct QA job page: ${directQaLink.href}`);
          await page.goto(directQaLink.href, { timeout: 8000, waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(1000);
          const detailData = await extractPageTextAndLinks(page);
          if (detailData.text && detailData.text.length > 50) {
            pageText += '\n\n[Full Job Description from Direct Job Page]:\n' + detailData.text;
          }
        } catch (detailErr) {}
      }
    }

  } catch (err) {
    return [];
  } finally {
    try { await page.close(); } catch (e) {}
  }

  if (!QA_PREFILTER_REGEX.test(pageText)) {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⚪ No QA keywords: ${comp.name}`);
    return [];
  }

  console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🤖 Pre-filter matched! Verifying with Groq: ${comp.name}`);
  const confirmedJobs = await verifyParkJobsWithGroq(comp.name, careersUrl, pageText, pageLinks, runErrors);

  return confirmedJobs.map(job => ({
    companyName: comp.name,
    jobTitle: job.jobTitle,
    location: comp.park || 'Kerala IT Park',
    experience: job.experienceText || 'Not specified',
    directJobLink: job.directJobUrl,
    source: `Park Directory (${comp.park || 'Kerala'})`
  }));
}

/**
 * Wraps single company scan in a hard 30-second timeout.
 */
async function scanCompanyWithHardTimeout(browser, comp, itemNum, total, workerId, runErrors = []) {
  let context = null;
  let timer = null;

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(async () => {
      console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⚠️ Hard 30s Timeout on: ${comp.name}`);
      if (context) {
        try { await context.close(); } catch (e) {}
      }
      resolve([]);
    }, COMPANY_HARD_TIMEOUT_MS);
  });

  const scanPromise = (async () => {
    try {
      context = await browser.newContext({
        ignoreHTTPSErrors: true,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
      });
      const results = await scanSingleCompany(context, comp, itemNum, total, workerId, runErrors);
      return results;
    } catch (err) {
      return [];
    } finally {
      clearTimeout(timer);
      if (context) {
        try { await context.close(); } catch (e) {}
      }
    }
  })();

  return Promise.race([scanPromise, timeoutPromise]);
}

/**
 * Calls Tavily Search API with include_raw_content: "text".
 */
async function searchTavily(apiKey, query, runErrors = []) {
  try {
    const response = await fetch(TAVILY_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        api_key: apiKey,
        query: query,
        search_depth: 'basic',
        max_results: 15,
        days: 14,
        include_raw_content: 'text',
        exclude_domains: EXCLUDE_DOMAINS
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      const errMsg = `HTTP ${response.status}: ${errText.slice(0, 150)}`;
      console.error(`  [Tavily Error] ${errMsg}`);
      runErrors.push({
        type: 'Tavily Search Error',
        target: `Query: ${query.slice(0, 50)}...`,
        message: errMsg
      });
      return [];
    }

    const data = await response.json();
    return Array.isArray(data.results) ? data.results : [];
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`  [Tavily Fetch Error] Query "${query}":`, errMsg);
    runErrors.push({
      type: 'Tavily Fetch Error',
      target: `Query: ${query.slice(0, 50)}...`,
      message: errMsg
    });
    return [];
  }
}

/**
 * Phase 2 Groq Verification for Web Discovered Roles
 */
async function verifyDiscoveryCandidateWithGroq(candidate, itemNum, total, runErrors = []) {
  let fullContent = candidate.raw_content || '';
  if (!fullContent || fullContent.length < 100) {
    fullContent = await fetchPageTextWithTimeout(candidate.url, 8000);
  }
  if (!fullContent || fullContent.length < 50) {
    fullContent = candidate.content || '';
  }

  const focusedJdText = extractRelevantJdText(fullContent, MAX_TEXT_CHARS);

  const prompt = `You are an expert technical recruiter analyzing a job opening for Software QA / Test Engineering vacancies in Kerala, India (Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode, Calicut, or Remote Kerala/India).

Candidate Profile:
- Experienced Mid/Senior QA / Software Test Engineer with 4 years and 5 months of relevant software testing experience.
- Target roles: Software QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, or Software Test Automation (web, mobile, API, game, ERP/PoS).

CRITICAL INSTRUCTIONS:
1. ONLY accept Software QA, Quality Analyst, Software Tester, Test Engineer, SDET, or Software Test Automation (web, mobile, API, game, ERP/PoS) roles.
2. STRICTLY REJECT hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, or manufacturing automation roles.
3. STRICTLY REJECT junior, associate, entry-level, intern, trainee, or fresher roles.
4. Location must be Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode, Calicut, Kerala, or Remote (India/Kerala). Exclude roles based exclusively in other cities unless specifically remote.
5. STRICTLY IGNORE blog posts, articles, software testing services offered to clients, testimonials, course/training institutes, resumes, or expired/closed listings.
6. EXPERIENCE PARSING:
   - Extract exact experienceText, minYears, and maxYears.

Job Page Details:
Title: ${candidate.title || ''}
URL: ${candidate.url || ''}

Job Description Content (~2,500 chars focused on requirements & qualifications):
${focusedJdText}

Respond ONLY with a valid JSON object in one of two formats:

If this is a genuine software QA opening:
{
  "isMatch": true,
  "companyName": "Company Name",
  "jobTitle": "Exact Job Title",
  "location": "Kochi / Trivandrum / Kozhikode / Kerala / Remote",
  "experienceText": "Exact text from JD or 'Not specified'",
  "minYears": 4,
  "maxYears": 7,
  "directJobUrl": "${candidate.url}"
}

If NOT an active software QA opening:
{
  "isMatch": false,
  "reason": "Brief reason"
}`;

  try {
    const messages = [
      {
        role: 'system',
        content: 'You are a strict technical recruiting assistant. Respond only with valid JSON matching the requested schema.'
      },
      {
        role: 'user',
        content: prompt
      }
    ];

    const { content, modelUsed } = await callGroqWithFallback(messages);

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (parseErr) {
      const msg = `JSON parse failed: ${parseErr.message}`;
      runErrors.push({
        type: 'JSON Parse Error',
        target: candidate.url || 'Candidate',
        message: msg
      });
      return null;
    }

    if (parsed.isMatch && parsed.jobTitle) {
      const candidateJob = {
        companyName: parsed.companyName || 'Unknown',
        jobTitle: parsed.jobTitle,
        location: parsed.location || 'Kerala',
        experience: parsed.experienceText || 'Not specified',
        experienceText: parsed.experienceText || 'Not specified',
        minYears: typeof parsed.minYears === 'number' ? parsed.minYears : null,
        maxYears: typeof parsed.maxYears === 'number' ? parsed.maxYears : null,
        directJobLink: parsed.directJobUrl || candidate.url,
        source: 'Web Discovery'
      };

      if (isExperienceMatch(candidateJob)) {
        console.log(`[Web Discovery] [${itemNum}/${total}] 🎯 ACCEPTED (${modelUsed}): ${candidateJob.companyName} - ${candidateJob.jobTitle} (${candidateJob.experience})`);
        return candidateJob;
      } else {
        console.log(`[Web Discovery] [${itemNum}/${total}] ⚪ Filtered out (experience / blocked title): ${candidateJob.companyName} - ${candidateJob.jobTitle} (${candidateJob.experience})`);
        return null;
      }
    } else {
      console.log(`[Web Discovery] [${itemNum}/${total}] ⚪ Groq rejected: ${candidate.title?.slice(0, 45)}... (${parsed.reason || 'No match'})`);
      return null;
    }
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[Web Discovery] [${itemNum}/${total}] ⚠️ Groq error:`, errMsg);
    runErrors.push({
      type: 'Groq API Error',
      target: candidate.url || candidate.title || 'Candidate',
      message: errMsg
    });
    return null;
  }
}

/**
 * Formats deduplicated/grouped errors into Markdown table.
 */
function formatErrorsMarkdown(runErrors) {
  if (!runErrors || runErrors.length === 0) return '';

  const errorMap = new Map();
  for (const err of runErrors) {
    const type = err.type || 'Runtime Error';
    const message = err.message || 'Unknown error occurred';
    const target = err.target || 'General';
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

/**
 * Generates date-stamped Markdown report.
 */
function generateLatestMarkdownReport(newJobs, totalCompaniesChecked, totalCandidatesEvaluated, runErrors = []) {
  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Error(s)`;

  let md = `# Kerala QA Scanner - Verified Active Openings\n\n`;
  md += `### 📋 Run Summary\n`;
  md += `- **Last Run:** ${istDateString}\n`;
  md += `- **Status:** ${statusStr}\n`;
  md += `- **Total Checked:** ${totalCompaniesChecked} park companies + ${totalCandidatesEvaluated} web discovery URLs\n`;
  md += `- **New Openings Found:** ${newJobs.length}\n`;
  md += `- **AI Verification:** Groq Multi-Model Fallback (\`${FALLBACK_MODELS.join('` / `')}\`) (Strict filter for 4y 5m Software QA)\n`;
  md += `- **Scope:** Infopark, Technopark, Cyberpark Kozhikode, UL CyberPark & Statewide Web Discovery\n\n`;
  md += `---\n\n`;

  md += `## 🎯 Brand-New Verified Openings\n\n`;

  if (newJobs.length === 0) {
    md += `*0 new roles found since the last run. All active vacancies are already tracked in the archive.*\n\n`;
  } else {
    md += `| # | Company Name | Job Title | Location / Park | Experience | Direct Job Link |\n`;
    md += `|---|---|---|---|---|---|\n`;
    newJobs.forEach((job, idx) => {
      const linkText = job.directJobLink.startsWith('http') ? `[Apply / View Role](${job.directJobLink})` : escapeMd(job.directJobLink);
      md += `| ${idx + 1} | **${escapeMd(job.companyName)}** | ${escapeMd(job.jobTitle)} | ${escapeMd(job.location)} | ${escapeMd(job.experience)} | ${linkText} |\n`;
    });
    md += `\n`;
  }

  if (runErrors.length > 0) {
    md += formatErrorsMarkdown(runErrors);
  }

  md += `---\n*Report generated automatically by Kerala QA Job Scanner. Delta-filtered against previously seen roles.*\n`;

  return md;
}

/**
 * Main execution function orchestrating Phase 1 and Phase 2 sequentially.
 */
async function runKeralaScan() {
  const startTime = Date.now();
  const dateKey = getIstDateKey();

  // Ensure results/ directory exists
  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
  }

  const latestMdFile = path.join(RESULTS_DIR, `KERALA_ROLES_${dateKey}.md`);
  const latestCsvFile = path.join(RESULTS_DIR, `kerala_roles_${dateKey}.csv`);

  console.log(`======================================================`);
  console.log(`Kerala Statewide QA Job Scanner & Web Discovery Runner`);
  console.log(`Run Date (IST): ${dateKey}`);
  console.log(`Scope: Infopark, Technopark, Cyberpark, UL CyberPark + Standalone Web`);
  console.log(`AI Models: ${FALLBACK_MODELS.join(' -> ')} | Filter: 4y 5m Software QA (Junior/Vehicle Blocked)`);
  console.log(`Pacing Delay: ${INTER_CALL_DELAY_MS / 1000}s | JD Excerpt: ~${MAX_TEXT_CHARS} chars`);
  console.log(`Daily Outputs: results/KERALA_ROLES_${dateKey}.md, results/kerala_roles_${dateKey}.csv`);
  console.log(`Persistent Files: kerala_jobs_archive.csv, kerala_seen_jobs.json`);
  console.log(`======================================================\n`);

  const runErrors = [];
  const args = process.argv.slice(2);

  // CLI limit support: --limit 5 or SCAN_LIMIT
  let limit = null;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1 && args[limitIdx + 1]) {
    limit = parseInt(args[limitIdx + 1], 10);
  } else if (process.env.SCAN_LIMIT) {
    limit = parseInt(process.env.SCAN_LIMIT, 10);
  }

  // =========================================================================
  // PHASE 1: Scan Kerala IT Park Companies
  // =========================================================================
  console.log(`\n================== PHASE 1: PARK DIRECTORIES ==================`);
  if (!fs.existsSync(COMPANIES_FILE)) {
    console.error(`Companies file not found at ${COMPANIES_FILE}. Run buildKeralaCompanies.js first.`);
    process.exit(1);
  }

  const allCompanies = JSON.parse(fs.readFileSync(COMPANIES_FILE, 'utf8'));
  const limitedCompanies = limit ? allCompanies.slice(0, limit) : allCompanies;
  let appliedSkippedCount = 0;

  const companies = [];
  for (const comp of limitedCompanies) {
    if (isCompanyIgnored(comp.name)) {
      appliedSkippedCount++;
      console.log(`  [Applied Filter] 🚫 Skipping ignored company in Phase 1: ${comp.name}`);
    } else {
      companies.push(comp);
    }
  }
  const totalParkCompanies = companies.length;

  console.log(`Loaded ${allCompanies.length} companies from ${path.basename(COMPANIES_FILE)}.`);
  console.log(`Scanning: ${totalParkCompanies} companies (${appliedSkippedCount} skipped via applied.json, Concurrency: ${CONCURRENCY})...\n`);

  const phase1Jobs = [];
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  let nextCompanyIndex = 0;
  let completedCount = 0;

  async function parkWorker(workerId) {
    while (true) {
      const i = nextCompanyIndex++;
      if (i >= totalParkCompanies) break;

      const comp = companies[i];
      const itemNum = i + 1;

      const jobs = await scanCompanyWithHardTimeout(browser, comp, itemNum, totalParkCompanies, workerId, runErrors);
      if (jobs && jobs.length > 0) {
        phase1Jobs.push(...jobs);
      }

      completedCount++;
      console.log(`[${completedCount}/${totalParkCompanies}] Done: ${comp.name} (${jobs.length} confirmed QA roles)`);
    }
  }

  const poolSize = Math.min(CONCURRENCY, totalParkCompanies);
  await Promise.all(
    Array.from({ length: poolSize }, (_, idx) => parkWorker(idx + 1))
  );

  await browser.close();
  console.log(`\nPhase 1 Complete: Found ${phase1Jobs.length} confirmed roles from park directories.`);

  // =========================================================================
  // PHASE 2: Statewide Web Discovery (Tavily + Groq)
  // =========================================================================
  console.log(`\n================== PHASE 2: STATEWIDE WEB DISCOVERY ==================`);
  const phase2Jobs = [];
  let uniqueWebCandidatesCount = 0;
  const tavilyApiKey = process.env.TAVILY_API_KEY;

  if (!tavilyApiKey) {
    const msg = 'TAVILY_API_KEY environment variable not set. Skipping Phase 2 Web Discovery.';
    console.log(`⚠️ ${msg}`);
    runErrors.push({ type: 'Configuration Warning', target: 'Phase 2 Discovery', message: msg });
  } else {
    console.log(`Executing ${TAVILY_SEARCH_QUERIES.length} expanded search queries across Kerala...`);
    const candidateUrlMap = new Map();

    for (let i = 0; i < TAVILY_SEARCH_QUERIES.length; i++) {
      const q = TAVILY_SEARCH_QUERIES[i];
      console.log(`[Query ${i + 1}/${TAVILY_SEARCH_QUERIES.length}] Searching: ${q}`);
      const results = await searchTavily(tavilyApiKey, q, runErrors);
      console.log(`  -> Retrieved ${results.length} raw results.`);

      for (const r of results) {
        if (!r.url) continue;
        const cleanUrl = r.url.split('#')[0].trim();
        if (!candidateUrlMap.has(cleanUrl)) {
          candidateUrlMap.set(cleanUrl, {
            title: r.title || '',
            url: cleanUrl,
            content: r.content || '',
            raw_content: r.raw_content || ''
          });
        }
      }
    }

    const uniqueCandidates = Array.from(candidateUrlMap.values());
    uniqueWebCandidatesCount = uniqueCandidates.length;
    console.log(`\nFound ${uniqueCandidates.length} unique candidate URLs from Tavily discovery.\n`);

    for (let i = 0; i < uniqueCandidates.length; i++) {
      const candidate = uniqueCandidates[i];
      if (isUrlIgnored(candidate.url)) {
        appliedSkippedCount++;
        console.log(`[Web Discovery] [${i + 1}/${uniqueCandidates.length}] 🚫 Skipped ignored URL (applied.json): ${candidate.url}`);
        continue;
      }

      const verifiedJob = await verifyDiscoveryCandidateWithGroq(candidate, i + 1, uniqueCandidates.length, runErrors);
      if (verifiedJob) {
        if (shouldIgnoreJob({
          companyName: verifiedJob.companyName,
          directJobUrl: verifiedJob.directJobLink,
          sourceUrl: candidate.url
        })) {
          appliedSkippedCount++;
          console.log(`[Web Discovery] [${i + 1}/${uniqueCandidates.length}] 🚫 Filtered out via applied.json: ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`);
        } else {
          phase2Jobs.push(verifiedJob);
        }
      }
    }

    console.log(`Phase 2 Complete: Found ${phase2Jobs.length} confirmed roles from web discovery.`);
  }

  // =========================================================================
  // COMBINE & DEDUPLICATE CURRENT RUN OPENINGS
  // =========================================================================
  console.log(`\n================== MERGING & DELTA FILTERING ==================`);
  const combinedCurrentJobs = [...phase1Jobs, ...phase2Jobs].filter(job => {
    if (shouldIgnoreJob({
      companyName: job.companyName,
      directJobUrl: job.directJobLink,
      sourceUrl: job.directJobLink
    })) {
      appliedSkippedCount++;
      return false;
    }
    return true;
  });
  console.log(`🚫 Skipped ${appliedSkippedCount} item(s) via applied.json ignore filter.`);
  console.log(`Total confirmed openings from Phase 1 + Phase 2: ${combinedCurrentJobs.length}`);

  const dedupedCurrentJobs = [];
  const currentRunFingerprints = new Set();

  for (const job of combinedCurrentJobs) {
    const { urlKey, titleKey } = computeFingerprints(job);
    if (!currentRunFingerprints.has(urlKey) && !currentRunFingerprints.has(titleKey)) {
      currentRunFingerprints.add(urlKey);
      currentRunFingerprints.add(titleKey);
      dedupedCurrentJobs.push(job);
    }
  }
  console.log(`Unique confirmed openings in this run: ${dedupedCurrentJobs.length}`);

  // =========================================================================
  // DELTA FILTERING AGAINST kerala_seen_jobs.json
  // =========================================================================
  let seenJobs = [];
  if (fs.existsSync(SEEN_JOBS_FILE)) {
    try {
      seenJobs = JSON.parse(fs.readFileSync(SEEN_JOBS_FILE, 'utf8'));
      if (!Array.isArray(seenJobs)) seenJobs = [];
    } catch (e) {
      seenJobs = [];
    }
  }

  const seenFingerprints = new Set();
  for (const item of seenJobs) {
    if (item.urlKey) seenFingerprints.add(item.urlKey);
    if (item.titleKey) seenFingerprints.add(item.titleKey);
    if (item.fingerprint) seenFingerprints.add(item.fingerprint);
  }
  console.log(`Loaded ${seenJobs.length} previously seen job fingerprints from ${path.basename(SEEN_JOBS_FILE)}.`);

  const brandNewJobs = [];
  const nowIso = new Date().toISOString();
  const nowIstString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: 'Asia/Kolkata'
  }).format(new Date());

  for (const job of dedupedCurrentJobs) {
    const { urlKey, titleKey } = computeFingerprints(job);
    const isAlreadySeen = seenFingerprints.has(urlKey) || seenFingerprints.has(titleKey);

    if (isAlreadySeen) {
      console.log(`  [Delta Filter] ⚪ Previously seen: ${job.companyName} - ${job.jobTitle}`);
    } else {
      console.log(`  [Delta Filter] 🆕 BRAND NEW ROLE: ${job.companyName} - ${job.jobTitle} (${job.location})`);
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
        firstSeen: nowIso
      });
    }
  }

  console.log(`\nBrand-new roles discovered this run: ${brandNewJobs.length}`);

  // =========================================================================
  // WRITE DATE-STAMPED OUTPUTS IN results/
  // =========================================================================

  // 1. Write results/KERALA_ROLES_<YYYY-MM-DD>.md
  const mdContent = generateLatestMarkdownReport(brandNewJobs, totalParkCompanies, uniqueWebCandidatesCount, runErrors);
  fs.writeFileSync(latestMdFile, mdContent, 'utf8');
  console.log(`Saved daily Markdown report to: ${latestMdFile}`);

  // 2. Write results/kerala_roles_<YYYY-MM-DD>.csv
  const latestCsvHeader = 'Company Name,Job Title,Location,Experience,Direct Job Link\n';
  const latestCsvRows = brandNewJobs.map(job => [
    escapeCsv(job.companyName),
    escapeCsv(job.jobTitle),
    escapeCsv(job.location),
    escapeCsv(job.experience),
    escapeCsv(job.directJobLink)
  ].join(',')).join('\n') + (brandNewJobs.length > 0 ? '\n' : '');

  fs.writeFileSync(latestCsvFile, latestCsvHeader + latestCsvRows, 'utf8');
  console.log(`Saved daily CSV results to: ${latestCsvFile} (${brandNewJobs.length} rows)`);

  // 3. Append to root kerala_jobs_archive.csv
  const archiveExists = fs.existsSync(ARCHIVE_CSV_FILE);
  if (!archiveExists) {
    const archiveHeader = 'Company Name,Job Title,Location,Experience,Direct Job Link,First Seen\n';
    fs.writeFileSync(ARCHIVE_CSV_FILE, archiveHeader, 'utf8');
  }

  if (brandNewJobs.length > 0) {
    const archiveRows = brandNewJobs.map(job => [
      escapeCsv(job.companyName),
      escapeCsv(job.jobTitle),
      escapeCsv(job.location),
      escapeCsv(job.experience),
      escapeCsv(job.directJobLink),
      escapeCsv(nowIstString)
    ].join(',')).join('\n') + '\n';

    fs.appendFileSync(ARCHIVE_CSV_FILE, archiveRows, 'utf8');
    console.log(`Appended ${brandNewJobs.length} new records to historical archive: ${ARCHIVE_CSV_FILE}`);
  } else {
    console.log(`No new roles to append to archive: ${ARCHIVE_CSV_FILE}`);
  }

  // 4. Update root kerala_seen_jobs.json
  fs.writeFileSync(SEEN_JOBS_FILE, JSON.stringify(seenJobs, null, 2), 'utf8');
  console.log(`Updated seen jobs repository: ${SEEN_JOBS_FILE} (${seenJobs.length} tracked jobs)`);

  // 5. Send instant Telegram alert if new roles or errors were encountered
  const reportUrl = `https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/KERALA_ROLES_${dateKey}.md`;
  await sendTelegramAlert({
    stateName: 'Kerala',
    dateStr: dateKey,
    newJobs: brandNewJobs,
    errors: runErrors,
    reportUrl
  });

  // 6. Auto-delete daily result files strictly older than 7 days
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
