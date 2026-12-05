const fs = require('fs');
const path = require('path');
const { callGroqWithFallback, FALLBACK_MODELS, INTER_CALL_DELAY_MS } = require('./groqHelper');
const { sendTelegramAlert } = require('./telegramHelper.js');
const { cleanupOldResults, pruneExpiredSeenJobs, getIstDateKey } = require('./cleanupHelper.js');
const { isCompanyIgnored, isUrlIgnored, shouldIgnoreJob } = require('./appliedFilter.js');
const { isBlockedJobTitle, isQaTitleCandidate, isExperienceMatch } = require('./filterHelpers.js');
const { processHighMatchResumes } = require('./resumeHelper.js');

// File paths
const COMPANIES_FILE = path.join(__dirname, 'bangalore_companies.json');
const ARCHIVE_CSV_FILE = path.join(__dirname, 'bangalore_jobs_archive.csv');
const SEEN_JOBS_FILE = path.join(__dirname, 'bangalore_seen_jobs.json');
const RESULTS_DIR = path.join(__dirname, 'results');

// Fetch & token limits
const ATS_FETCH_TIMEOUT_MS = 15000;
const STANDARD_ATS_CONCURRENCY = 15;
const PAGE_FETCH_TIMEOUT_MS = 8000;
const LIVE_CHECK_TIMEOUT_MS = 10000;
const WORKDAY_PACE_MS = 1000;
const MAX_ATS_AGE_DAYS = 30;
const MAX_TEXT_CHARS = 2500;
const WORKDAY_SEARCH_TERMS = ['QA', 'SDET', 'Test Engineer'];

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
  'simplyhired.co.in',
  'builtin.com',
  'wellfound.com',
  'instahyre.com',
  'cutshort.io',
  'hirist.tech',
  'internshala.com',
  'weekday.works',
  'apna.co',
  'ziprecruiter.com',
  'monsterindia.com'
];

// 6 targeted Tavily queries covering official company career pages and direct ATS boards only
const TAVILY_SEARCH_QUERIES = [
  'site:myworkdayjobs.com ("QA" OR "Quality" OR "SDET" OR "Test Engineer") ("Bengaluru" OR "Bangalore")',
  '(site:boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com) ("QA" OR "SDET" OR "Test Engineer" OR "Quality Analyst") ("Bengaluru" OR "Bangalore")',
  'site:jobs.smartrecruiters.com ("QA" OR "Quality" OR "SDET" OR "Test Engineer") ("Bengaluru" OR "Bangalore")',
  '(site:zohorecruit.in OR site:keka.com OR site:darwinbox.in) ("QA" OR "Quality Analyst" OR "Test Engineer" OR "SDET") ("Bengaluru" OR "Bangalore")',
  '("Quality Analyst" OR "QA Engineer" OR "Test Engineer") ("Bengaluru" OR "Bangalore") ("careers" OR "apply")',
  '("SDET" OR "Automation Engineer" OR "Playwright" OR "Selenium") ("Bengaluru" OR "Bangalore") ("careers" OR "jobs")'
];

const EXPIRED_JOB_MARKERS = [
  'no longer accepting applications',
  'position has been filled',
  'job has expired',
  'this job is closed',
  'job not found',
  'posting has been closed',
  'no longer available'
];

// Third-party ATS / job-board domains (lower priority than official company website domains)
const THIRD_PARTY_ATS_DOMAINS = [
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
  'smartrecruiters.com',
  'zohorecruit.in',
  'zohorecruit.com',
  'keka.com',
  'darwinbox.in',
  'bamboohr.com',
  'workable.com',
  'recruitee.com',
  'freshteam.com',
  'personio.com',
  'myworkdayjobs.com',
  'icims.com',
  'builtin.com',
  'wellfound.com',
  'instahyre.com',
  'cutshort.io',
  'hirist.tech'
];

// Non-India regions used to reject non-India remote postings
const FOREIGN_REGION_REGEX = /\b(usa|u\.s\.a\.|u\.s\.|united states|north america|canada|uk|united kingdom|england|london|europe|emea|latam|australia|sydney|melbourne|singapore|germany|berlin|france|paris|netherlands|amsterdam|ireland|dublin|brazil|mexico|japan|tokyo|philippines|manila)\b/i;
const OTHER_INDIAN_CITIES_REGEX = /\b(hyderabad|pune|chennai|mumbai|navi mumbai|thane|gurgaon|gurugram|noida|delhi|new delhi|ncr|kolkata|ahmedabad|jaipur|chandigarh|indore|coimbatore|kochi|trivandrum|thiruvananthapuram|kozhikode)\b/i;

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
  } catch (e) {
    return String(rawUrl).split('#')[0].replace(/\/+$/, '').toLowerCase().trim();
  }
}

/**
 * Extracts root domain for comparison.
 */
function getRootDomain(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.');
    if (parts.length >= 3 && ['co', 'com', 'org', 'net', 'in'].includes(parts[parts.length - 2])) {
      return parts.slice(-3).join('.');
    }
    return parts.slice(-2).join('.');
  } catch {
    return '';
  }
}

/**
 * Returns true if the URL belongs to a known third-party ATS / job board host.
 */
function isThirdPartyAtsUrl(rawUrl) {
  if (!rawUrl) return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return THIRD_PARTY_ATS_DOMAINS.some(d => host === d || host.endsWith('.' + d));
  } catch {
    return true;
  }
}

/**
 * Resolves the primary Apply Link obeying the Official Company Link Priority Rule.
 */
function resolveOfficialApplyLink({ companyCareersUrl, atsJobUrl, extractedOfficialUrl }) {
  const cleanOfficial = (extractedOfficialUrl || '').trim();
  const cleanCareers = (companyCareersUrl || '').trim();
  const cleanAts = (atsJobUrl || '').trim();

  if (cleanOfficial && /^https?:\/\//i.test(cleanOfficial) && !isThirdPartyAtsUrl(cleanOfficial)) {
    return cleanOfficial;
  }

  if (cleanAts && /^https?:\/\//i.test(cleanAts) && !isThirdPartyAtsUrl(cleanAts)) {
    return cleanAts;
  }

  if (cleanCareers && /^https?:\/\//i.test(cleanCareers)) {
    return cleanCareers;
  }

  return cleanAts || '';
}

/**
 * Strict location filter accepting ONLY Bengaluru, Bangalore, Karnataka, or India Remote.
 * Excludes US/EU/UK/other-city-only roles.
 */
function isBangaloreOrIndiaRemote(locationStr, extraContext = {}) {
  const loc = String(locationStr || '').trim();
  const country = String(extraContext.country || '').trim();
  const workplaceType = String(extraContext.workplaceType || '').trim();
  const isRemoteFlag = Boolean(extraContext.isRemote) || /\bremote\b/i.test(loc) || /\bremote\b/i.test(workplaceType);

  if (/\b(bengaluru|bangalore|karnataka)\b/i.test(loc)) {
    return true;
  }

  if (OTHER_INDIAN_CITIES_REGEX.test(loc)) {
    return false;
  }

  if (isRemoteFlag) {
    if (FOREIGN_REGION_REGEX.test(loc) && !/\bindia\b/i.test(loc)) {
      return false;
    }
    if (/\bindia\b/i.test(loc) || /^in$/i.test(country) || /\bindia\b/i.test(country)) {
      return true;
    }
  }

  return false;
}

/**
 * Strips HTML tags, decodes common entities, and normalizes whitespace.
 */
function stripHtml(html) {
  if (!html) return '';
  let text = String(html);

  text = text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');

  text = text
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

/**
 * Extracts up to maxChars prioritizing sections containing requirements, skills, experience.
 */
function extractRelevantJdText(fullText, maxChars = MAX_TEXT_CHARS) {
  if (!fullText || fullText.length <= maxChars) {
    return fullText || '';
  }

  const lines = fullText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const priorityRegex = /\b(experience|years?|yrs?|requirements?|qualifications?|skills?|responsibilities|eligibility|qa|test|tester|testing|sdet|automation|selenium|playwright|java|postman|api|sql|jmeter|mobile|android|ios|jira|azure)\b/i;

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
 * Computes deduplication keys using lowercased companyName+jobTitle and underlying ATS/discovered URL.
 */
function computeFingerprints(job) {
  const underlyingUrl = job.underlyingUrl || job.atsJobUrl || job.directJobLink || job.directJobUrl || '';
  const urlKey = normalizeJobUrl(underlyingUrl);
  const normCompany = (job.companyName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const normTitle = (job.jobTitle || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const titleKey = `${normCompany}:::${normTitle}`;
  return { urlKey, titleKey };
}

/**
 * Fetches JSON with timeout and graceful 404/error handling.
 */
async function fetchJsonWithTimeout(url, timeoutMs = ATS_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Bangalore-QA-Job-Scanner/1.0'
      }
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err.message || String(err), data: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches HTML page text with timeout for Phase 2 fallback.
 */
async function fetchPageTextWithTimeout(url, timeoutMs = PAGE_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });
    if (!res.ok) return '';
    const html = await res.text();
    return stripHtml(html);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks whether an ATS job posting is fresh (within maxAgeDays, default 30 days).
 * Supports Greenhouse (updated_at), Lever (createdAt epoch ms), Ashby (publishedAt),
 * SmartRecruiters (releasedDate), and Workday (postedOn text).
 */
function isJobFresh(job, referenceNow = new Date(), maxAgeDays = MAX_ATS_AGE_DAYS) {
  if (!job) return true;
  const ats = String(job.ats || '').toLowerCase();

  // Workday relative date string ("Posted Today", "Posted Yesterday", "Posted 5 Days Ago", "Posted 30+ Days Ago")
  if (ats === 'workday' || typeof job.postedOn === 'string') {
    const raw = String(job.postedOn || '').trim().toLowerCase();
    if (!raw) return true;
    if (/\bposted\s+today\b|\btoday\b/.test(raw)) return true;
    if (/\bposted\s+yesterday\b|\byesterday\b/.test(raw)) return true;

    const plusMatch = raw.match(/(\d+)\+\s*days?\s*ago/i);
    if (plusMatch) {
      return Number(plusMatch[1]) < maxAgeDays;
    }

    const daysMatch = raw.match(/(\d+)\s*days?\s*ago/i);
    if (daysMatch) {
      return Number(daysMatch[1]) <= maxAgeDays;
    }

    return true;
  }

  const rawTimestamp = job.postedAt;
  if (rawTimestamp === null || rawTimestamp === undefined || rawTimestamp === '') {
    return true;
  }

  let postedMs = NaN;
  if (typeof rawTimestamp === 'number') {
    postedMs = rawTimestamp;
  } else {
    postedMs = Date.parse(String(rawTimestamp));
  }

  if (isNaN(postedMs)) {
    return true;
  }

  const ageDays = (referenceNow.getTime() - postedMs) / (1000 * 60 * 60 * 24);
  return ageDays <= maxAgeDays;
}

/**
 * Returns true if page text contains expired/closed job markers.
 */
function isExpiredJobContent(text) {
  if (!text) return false;
  const lower = String(text).toLowerCase();
  return EXPIRED_JOB_MARKERS.some(marker => lower.includes(marker));
}

/**
 * Returns true if a specific job posting URL redirected back to a generic /careers or /jobs root page.
 */
function isRedirectedToGenericRoot(originalUrl, finalUrl) {
  if (!originalUrl || !finalUrl) return false;
  try {
    const origPath = new URL(originalUrl).pathname.replace(/\/+$/, '').toLowerCase();
    const finalPath = new URL(finalUrl).pathname.replace(/\/+$/, '').toLowerCase();

    if (!origPath || origPath === finalPath) return false;

    const genericRootRegex = /^(\/[a-z]{2}(-[a-z]{2})?)?\/(careers?|jobs?|openings?|vacancies?|join-us|work-with-us)?$/i;
    const origIsGeneric = genericRootRegex.test(origPath);
    const finalIsGeneric = genericRootRegex.test(finalPath);

    return !origIsGeneric && finalIsGeneric;
  } catch {
    return false;
  }
}

/**
 * Live HTTP fetch check for Tavily URLs (10s timeout) before calling Groq.
 * Rejects 404/410/>=500, redirects from specific postings back to generic /careers or /jobs roots,
 * and pages containing expired job markers.
 */
async function checkLiveTavilyUrl(rawUrl, timeoutMs = LIVE_CHECK_TIMEOUT_MS) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return { ok: false, reason: 'Invalid URL' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(rawUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });

    if (res.status === 404 || res.status === 410 || res.status >= 500) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    if (isRedirectedToGenericRoot(rawUrl, res.url)) {
      return { ok: false, reason: `Redirected from posting to generic root (${res.url})` };
    }

    const html = await res.text();
    const pageText = stripHtml(html);

    if (isExpiredJobContent(pageText)) {
      return { ok: false, reason: 'Expired/closed job marker detected' };
    }

    return { ok: true, finalUrl: res.url, pageText };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? 'Timeout after 10s' : (err.message || String(err));
    return { ok: false, reason: `Fetch failed (${msg})` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalizes jobs from Greenhouse, Lever, Ashby, SmartRecruiters, or Workday API responses.
 */
async function fetchAtsBoardJobs(company, runErrors = []) {
  const ats = String(company.ats || '').toLowerCase().trim();

  if (ats === 'workday') {
    return fetchWorkdayBoardJobs(company, runErrors);
  }

  const token = String(company.boardToken || '').trim();
  if (!ats || !token) {
    console.warn(`  [ATS Skip] ${company.name}: Missing ats or boardToken.`);
    return [];
  }

  let endpoint = '';
  if (ats === 'greenhouse') {
    endpoint = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`;
  } else if (ats === 'lever') {
    endpoint = `https://api.lever.co/v0/postings/${encodeURIComponent(token)}?mode=json`;
  } else if (ats === 'ashby') {
    endpoint = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(token)}`;
  } else if (ats === 'smartrecruiters') {
    endpoint = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(token)}/postings?limit=100`;
  } else {
    const msg = `Unsupported ATS "${ats}"`;
    console.warn(`  [ATS Warning] ${company.name}: ${msg}`);
    runErrors.push({ type: 'Configuration Warning', target: company.name, message: msg });
    return [];
  }

  const res = await fetchJsonWithTimeout(endpoint);
  if (!res.ok) {
    const detail = res.status === 404
      ? `Board returned 404 (invalid/changed token "${token}" on ${ats})`
      : (res.error ? `Fetch error: ${res.error}` : `HTTP ${res.status} on ${ats}`);
    console.warn(`  [ATS Warning] ${company.name}: ${detail}`);
    runErrors.push({ type: 'ATS Fetch Warning', target: company.name, message: detail });
    return [];
  }

  const normalized = [];

  if (ats === 'greenhouse') {
    const jobs = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
    for (const j of jobs) {
      const officeNames = Array.isArray(j.offices)
        ? j.offices.map(o => o?.name || o?.location).filter(Boolean).join(', ')
        : '';
      const loc = [j.location?.name, officeNames].filter(Boolean).join(' | ');
      normalized.push({
        companyName: company.name,
        careersUrl: company.careersUrl,
        ats: 'Greenhouse',
        title: j.title || '',
        location: loc || 'Unspecified',
        country: '',
        workplaceType: '',
        isRemote: /\bremote\b/i.test(loc),
        postedAt: j.updated_at || null,
        atsJobUrl: j.absolute_url || '',
        jdText: stripHtml(j.content || '')
      });
    }
  } else if (ats === 'lever') {
    const jobs = Array.isArray(res.data) ? res.data : [];
    for (const j of jobs) {
      const allLocs = Array.isArray(j.categories?.allLocations)
        ? j.categories.allLocations.join(', ')
        : '';
      const loc = [j.categories?.location, allLocs].filter(Boolean).join(' | ');
      const listSections = Array.isArray(j.lists)
        ? j.lists.map(l => `${l.text || ''}\n${stripHtml(l.content || '')}`).join('\n\n')
        : '';
      const fullJd = [
        j.descriptionPlain || stripHtml(j.description || ''),
        listSections,
        j.additionalPlain || stripHtml(j.additional || '')
      ].filter(Boolean).join('\n\n');

      normalized.push({
        companyName: company.name,
        careersUrl: company.careersUrl,
        ats: 'Lever',
        title: j.text || '',
        location: loc || 'Unspecified',
        country: j.country || '',
        workplaceType: j.workplaceType || '',
        isRemote: String(j.workplaceType || '').toLowerCase() === 'remote' || /\bremote\b/i.test(loc),
        postedAt: typeof j.createdAt === 'number' ? j.createdAt : null,
        atsJobUrl: j.hostedUrl || j.applyUrl || '',
        jdText: fullJd
      });
    }
  } else if (ats === 'ashby') {
    const jobs = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
    for (const j of jobs) {
      const secondary = Array.isArray(j.secondaryLocations)
        ? j.secondaryLocations.map(s => (typeof s === 'string' ? s : s?.location)).filter(Boolean).join(', ')
        : '';
      const loc = [j.location, secondary].filter(Boolean).join(' | ');
      const jdText = j.descriptionPlain || stripHtml(j.descriptionHtml || '');

      normalized.push({
        companyName: company.name,
        careersUrl: company.careersUrl,
        ats: 'Ashby',
        title: j.title || '',
        location: loc || 'Unspecified',
        country: j.address?.postalAddress?.addressCountry || '',
        workplaceType: j.workplaceType || '',
        isRemote: Boolean(j.isRemote) || /\bremote\b/i.test(loc),
        postedAt: j.publishedAt || null,
        atsJobUrl: j.jobUrl || j.applyUrl || '',
        jdText
      });
    }
  } else if (ats === 'smartrecruiters') {
    const postings = Array.isArray(res.data?.content) ? res.data.content : [];
    for (const j of postings) {
      const title = j.name || '';
      const locObj = j.location || {};
      const loc = [locObj.fullLocation, locObj.city, locObj.region, locObj.country]
        .filter(Boolean)
        .join(', ') || 'Unspecified';
      const country = locObj.country || '';
      const isRemote = Boolean(locObj.remote) || /\bremote\b/i.test(loc);

      const baseItem = {
        companyName: company.name,
        careersUrl: company.careersUrl,
        ats: 'SmartRecruiters',
        title,
        location: loc,
        country,
        workplaceType: locObj.hybrid ? 'hybrid' : (locObj.remote ? 'remote' : ''),
        isRemote,
        postedAt: j.releasedDate || null,
        atsJobUrl: j.id ? `https://jobs.smartrecruiters.com/${encodeURIComponent(token)}/${j.id}` : '',
        jdText: ''
      };

      // Filter locally FIRST (title, location, and 30-day freshness) before fetching full posting details
      if (j.id && isQaTitleCandidate(title) && isBangaloreOrIndiaRemote(loc, baseItem) && isJobFresh(baseItem)) {
        const detailUrl = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(token)}/postings/${encodeURIComponent(j.id)}`;
        const detailRes = await fetchJsonWithTimeout(detailUrl);
        if (detailRes.ok && detailRes.data) {
          const sections = detailRes.data.jobAd?.sections || {};
          const jobDesc = stripHtml(sections.jobDescription?.text || '');
          const quals = stripHtml(sections.qualifications?.text || '');
          baseItem.jdText = [jobDesc, quals].filter(Boolean).join('\n\n');
          baseItem.atsJobUrl = detailRes.data.postingUrl || detailRes.data.applyUrl || baseItem.atsJobUrl;
        } else {
          const detailErr = detailRes.status
            ? `HTTP ${detailRes.status} fetching posting ${j.id}`
            : `Fetch error on posting ${j.id}: ${detailRes.error || 'unknown'}`;
          console.warn(`  [SmartRecruiters Detail Warning] ${company.name}: ${detailErr}`);
          runErrors.push({ type: 'ATS Detail Warning', target: `${company.name} (${j.id})`, message: detailErr });
        }
      }

      normalized.push(baseItem);
    }
  }

  return normalized;
}

/**
 * Fetches Workday CXS JSON postings for search terms ["QA", "SDET", "Test Engineer"],
 * deduplicates by externalPath, filters locally, and fetches full details for passing roles.
 */
async function fetchWorkdayBoardJobs(company, runErrors = []) {
  const { workdayHost, tenant, board } = company;
  if (!workdayHost || !tenant || !board) {
    console.warn(`  [Workday Skip] ${company.name}: Missing workdayHost, tenant, or board.`);
    return [];
  }

  const listEndpoint = `https://${workdayHost}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(board)}/jobs`;
  const byExternalPath = new Map();

  for (const term of WORKDAY_SEARCH_TERMS) {
    let attemptOk = false;
    let lastStatus = 0;
    let lastErr = '';

    for (let attempt = 1; attempt <= 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ATS_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(listEndpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Origin': `https://${workdayHost}`,
            'Referer': `https://${workdayHost}/${board}`
          },
          body: JSON.stringify({
            appliedFacets: {},
            limit: 20,
            offset: 0,
            searchText: term
          })
        });

        if (res.ok) {
          const data = await res.json();
          const postings = Array.isArray(data?.jobPostings) ? data.jobPostings : [];
          for (const p of postings) {
            if (p && p.externalPath && !byExternalPath.has(p.externalPath)) {
              byExternalPath.set(p.externalPath, p);
            }
          }
          attemptOk = true;
          break;
        }

        lastStatus = res.status;
        if (res.status === 429 && attempt === 1) {
          await new Promise(r => setTimeout(r, 3000));
          continue;
        }
        break;
      } catch (err) {
        lastErr = err.message || String(err);
        break;
      } finally {
        clearTimeout(timer);
      }
    }

    if (!attemptOk && lastStatus !== 0) {
      const msg = `Workday HTTP ${lastStatus} for term "${term}" (${workdayHost}/${board})`;
      console.warn(`  [Workday Warning] ${company.name}: ${msg}`);
      runErrors.push({ type: 'ATS Fetch Warning', target: company.name, message: msg });
      if (lastStatus === 404 || lastStatus === 429) {
        return [];
      }
    } else if (!attemptOk && lastErr) {
      const msg = `Workday fetch error for term "${term}": ${lastErr}`;
      console.warn(`  [Workday Warning] ${company.name}: ${msg}`);
      runErrors.push({ type: 'ATS Fetch Warning', target: company.name, message: msg });
      return [];
    }
  }

  const normalized = [];
  for (const p of byExternalPath.values()) {
    const title = p.title || '';
    const loc = p.locationsText || 'Unspecified';
    const summaryPostedOn = p.postedOn || '';
    const baseItem = {
      companyName: company.name,
      careersUrl: company.careersUrl,
      ats: 'Workday',
      title,
      location: loc,
      country: /\bindia\b/i.test(loc) ? 'IN' : '',
      workplaceType: /\bremote\b/i.test(loc) ? 'remote' : '',
      isRemote: /\bremote\b/i.test(loc),
      postedOn: summaryPostedOn,
      atsJobUrl: `https://${workdayHost}/en-US/${board}${p.externalPath}`,
      jdText: ''
    };

    // Local pre-filter BEFORE fetching full Workday job details
    if (isQaTitleCandidate(title) && isBangaloreOrIndiaRemote(loc, baseItem) && isJobFresh(baseItem)) {
      const detailEndpoint = `https://${workdayHost}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(board)}${p.externalPath}`;
      const detRes = await fetchJsonWithTimeout(detailEndpoint);
      if (detRes.ok && detRes.data?.jobPostingInfo) {
        const info = detRes.data.jobPostingInfo;
        baseItem.jdText = stripHtml(info.jobDescription || '');
        baseItem.postedOn = info.postedOn || baseItem.postedOn;
        if (info.location) {
          baseItem.location = info.location;
        }
      } else {
        const detMsg = detRes.status
          ? `HTTP ${detRes.status} on Workday detail ${p.externalPath}`
          : `Workday detail error: ${detRes.error || 'unknown'}`;
        console.warn(`  [Workday Detail Warning] ${company.name}: ${detMsg}`);
        runErrors.push({ type: 'ATS Detail Warning', target: `${company.name} (${p.externalPath})`, message: detMsg });
      }
    }

    normalized.push(baseItem);
  }

  return normalized;
}

/**
 * Verifies a pre-filtered ATS job with Groq: experience parsing, location gate,
 * and Smart Stack-Match Scoring (0-100, used internally for ranking).
 */
async function verifyAtsJobWithGroq(rawJob, itemNum, total, runErrors = []) {
  if (!process.env.GROQ_API_KEY) {
    const msg = 'GROQ_API_KEY environment variable not set.';
    runErrors.push({ type: 'Configuration Error', target: rawJob.companyName, message: msg });
    return null;
  }

  const focusedJdText = extractRelevantJdText(rawJob.jdText, MAX_TEXT_CHARS);
  const companyDomain = getRootDomain(rawJob.careersUrl);

  const prompt = `You are an expert technical recruiter evaluating a Software QA / Test Engineering opening in Bangalore (Bengaluru), India.

Candidate Profile:
- Mid/Senior QA / Software Test Engineer with 4 years and 5 months of software testing experience.
- Core Tech Stack to score against (0-100):
  1. Selenium + Java (Page Object Model / POM, TestNG, Maven)
  2. Playwright + JavaScript / TypeScript
  3. Postman & REST API Testing
  4. SQL
  5. JMeter (Performance Testing)
  6. Azure DevOps & JIRA
  7. Manual Testing, PoS / Retail ERP, Android & iOS Mobile Testing

CRITICAL RULES:
1. ONLY accept genuine Software QA, Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, or Software Test Automation roles.
2. STRICTLY REJECT hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, manufacturing automation, or non-software QA roles.
3. STRICTLY REJECT junior, associate, entry-level, intern, trainee, or fresher roles.
4. LOCATION GATE: Accept ONLY roles in Bengaluru, Bangalore, Karnataka, or Remote (India). STRICTLY REJECT roles based exclusively in other Indian cities (Hyderabad, Pune, Chennai, Mumbai, Gurgaon, Noida, Delhi) or other countries (US, UK, EU, Singapore, etc.).
5. EXPERIENCE PARSING: Extract experienceText (e.g. "3-6 years", "4+ yrs", or "Not specified"), minYears (number or null), and maxYears (number or null).
6. SMART STACK-MATCH SCORING: Score 0-100 reflecting how well the JD aligns with the candidate's core tech stack above, and list matchingSkills (array of matching skills found in the JD).
7. OFFICIAL URL CHECK: If the JD text contains a specific direct job link on the company's own domain (${companyDomain || 'company domain'}), return it as "officialCompanyUrl"; otherwise return null.

Company: ${rawJob.companyName}
Official Careers Page: ${rawJob.careersUrl || 'Not provided'}
Job Title: ${rawJob.title}
Reported Location: ${rawJob.location}
ATS URL: ${rawJob.atsJobUrl}

Job Description Excerpt (~2,500 chars):
${focusedJdText}

Respond ONLY with a valid JSON object:
If accepted:
{
  "isMatch": true,
  "jobTitle": "Exact Job Title",
  "location": "Bengaluru / Bangalore / Remote (India)",
  "experienceText": "Exact snippet or 'Not specified'",
  "minYears": 3,
  "maxYears": 6,
  "matchScore": 82,
  "matchingSkills": ["Selenium", "Java", "REST API"],
  "officialCompanyUrl": null
}
If rejected:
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
      { role: 'user', content: prompt }
    ];

    const { content, modelUsed } = await callGroqWithFallback(messages);
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (parseErr) {
      runErrors.push({
        type: 'JSON Parse Error',
        target: `${rawJob.companyName} - ${rawJob.title}`,
        message: `JSON parse failed: ${parseErr.message}`
      });
      return null;
    }

    if (!parsed.isMatch) {
      console.log(`[Phase 1] [${itemNum}/${total}] ⚪ Groq rejected: ${rawJob.companyName} - ${rawJob.title} (${parsed.reason || 'No match'})`);
      return null;
    }

    const resolvedLocation = parsed.location || rawJob.location || 'Bangalore';
    if (!isBangaloreOrIndiaRemote(resolvedLocation, rawJob)) {
      console.log(`[Phase 1] [${itemNum}/${total}] ⚪ Filtered by location gate: ${rawJob.companyName} - ${rawJob.title} (${resolvedLocation})`);
      return null;
    }

    const matchScore = Math.max(0, Math.min(100, Math.round(Number(parsed.matchScore) || 0)));
    const matchingSkills = Array.isArray(parsed.matchingSkills)
      ? parsed.matchingSkills.map(s => String(s).trim()).filter(Boolean)
      : [];

    const directJobLink = resolveOfficialApplyLink({
      companyCareersUrl: rawJob.careersUrl,
      atsJobUrl: rawJob.atsJobUrl,
      extractedOfficialUrl: parsed.officialCompanyUrl
    });

    const jobObj = {
      companyName: rawJob.companyName,
      jobTitle: parsed.jobTitle || rawJob.title,
      location: resolvedLocation,
      experience: parsed.experienceText || 'Not specified',
      minYears: typeof parsed.minYears === 'number' ? parsed.minYears : null,
      maxYears: typeof parsed.maxYears === 'number' ? parsed.maxYears : null,
      matchScore,
      matchingSkills,
      jdSnippet: focusedJdText,
      directJobLink,
      atsJobUrl: rawJob.atsJobUrl,
      underlyingUrl: rawJob.atsJobUrl || directJobLink,
      source: `ATS Fast-Track (${rawJob.ats})`
    };

    if (!isExperienceMatch(jobObj)) {
      console.log(`[Phase 1] [${itemNum}/${total}] ⚪ Filtered by experience/title gate: ${jobObj.companyName} - ${jobObj.jobTitle} (${jobObj.experience})`);
      return null;
    }

    console.log(`[Phase 1] [${itemNum}/${total}] 🎯 ACCEPTED (${modelUsed}, Score ${matchScore}/100): ${jobObj.companyName} - ${jobObj.jobTitle} (${jobObj.experience})`);
    return jobObj;
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[Phase 1] [${itemNum}/${total}] ⚠️ Groq error (${rawJob.companyName}):`, errMsg);
    runErrors.push({
      type: 'Groq API Error',
      target: `${rawJob.companyName} - ${rawJob.title}`,
      message: errMsg
    });
    return null;
  }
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
        query,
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
 * Phase 2 Groq verification for Tavily web-discovered Bangalore QA candidates.
 * Prioritizes official company website links over third-party ATS links.
 */
async function verifyDiscoveryCandidateWithGroq(candidate, itemNum, total, runErrors = [], companyCareersMap = new Map()) {
  if (!process.env.GROQ_API_KEY) {
    const msg = 'GROQ_API_KEY environment variable not set.';
    runErrors.push({ type: 'Configuration Error', target: candidate.url || 'Discovery', message: msg });
    return null;
  }

  let fullContent = candidate.raw_content || '';
  if (!fullContent || fullContent.length < 100) {
    fullContent = await fetchPageTextWithTimeout(candidate.url, PAGE_FETCH_TIMEOUT_MS);
  }
  if (!fullContent || fullContent.length < 50) {
    fullContent = candidate.content || '';
  }

  const focusedJdText = extractRelevantJdText(fullContent, MAX_TEXT_CHARS);

  const prompt = `You are an expert technical recruiter analyzing a web-discovered job page for Software QA / Test Engineering vacancies in Bangalore (Bengaluru), India.

Candidate Profile:
- Mid/Senior QA / Software Test Engineer with 4 years and 5 months of software testing experience.
- Core Tech Stack to score against (0-100):
  1. Selenium + Java (POM, TestNG, Maven)
  2. Playwright + JS/TS
  3. Postman & REST API Testing
  4. SQL
  5. JMeter
  6. Azure DevOps & JIRA
  7. Manual Testing, PoS / Retail ERP, Android & iOS Mobile Testing

CRITICAL INSTRUCTIONS:
1. ONLY accept genuine Software QA, Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, or Software Test Automation roles.
2. STRICTLY REJECT hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, manufacturing automation, or non-software roles.
3. STRICTLY REJECT junior, associate, entry-level, intern, trainee, or fresher roles.
4. LOCATION GATE: Accept ONLY roles located in Bengaluru, Bangalore, Karnataka, or Remote (India). STRICTLY REJECT roles based exclusively in other cities (Hyderabad, Pune, Chennai, Mumbai, Gurgaon, Noida, Delhi) or other countries (US, UK, EU, Singapore, etc.).
5. STRICTLY IGNORE blog posts, articles, testing service pages, training institutes, resumes, or closed listings.
6. OFFICIAL COMPANY LINK PRIORITY: Inspect the page text and URL carefully. If an official company website career/apply URL (on the company's own domain, NOT greenhouse/lever/ashby/zohorecruit/keka/darwinbox) appears in the text or if the page itself is on the company's official domain, return it in "officialCompanyUrl". Otherwise return null.
7. EXPERIENCE & STACK SCORING: Extract exact experienceText, minYears, maxYears, matchScore (0-100), and matchingSkills array.

Job Page Details:
Title: ${candidate.title || ''}
Discovered URL: ${candidate.url || ''}

Job Description Content (~2,500 chars):
${focusedJdText}

Respond ONLY with a valid JSON object:
If genuine software QA opening matching location:
{
  "isMatch": true,
  "companyName": "Company Name",
  "jobTitle": "Exact Job Title",
  "location": "Bengaluru / Bangalore / Remote (India)",
  "experienceText": "Exact snippet or 'Not specified'",
  "minYears": 3,
  "maxYears": 6,
  "matchScore": 80,
  "matchingSkills": ["Playwright", "TypeScript", "REST API"],
  "officialCompanyUrl": "https://company.com/careers/job-id or null"
}
If NOT a match:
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
      { role: 'user', content: prompt }
    ];

    const { content, modelUsed } = await callGroqWithFallback(messages);

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (parseErr) {
      runErrors.push({
        type: 'JSON Parse Error',
        target: candidate.url || 'Candidate',
        message: `JSON parse failed: ${parseErr.message}`
      });
      return null;
    }

    if (!parsed.isMatch || !parsed.jobTitle) {
      console.log(`[Phase 2] [${itemNum}/${total}] ⚪ Groq rejected: ${candidate.title?.slice(0, 45)}... (${parsed.reason || 'No match'})`);
      return null;
    }

    const location = parsed.location || 'Bangalore';
    if (!isBangaloreOrIndiaRemote(location)) {
      console.log(`[Phase 2] [${itemNum}/${total}] ⚪ Filtered by location gate: ${parsed.companyName || 'Unknown'} - ${parsed.jobTitle} (${location})`);
      return null;
    }

    const matchScore = Math.max(0, Math.min(100, Math.round(Number(parsed.matchScore) || 0)));
    const matchingSkills = Array.isArray(parsed.matchingSkills)
      ? parsed.matchingSkills.map(s => String(s).trim()).filter(Boolean)
      : [];

    const normCompanyKey = (parsed.companyName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const knownCareersUrl = companyCareersMap.get(normCompanyKey) || '';

    const directJobLink = resolveOfficialApplyLink({
      companyCareersUrl: knownCareersUrl,
      atsJobUrl: candidate.url,
      extractedOfficialUrl: parsed.officialCompanyUrl
    });

    const candidateJob = {
      companyName: parsed.companyName || 'Unknown',
      jobTitle: parsed.jobTitle,
      location,
      experience: parsed.experienceText || 'Not specified',
      minYears: typeof parsed.minYears === 'number' ? parsed.minYears : null,
      maxYears: typeof parsed.maxYears === 'number' ? parsed.maxYears : null,
      matchScore,
      matchingSkills,
      jdSnippet: focusedJdText,
      directJobLink,
      atsJobUrl: candidate.url,
      underlyingUrl: candidate.url || directJobLink,
      source: 'Web Discovery'
    };

    if (!isExperienceMatch(candidateJob)) {
      console.log(`[Phase 2] [${itemNum}/${total}] ⚪ Filtered by experience/title gate: ${candidateJob.companyName} - ${candidateJob.jobTitle} (${candidateJob.experience})`);
      return null;
    }

    console.log(`[Phase 2] [${itemNum}/${total}] 🎯 ACCEPTED (${modelUsed}, Score ${matchScore}/100): ${candidateJob.companyName} - ${candidateJob.jobTitle} (${candidateJob.experience})`);
    return candidateJob;
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[Phase 2] [${itemNum}/${total}] ⚠️ Groq error:`, errMsg);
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
 * Generates date-stamped Markdown report for Bangalore matching Kerala's exact column schema.
 */
function generateBangaloreMarkdownReport(newJobs, totalCompaniesChecked, totalCandidatesEvaluated, runErrors = []) {
  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Warning/Error(s)`;

  let md = `# Bangalore QA Scanner - Verified Active Openings\n\n`;
  md += `### 📋 Run Summary\n`;
  md += `- **Last Run:** ${istDateString}\n`;
  md += `- **Status:** ${statusStr}\n`;
  md += `- **Total Checked:** ${totalCompaniesChecked} ATS company boards (Greenhouse / Lever / Ashby / SmartRecruiters / Workday) + ${totalCandidatesEvaluated} web discovery URLs\n`;
  md += `- **New Openings Found:** ${newJobs.length}\n`;
  md += `- **AI Verification:** Groq Multi-Model Fallback (\`${FALLBACK_MODELS.join('` / `')}\`) (Strict filter for 4y 5m Software QA)\n`;
  md += `- **Scope:** Bengaluru / Bangalore & India Remote (Official Company Apply Links Prioritized)\n\n`;
  md += `---\n\n`;

  md += `## 🎯 Brand-New Verified Openings\n\n`;

  if (newJobs.length === 0) {
    md += `*0 new roles found since the last run. All active vacancies are already tracked in the archive.*\n\n`;
  } else {
    md += `| # | Company Name | Job Title | Location / Park | Experience | Direct Job Link |\n`;
    md += `|---|---|---|---|---|---|\n`;
    newJobs.forEach((job, idx) => {
      const linkText = job.directJobLink && job.directJobLink.startsWith('http')
        ? `[Apply / View Role](${job.directJobLink})`
        : escapeMd(job.directJobLink || 'N/A');
      md += `| ${idx + 1} | **${escapeMd(job.companyName)}** | ${escapeMd(job.jobTitle)} | ${escapeMd(job.location)} | ${escapeMd(job.experience)} | ${linkText} |\n`;
    });
    md += `\n`;
  }

  if (runErrors.length > 0) {
    md += formatErrorsMarkdown(runErrors);
  }

  md += `---\n*Report generated automatically by Bangalore QA Job Scanner. Delta-filtered against previously seen roles.*\n`;

  return md;
}

/**
 * Main execution orchestrating Phase 1 (ATS JSON Fast-Track) and Phase 2 (Tavily Web Discovery).
 */
async function runBangaloreScan() {
  const startTime = Date.now();
  const dateKey = getIstDateKey();

  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
  }

  const latestMdFile = path.join(RESULTS_DIR, `BANGALORE_ROLES_${dateKey}.md`);
  const latestCsvFile = path.join(RESULTS_DIR, `bangalore_roles_${dateKey}.csv`);

  console.log(`======================================================`);
  console.log(`Bangalore QA Job Scanner & Web Discovery Runner`);
  console.log(`Run Date (IST): ${dateKey}`);
  console.log(`Scope: ATS Fast-Track (Greenhouse / Lever / Ashby / SmartRecruiters / Workday) + Tavily Bangalore Web`);
  console.log(`AI Models: ${FALLBACK_MODELS.join(' -> ')} | Filter: 4y 5m Software QA`);
  console.log(`Pacing Delay: ${INTER_CALL_DELAY_MS / 1000}s | Official Company Link Priority: Enabled`);
  console.log(`Daily Outputs: results/BANGALORE_ROLES_${dateKey}.md, results/bangalore_roles_${dateKey}.csv`);
  console.log(`======================================================\n`);

  const runErrors = [];
  const args = process.argv.slice(2);

  let limit = null;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1 && args[limitIdx + 1]) {
    limit = parseInt(args[limitIdx + 1], 10);
  } else if (process.env.SCAN_LIMIT) {
    limit = parseInt(process.env.SCAN_LIMIT, 10);
  }

  // =========================================================================
  // PHASE 1: ATS JSON Fast-Track (Greenhouse, Lever, Ashby)
  // =========================================================================
  console.log(`================== PHASE 1: ATS JSON FAST-TRACK ==================`);
  if (!fs.existsSync(COMPANIES_FILE)) {
    console.error(`Companies file not found at ${COMPANIES_FILE}.`);
    process.exit(1);
  }

  const allCompanies = JSON.parse(fs.readFileSync(COMPANIES_FILE, 'utf8'));
  const companyCareersMap = new Map(
    allCompanies.map(c => [(c.name || '').toLowerCase().replace(/[^a-z0-9]/g, ''), c.careersUrl])
  );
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
  const totalCompaniesChecked = companies.length;

  console.log(`Loaded ${allCompanies.length} companies from ${path.basename(COMPANIES_FILE)}. Scanning ${totalCompaniesChecked} (${appliedSkippedCount} skipped via applied.json)...\n`);

  let staleFilteredCount = 0;
  const prefilteredAtsCandidates = [];
  const standardCompanies = companies.filter(c => String(c.ats || '').toLowerCase() !== 'workday');
  const workdayCompanies = companies.filter(c => String(c.ats || '').toLowerCase() === 'workday');

  function filterLocalCompanyJobs(comp, jobs) {
    let localStaleCount = 0;
    const localMatches = jobs.filter(j => {
      if (!isQaTitleCandidate(j.title) || !isBangaloreOrIndiaRemote(j.location, j)) {
        return false;
      }
      if (!isJobFresh(j)) {
        staleFilteredCount++;
        localStaleCount++;
        return false;
      }
      if (isUrlIgnored(j.atsJobUrl)) {
        appliedSkippedCount++;
        console.log(`  [Applied Filter] 🚫 Skipping ignored ATS URL in Phase 1: ${j.atsJobUrl}`);
        return false;
      }
      return true;
    });
    const staleNote = localStaleCount > 0 ? ` (${localStaleCount} stale >30d skipped)` : '';
    console.log(`  [${String(comp.ats || '').toUpperCase()}] ${comp.name}: ${jobs.length} total jobs -> ${localMatches.length} fresh QA candidates${staleNote}`);
    return localMatches;
  }

  const standardResults = [];
  for (let i = 0; i < standardCompanies.length; i += STANDARD_ATS_CONCURRENCY) {
    const batch = standardCompanies.slice(i, i + STANDARD_ATS_CONCURRENCY);
    const batchRes = await Promise.all(
      batch.map(async (comp) => {
        const jobs = await fetchAtsBoardJobs(comp, runErrors);
        return filterLocalCompanyJobs(comp, jobs);
      })
    );
    standardResults.push(...batchRes);
  }
  for (const list of standardResults) {
    prefilteredAtsCandidates.push(...list);
  }

  // Serialize Workday requests with pacing to avoid IP-level HTTP 429 throttling
  for (let idx = 0; idx < workdayCompanies.length; idx++) {
    if (idx > 0) {
      await new Promise(r => setTimeout(r, WORKDAY_PACE_MS));
    }
    const comp = workdayCompanies[idx];
    const jobs = await fetchAtsBoardJobs(comp, runErrors);
    prefilteredAtsCandidates.push(...filterLocalCompanyJobs(comp, jobs));
  }

  console.log(`🕰️ [Freshness Filter] Skipped ${staleFilteredCount} stale/ghost ATS job(s) strictly older than ${MAX_ATS_AGE_DAYS} days.`);
  console.log(`\nPhase 1 Local Pre-Filter Complete: ${prefilteredAtsCandidates.length} candidates queued for Groq verification.\n`);

  const phase1Jobs = [];
  for (let i = 0; i < prefilteredAtsCandidates.length; i++) {
    const verified = await verifyAtsJobWithGroq(
      prefilteredAtsCandidates[i],
      i + 1,
      prefilteredAtsCandidates.length,
      runErrors
    );
    if (verified) {
      phase1Jobs.push(verified);
    }
  }
  console.log(`\nPhase 1 Complete: ${phase1Jobs.length} verified roles from ATS fast-track.`);

  // =========================================================================
  // PHASE 2: Bangalore Web Discovery (Tavily + Groq)
  // =========================================================================
  console.log(`\n================== PHASE 2: BANGALORE WEB DISCOVERY ==================`);
  const phase2Jobs = [];
  let uniqueWebCandidatesCount = 0;
  const tavilyApiKey = process.env.TAVILY_API_KEY;

  if (!tavilyApiKey) {
    const msg = 'TAVILY_API_KEY environment variable not set. Skipping Phase 2 Web Discovery.';
    console.log(`⚠️ ${msg}`);
    runErrors.push({ type: 'Configuration Warning', target: 'Phase 2 Discovery', message: msg });
  } else {
    console.log(`Executing ${TAVILY_SEARCH_QUERIES.length} focused Tavily queries for Bangalore QA roles...`);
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

    let deadTavilyCount = 0;
    for (let i = 0; i < uniqueCandidates.length; i++) {
      const candidate = uniqueCandidates[i];
      if (isUrlIgnored(candidate.url)) {
        appliedSkippedCount++;
        console.log(`[Phase 2] [${i + 1}/${uniqueCandidates.length}] 🚫 Skipped ignored URL (applied.json): ${candidate.url}`);
        continue;
      }

      const liveCheck = await checkLiveTavilyUrl(candidate.url, LIVE_CHECK_TIMEOUT_MS);
      if (!liveCheck.ok) {
        deadTavilyCount++;
        console.log(`[Phase 2] [${i + 1}/${uniqueCandidates.length}] 🪦 Rejected by live-check gate: ${candidate.url} (${liveCheck.reason})`);
        continue;
      }

      if (!candidate.raw_content && liveCheck.pageText) {
        candidate.raw_content = liveCheck.pageText;
      }

      const verifiedJob = await verifyDiscoveryCandidateWithGroq(
        candidate,
        i + 1,
        uniqueCandidates.length,
        runErrors,
        companyCareersMap
      );
      if (verifiedJob) {
        if (shouldIgnoreJob({
          companyName: verifiedJob.companyName,
          directJobUrl: verifiedJob.directJobLink,
          sourceUrl: candidate.url
        })) {
          appliedSkippedCount++;
          console.log(`[Phase 2] [${i + 1}/${uniqueCandidates.length}] 🚫 Filtered out via applied.json: ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`);
        } else {
          phase2Jobs.push(verifiedJob);
        }
      }
    }

    console.log(`🪦 [Live-Check Gate] Rejected ${deadTavilyCount} dead/expired Tavily URL(s).`);
    console.log(`Phase 2 Complete: ${phase2Jobs.length} verified roles from web discovery.`);
  }

  // =========================================================================
  // MERGE, DEDUPLICATE & DELTA FILTER
  // =========================================================================
  console.log(`\n================== MERGING & DELTA FILTERING ==================`);
  const combinedCurrentJobs = [...phase1Jobs, ...phase2Jobs].filter(job => {
    if (shouldIgnoreJob({
      companyName: job.companyName,
      directJobUrl: job.directJobLink,
      sourceUrl: job.atsJobUrl || job.underlyingUrl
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
    const hasUrl = Boolean(urlKey);
    if ((!hasUrl || !currentRunFingerprints.has(urlKey)) && !currentRunFingerprints.has(titleKey)) {
      if (hasUrl) currentRunFingerprints.add(urlKey);
      currentRunFingerprints.add(titleKey);
      dedupedCurrentJobs.push(job);
    }
  }
  console.log(`Unique confirmed openings in this run: ${dedupedCurrentJobs.length}`);

  let seenJobs = [];
  if (fs.existsSync(SEEN_JOBS_FILE)) {
    try {
      seenJobs = JSON.parse(fs.readFileSync(SEEN_JOBS_FILE, 'utf8'));
      if (!Array.isArray(seenJobs)) seenJobs = [];
    } catch {
      seenJobs = [];
    }
  }

  seenJobs = pruneExpiredSeenJobs(seenJobs, dateKey, 60).activeSeenJobs;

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
    const isAlreadySeen = (urlKey && seenFingerprints.has(urlKey)) || seenFingerprints.has(titleKey);

    if (isAlreadySeen) {
      console.log(`  [Delta Filter] ⚪ Previously seen: ${job.companyName} - ${job.jobTitle}`);
    } else {
      console.log(`  [Delta Filter] 🆕 BRAND NEW ROLE: ${job.companyName} - ${job.jobTitle} (${job.location})`);
      brandNewJobs.push(job);

      if (urlKey) seenFingerprints.add(urlKey);
      seenFingerprints.add(titleKey);
      seenJobs.push({
        urlKey,
        titleKey,
        fingerprint: urlKey || titleKey,
        companyName: job.companyName,
        jobTitle: job.jobTitle,
        location: job.location,
        directJobLink: job.directJobLink,
        atsJobUrl: job.atsJobUrl || '',
        firstSeen: nowIso
      });
    }
  }

  // Sort brand-new openings descending by internal stack matchScore
  brandNewJobs.sort((a, b) => (b.matchScore || 0) - (a.matchScore || 0));

  console.log(`\nBrand-new roles discovered this run: ${brandNewJobs.length}`);

  // =========================================================================
  // WRITE DATE-STAMPED OUTPUTS & PERSISTENT ARCHIVE (KERALA SCHEMA)
  // =========================================================================

  // 1. results/BANGALORE_ROLES_<YYYY-MM-DD>.md
  const mdContent = generateBangaloreMarkdownReport(
    brandNewJobs,
    totalCompaniesChecked,
    uniqueWebCandidatesCount,
    runErrors
  );
  fs.writeFileSync(latestMdFile, mdContent, 'utf8');
  console.log(`Saved daily Markdown report to: ${latestMdFile}`);

  // 2. results/bangalore_roles_<YYYY-MM-DD>.csv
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

  // 3. Root bangalore_jobs_archive.csv
  if (!fs.existsSync(ARCHIVE_CSV_FILE)) {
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
    console.log(`Appended ${brandNewJobs.length} new records to archive: ${ARCHIVE_CSV_FILE}`);
  } else {
    console.log(`No new roles to append to archive: ${ARCHIVE_CSV_FILE}`);
  }

  // 4. Update bangalore_seen_jobs.json
  fs.writeFileSync(SEEN_JOBS_FILE, JSON.stringify(seenJobs, null, 2), 'utf8');
  console.log(`Updated seen jobs repository: ${SEEN_JOBS_FILE} (${seenJobs.length} tracked jobs)`);

  // 5. Send instant Telegram alert
  const reportUrl = `https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/BANGALORE_ROLES_${dateKey}.md`;
  await sendTelegramAlert({
    stateName: 'Bangalore',
    dateStr: dateKey,
    newJobs: brandNewJobs,
    errors: runErrors,
    reportUrl
  });

  // 6. Generate & send tailored PDF resumes for top 5 high-match openings (matchScore >= 75)
  await processHighMatchResumes(brandNewJobs, '/tmp/resumes');

  // 7. Auto-delete daily result files strictly older than 7 days
  cleanupOldResults(RESULTS_DIR, dateKey);

  const elapsedSec = Math.round((Date.now() - startTime) / 1000);
  console.log(`\n🏁 Bangalore QA Scan completed in ${elapsedSec}s (${(elapsedSec / 60).toFixed(1)} mins).`);

  return brandNewJobs;
}

if (require.main === module) {
  runBangaloreScan()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal error in runBangaloreScan:', err);
      process.exit(1);
    });
}

module.exports = {
  runBangaloreScan,
  fetchAtsBoardJobs,
  fetchWorkdayBoardJobs,
  isJobFresh,
  checkLiveTavilyUrl,
  isExpiredJobContent,
  isRedirectedToGenericRoot,
  isQaTitleCandidate,
  isBlockedJobTitle,
  isBangaloreOrIndiaRemote,
  isExperienceMatch,
  resolveOfficialApplyLink,
  isThirdPartyAtsUrl,
  computeFingerprints,
  normalizeJobUrl,
  stripHtml,
  extractRelevantJdText,
  generateBangaloreMarkdownReport,
  getIstDateKey
};
