const { isBlockedJobTitle, isQaTitleCandidate, extractHrEmail } = require('./filterHelpers');

const MAX_ATS_AGE_DAYS = 14;
const ATS_FETCH_TIMEOUT_MS = 20000;
const MAX_TEXT_CHARS = 2500;
const DAY_MS = 24 * 60 * 60 * 1000;

const THIRD_PARTY_ATS_DOMAINS = [
  'greenhouse.io',
  'boards.greenhouse.io',
  'job-boards.greenhouse.io',
  'lever.co',
  'jobs.lever.co',
  'ashbyhq.com',
  'jobs.ashbyhq.com',
  'smartrecruiters.com',
  'jobs.smartrecruiters.com',
  'myworkdayjobs.com',
  'workable.com',
  'apply.workable.com',
  'zohorecruit.in',
  'zohorecruit.com',
  'keka.com',
  'darwinbox.in',
  'freshteam.com',
  'breezy.hr',
  'rippling.com',
  'icims.com',
  'taleo.net',
  'successfactors.com',
  'builtin.com',
  'naukri.com',
  'indeed.com',
  'linkedin.com',
  'glassdoor.com',
  'foundit.in',
  'shine.com',
  'timesjobs.com',
  'ambitionbox.com',
  'jooble.org',
  'simplyhired.com',
  'simplyhired.co.in'
];

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Extracts normalized root domain from a URL for comparison.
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
 * Returns true if the URL belongs to a known third-party ATS or aggregator host.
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
 * Resolves the primary Apply Link obeying the Official Company Link Priority Rule:
 * 1) Extracted official company URL (non-third-party ATS)
 * 2) Direct ATS job URL if on company's own domain (e.g., CNAME / hosted portal)
 * 3) Configured company careersUrl
 * 4) Third-party ATS job URL fallback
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
 * Extracts up to maxChars prioritizing lines containing requirements, skills, and experience.
 */
function extractRelevantJdText(fullText, maxChars = MAX_TEXT_CHARS) {
  if (!fullText || fullText.length <= maxChars) {
    return fullText || '';
  }

  const lines = fullText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const priorityRegex =
    /\b(experience|years?|yrs?|requirements?|qualifications?|skills?|responsibilities|eligibility|qa|test|tester|testing|sdet|automation|selenium|playwright|java|postman|api|sql|jmeter|mobile|android|ios|jira|azure|email|apply|contact)\b/i;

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
 * Checks whether an ATS posting/update date is within the strict freshness window (default 14 days).
 * Handles ISO timestamps, epoch milliseconds (Lever), Workable YYYY-MM-DD, and Workday relative strings.
 */
function isJobFresh(dateInput, nowMs = Date.now(), maxDays = MAX_ATS_AGE_DAYS) {
  if (dateInput === null || dateInput === undefined || dateInput === '') {
    return true;
  }

  if (typeof dateInput === 'number' && Number.isFinite(dateInput)) {
    const ageDays = (nowMs - dateInput) / DAY_MS;
    return ageDays <= maxDays;
  }

  const str = String(dateInput).trim();
  if (!str) return true;

  if (/posted\s+today/i.test(str) || /\btoday\b/i.test(str)) {
    return true;
  }
  if (/posted\s+yesterday/i.test(str) || /\byesterday\b/i.test(str)) {
    return 1 <= maxDays;
  }
  if (/30\+\s*days\s*ago/i.test(str)) {
    return false;
  }
  const daysAgoMatch = str.match(/(\d+)\+?\s*days?\s*ago/i);
  if (daysAgoMatch) {
    const daysAgo = parseInt(daysAgoMatch[1], 10);
    return daysAgo <= maxDays;
  }

  const parsedMs = Date.parse(str);
  if (!Number.isNaN(parsedMs)) {
    const ageDays = (nowMs - parsedMs) / DAY_MS;
    return ageDays <= maxDays;
  }

  return true;
}

/**
 * Fetch JSON with timeout and graceful error handling.
 */
async function fetchJsonWithTimeout(url, timeoutMs = ATS_FETCH_TIMEOUT_MS, extraHeaders = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...extraHeaders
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
 * POST JSON with timeout (used by Workday CXS endpoint).
 */
async function postJsonWithTimeout(url, body, timeoutMs = ATS_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT
      },
      body: JSON.stringify(body)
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
 * Fetch HTML page text with timeout (used for Workable job detail pages).
 */
async function fetchHtmlTextWithTimeout(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent': USER_AGENT
      }
    });
    if (!res.ok) {
      return { ok: false, status: res.status, text: '' };
    }
    const html = await res.text();
    return { ok: true, status: res.status, text: stripHtml(html) };
  } catch (err) {
    return { ok: false, status: 0, error: err.message || String(err), text: '' };
  } finally {
    clearTimeout(timer);
  }
}

function buildCandidate({
  company,
  title,
  location,
  atsJobUrl,
  jdRawText,
  postedDate,
  source,
  extraCareersUrl
}) {
  const cleanText = stripHtml(jdRawText || '');
  const hrEmail = typeof extractHrEmail === 'function' ? extractHrEmail(cleanText) : '';
  return {
    companyName: company.name,
    companyCareersUrl: extraCareersUrl || company.careersUrl || '',
    ats: company.ats,
    atsJobUrl: atsJobUrl || '',
    directJobUrl: resolveOfficialApplyLink({
      companyCareersUrl: extraCareersUrl || company.careersUrl || '',
      atsJobUrl: atsJobUrl || ''
    }),
    jobTitle: (title || '').trim(),
    locationText: (location || '').trim(),
    postedDate: postedDate || '',
    hrEmail,
    jdSnippet: extractRelevantJdText(cleanText),
    source: source || `ATS (${company.ats})`
  };
}

function shouldSkipPreFilter(options, companyName, jobTitle, atsJobUrl) {
  if (options && typeof options.shouldSkipCandidate === 'function') {
    return options.shouldSkipCandidate({ companyName, jobTitle, atsJobUrl });
  }
  return false;
}

async function fetchGreenhouseJobs(company, regionFilter, options = {}) {
  const stats = { staleFiltered: 0, preSkipped: 0 };
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(company.boardToken)}/jobs?content=true`;
  const res = await fetchJsonWithTimeout(url);
  if (!res.ok) {
    return { ok: false, warning: `Greenhouse HTTP ${res.status || res.error}`, candidates: [], stats };
  }

  const jobs = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
  const candidates = [];

  for (const j of jobs) {
    const title = (j.title || '').trim();
    if (!title || !isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;

    const loc = j.location?.name || '';
    if (typeof regionFilter === 'function' && !regionFilter(loc)) continue;

    if (!isJobFresh(j.updated_at)) {
      stats.staleFiltered++;
      continue;
    }

    const atsJobUrl = j.absolute_url || `https://boards.greenhouse.io/${company.boardToken}/jobs/${j.id}`;
    if (shouldSkipPreFilter(options, company.name, title, atsJobUrl)) {
      stats.preSkipped++;
      continue;
    }

    candidates.push(
      buildCandidate({
        company,
        title,
        location: loc,
        atsJobUrl,
        jdRawText: j.content || '',
        postedDate: j.updated_at || '',
        source: 'ATS (Greenhouse)'
      })
    );
  }

  return { ok: true, candidates, stats };
}

async function fetchLeverJobs(company, regionFilter, options = {}) {
  const stats = { staleFiltered: 0, preSkipped: 0 };
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(company.boardToken)}?mode=json`;
  const res = await fetchJsonWithTimeout(url);
  if (!res.ok) {
    return { ok: false, warning: `Lever HTTP ${res.status || res.error}`, candidates: [], stats };
  }

  const jobs = Array.isArray(res.data) ? res.data : [];
  const candidates = [];

  for (const j of jobs) {
    const title = (j.text || '').trim();
    if (!title || !isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;

    const loc = [j.categories?.location, ...(j.categories?.allLocations || [])].filter(Boolean).join(', ');
    if (typeof regionFilter === 'function' && !regionFilter(loc, { workplaceType: j.workplaceType || '', country: j.country || '' })) {
      continue;
    }

    if (!isJobFresh(j.createdAt)) {
      stats.staleFiltered++;
      continue;
    }

    const atsJobUrl = j.hostedUrl || j.applyUrl || '';
    if (shouldSkipPreFilter(options, company.name, title, atsJobUrl)) {
      stats.preSkipped++;
      continue;
    }

    const combinedBody = [
      j.descriptionPlain || j.description || '',
      ...(Array.isArray(j.lists) ? j.lists.map(l => `${l.text || ''}\n${l.content || ''}`) : []),
      j.additionalPlain || j.additional || ''
    ].join('\n');

    candidates.push(
      buildCandidate({
        company,
        title,
        location: j.categories?.location || loc,
        atsJobUrl,
        jdRawText: combinedBody,
        postedDate: j.createdAt ? new Date(j.createdAt).toISOString().split('T')[0] : '',
        source: 'ATS (Lever)'
      })
    );
  }

  return { ok: true, candidates, stats };
}

async function fetchAshbyJobs(company, regionFilter, options = {}) {
  const stats = { staleFiltered: 0, preSkipped: 0 };
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company.boardToken)}`;
  const res = await fetchJsonWithTimeout(url);
  if (!res.ok) {
    return { ok: false, warning: `Ashby HTTP ${res.status || res.error}`, candidates: [], stats };
  }

  const jobs = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
  const candidates = [];

  for (const j of jobs) {
    if (j.isListed === false) continue;
    const title = (j.title || '').trim();
    if (!title || !isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;

    const secondaryLocs = Array.isArray(j.secondaryLocations)
      ? j.secondaryLocations.map(s => s.location || s.locationName || '').filter(Boolean)
      : [];
    const loc = [j.location, ...secondaryLocs].filter(Boolean).join(', ');

    if (typeof regionFilter === 'function' && !regionFilter(loc, { isRemote: Boolean(j.isRemote), workplaceType: j.workplaceType || '' })) {
      continue;
    }

    if (!isJobFresh(j.publishedAt)) {
      stats.staleFiltered++;
      continue;
    }

    const atsJobUrl = j.jobUrl || j.applyUrl || '';
    if (shouldSkipPreFilter(options, company.name, title, atsJobUrl)) {
      stats.preSkipped++;
      continue;
    }

    candidates.push(
      buildCandidate({
        company,
        title,
        location: j.location || loc,
        atsJobUrl,
        jdRawText: j.descriptionPlain || j.descriptionHtml || '',
        postedDate: j.publishedAt || '',
        source: 'ATS (Ashby)'
      })
    );
  }

  return { ok: true, candidates, stats };
}

async function fetchSmartRecruitersJobs(company, regionFilter, options = {}) {
  const stats = { staleFiltered: 0, preSkipped: 0 };
  const listUrl = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company.boardToken)}/postings?limit=100`;
  const res = await fetchJsonWithTimeout(listUrl);
  if (!res.ok) {
    return { ok: false, warning: `SmartRecruiters HTTP ${res.status || res.error}`, candidates: [], stats };
  }

  const postings = Array.isArray(res.data?.content) ? res.data.content : [];
  const candidates = [];

  for (const p of postings) {
    const title = (p.name || '').trim();
    if (!title || !isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;

    const locObj = p.location || {};
    const locParts = [locObj.city, locObj.region, locObj.country].filter(Boolean);
    if (locObj.remote) locParts.push('Remote');
    const locStr = locParts.join(', ');

    if (typeof regionFilter === 'function' && !regionFilter(locStr, { country: locObj.country || '', isRemote: Boolean(locObj.remote) })) {
      continue;
    }

    if (!isJobFresh(p.releasedDate)) {
      stats.staleFiltered++;
      continue;
    }

    const atsJobUrl = `https://jobs.smartrecruiters.com/${company.boardToken}/${p.id}`;
    if (shouldSkipPreFilter(options, company.name, title, atsJobUrl)) {
      stats.preSkipped++;
      continue;
    }

    const detailUrl = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company.boardToken)}/postings/${encodeURIComponent(p.id)}`;
    const detailRes = await fetchJsonWithTimeout(detailUrl, 12000);
    let jdRawText = '';
    let resolvedJobUrl = atsJobUrl;

    if (detailRes.ok && detailRes.data) {
      const sections = detailRes.data.jobAd?.sections || {};
      const desc = sections.jobDescription?.text || '';
      const qual = sections.qualifications?.text || '';
      const addl = sections.additionalInformation?.text || '';
      jdRawText = [desc, qual, addl].filter(Boolean).join('\n\n');
      if (detailRes.data.postingUrl) {
        resolvedJobUrl = detailRes.data.postingUrl;
      }
    }

    candidates.push(
      buildCandidate({
        company,
        title,
        location: locStr,
        atsJobUrl: resolvedJobUrl,
        jdRawText,
        postedDate: p.releasedDate || '',
        source: 'ATS (SmartRecruiters)'
      })
    );
  }

  return { ok: true, candidates, stats };
}

async function fetchWorkdayJobs(company, regionFilter, options = {}) {
  const stats = { staleFiltered: 0, preSkipped: 0 };
  const host = company.workdayHost;
  const tenant = company.tenant;
  const board = company.board;

  if (!host || !tenant || !board) {
    return { ok: false, warning: 'Workday entry missing workdayHost, tenant, or board', candidates: [], stats };
  }

  const endpoint = `https://${host}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(board)}/jobs`;
  const searchTerms = ['QA', 'SDET', 'Test Engineer'];
  const seenPaths = new Map();
  let lastError = null;
  let anySuccess = false;

  for (const term of searchTerms) {
    const res = await postJsonWithTimeout(endpoint, {
      appliedFacets: {},
      limit: 20,
      offset: 0,
      searchText: term
    });
    if (!res.ok) {
      lastError = `Workday HTTP ${res.status || res.error}`;
      continue;
    }
    anySuccess = true;
    const postings = Array.isArray(res.data?.jobPostings) ? res.data.jobPostings : [];
    for (const p of postings) {
      if (p.externalPath && !seenPaths.has(p.externalPath)) {
        seenPaths.set(p.externalPath, p);
      }
    }
    await new Promise(r => setTimeout(r, 400));
  }

  if (!anySuccess) {
    return { ok: false, warning: lastError || 'Workday request failed', candidates: [], stats };
  }

  const candidates = [];

  for (const [externalPath, posting] of seenPaths.entries()) {
    const title = (posting.title || '').trim();
    if (!title || !isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;

    const listLoc = posting.locationsText || '';
    if (listLoc && !/locations/i.test(listLoc) && typeof regionFilter === 'function' && !regionFilter(listLoc)) {
      continue;
    }

    if (posting.postedOn && !isJobFresh(posting.postedOn)) {
      stats.staleFiltered++;
      continue;
    }

    const atsJobUrl = `https://${host}/en-US/${board}${externalPath}`;
    if (shouldSkipPreFilter(options, company.name, title, atsJobUrl)) {
      stats.preSkipped++;
      continue;
    }

    const detailEndpoint = `https://${host}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(board)}${externalPath}`;
    const detailRes = await fetchJsonWithTimeout(detailEndpoint, 15000);
    if (!detailRes.ok || !detailRes.data?.jobPostingInfo) {
      continue;
    }

    const info = detailRes.data.jobPostingInfo;
    const postedOn = info.postedOn || info.startDate || posting.postedOn || '';
    if (!isJobFresh(postedOn)) {
      stats.staleFiltered++;
      continue;
    }

    const allLocs = [
      info.location,
      ...(Array.isArray(info.additionalLocations) ? info.additionalLocations : []),
      listLoc
    ]
      .filter(Boolean)
      .join(', ');

    if (typeof regionFilter === 'function' && !regionFilter(allLocs, { country: info.country?.descriptor || '' })) {
      continue;
    }

    candidates.push(
      buildCandidate({
        company,
        title: (info.title || title).trim(),
        location: info.location || listLoc,
        atsJobUrl: info.externalUrl || atsJobUrl,
        jdRawText: info.jobDescription || '',
        postedDate: postedOn,
        source: 'ATS (Workday)'
      })
    );

    await new Promise(r => setTimeout(r, 300));
  }

  return { ok: true, candidates, stats };
}

async function fetchWorkableJobs(company, regionFilter, options = {}) {
  const stats = { staleFiltered: 0, preSkipped: 0 };
  const token = company.boardToken;
  if (!token) {
    return { ok: false, warning: 'Workable entry missing boardToken', candidates: [], stats };
  }

  const url = `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(token)}`;
  const res = await fetchJsonWithTimeout(url);
  if (!res.ok) {
    return { ok: false, warning: `Workable HTTP ${res.status || res.error}`, candidates: [], stats };
  }

  const jobs = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
  const candidates = [];

  for (const j of jobs) {
    const title = (j.title || '').trim();
    if (!title || !isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;

    const locParts = [j.city, j.state, j.country].filter(Boolean);
    if (j.telecommuting) locParts.push('Remote');
    const locStr = locParts.join(', ');

    if (typeof regionFilter === 'function' && !regionFilter(locStr, { country: j.country || '', isRemote: Boolean(j.telecommuting) })) {
      continue;
    }

    if (!isJobFresh(j.published_on)) {
      stats.staleFiltered++;
      continue;
    }

    const atsJobUrl = j.url || j.shortlink || `https://apply.workable.com/${token}/j/${j.shortcode}/`;
    if (shouldSkipPreFilter(options, company.name, title, atsJobUrl)) {
      stats.preSkipped++;
      continue;
    }

    let jdRawText = '';
    if (atsJobUrl) {
      const htmlRes = await fetchHtmlTextWithTimeout(atsJobUrl, 12000);
      if (htmlRes.ok && htmlRes.text) {
        jdRawText = htmlRes.text;
      }
      await new Promise(r => setTimeout(r, 250));
    }

    if (!jdRawText) {
      jdRawText = `Role: ${title}\nCompany: ${company.name}\nDepartment: ${j.department || ''}\nLocation: ${locStr}\nPublished: ${j.published_on || ''}`;
    }

    candidates.push(
      buildCandidate({
        company,
        title,
        location: locStr,
        atsJobUrl,
        jdRawText,
        postedDate: j.published_on || '',
        source: 'ATS (Workable)'
      })
    );
  }

  return { ok: true, candidates, stats };
}

/**
 * Fetches locally-filtered, 14-day fresh QA/SDET job candidates from a single company's ATS board.
 */
async function fetchCompanyAtsJobs(company, regionFilter, options = {}) {
  const ats = (company?.ats || '').toLowerCase();
  if (ats === 'greenhouse') return fetchGreenhouseJobs(company, regionFilter, options);
  if (ats === 'lever') return fetchLeverJobs(company, regionFilter, options);
  if (ats === 'ashby') return fetchAshbyJobs(company, regionFilter, options);
  if (ats === 'smartrecruiters') return fetchSmartRecruitersJobs(company, regionFilter, options);
  if (ats === 'workday') return fetchWorkdayJobs(company, regionFilter, options);
  if (ats === 'workable') return fetchWorkableJobs(company, regionFilter, options);

  return {
    ok: false,
    warning: `Unknown ATS "${company?.ats}"`,
    candidates: [],
    stats: { staleFiltered: 0, preSkipped: 0 }
  };
}

/**
 * Fetches candidates across an array of ATS companies using concurrency pooling
 * for REST ATS boards and sequential pacing for Workday/Workable to avoid 429s.
 */
async function fetchAllAtsCompanies(companies, regionFilter, options = {}) {
  const errors = [];
  const allCandidates = [];
  let totalStaleFiltered = 0;
  let totalPreSkipped = 0;
  let ignoredCompaniesCount = 0;

  const restCompanies = [];
  const pacedCompanies = [];

  for (const company of companies) {
    if (options.isCompanyIgnored && options.isCompanyIgnored(company.name)) {
      ignoredCompaniesCount++;
      continue;
    }
    const ats = (company.ats || '').toLowerCase();
    if (ats === 'workday' || ats === 'workable') {
      pacedCompanies.push(company);
    } else {
      restCompanies.push(company);
    }
  }

  const concurrency = options.concurrency || 10;
  let cursor = 0;

  async function worker() {
    while (cursor < restCompanies.length) {
      const idx = cursor++;
      const company = restCompanies[idx];
      const res = await fetchCompanyAtsJobs(company, regionFilter, options);
      totalStaleFiltered += res.stats?.staleFiltered || 0;
      totalPreSkipped += res.stats?.preSkipped || 0;
      if (!res.ok) {
        errors.push(`${company.name} (${company.ats}): ${res.warning}`);
      } else {
        allCandidates.push(...res.candidates);
      }
    }
  }

  if (restCompanies.length > 0) {
    const workerCount = Math.min(concurrency, restCompanies.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  for (let i = 0; i < pacedCompanies.length; i++) {
    const company = pacedCompanies[i];
    const res = await fetchCompanyAtsJobs(company, regionFilter, options);
    totalStaleFiltered += res.stats?.staleFiltered || 0;
    totalPreSkipped += res.stats?.preSkipped || 0;
    if (!res.ok) {
      errors.push(`${company.name} (${company.ats}): ${res.warning}`);
    } else {
      allCandidates.push(...res.candidates);
    }
    if (i < pacedCompanies.length - 1) {
      await new Promise(r => setTimeout(r, 900));
    }
  }

  return {
    candidates: allCandidates,
    errors,
    stats: {
      staleFiltered: totalStaleFiltered,
      preSkipped: totalPreSkipped,
      ignoredCompaniesCount
    }
  };
}

/**
 * Lightweight board liveness ping for auditCompanies.js across all 6 ATS platforms.
 */
async function pingAtsCompany(company) {
  const ats = (company?.ats || '').toLowerCase();
  if (ats === 'greenhouse') {
    const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(company.boardToken)}/jobs`;
    const res = await fetchJsonWithTimeout(url, 15000);
    if (!res.ok) return { company, ok: false, status: res.status || res.error, jobsCount: 0 };
    const count = Array.isArray(res.data?.jobs) ? res.data.jobs.length : 0;
    return { company, ok: true, status: 200, jobsCount: count };
  }
  if (ats === 'lever') {
    const url = `https://api.lever.co/v0/postings/${encodeURIComponent(company.boardToken)}?mode=json`;
    const res = await fetchJsonWithTimeout(url, 15000);
    if (!res.ok) return { company, ok: false, status: res.status || res.error, jobsCount: 0 };
    const count = Array.isArray(res.data) ? res.data.length : 0;
    return { company, ok: true, status: 200, jobsCount: count };
  }
  if (ats === 'ashby') {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company.boardToken)}`;
    const res = await fetchJsonWithTimeout(url, 15000);
    if (!res.ok) return { company, ok: false, status: res.status || res.error, jobsCount: 0 };
    const count = Array.isArray(res.data?.jobs) ? res.data.jobs.length : 0;
    return { company, ok: true, status: 200, jobsCount: count };
  }
  if (ats === 'smartrecruiters') {
    const url = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company.boardToken)}/postings?limit=5`;
    const res = await fetchJsonWithTimeout(url, 15000);
    if (!res.ok) return { company, ok: false, status: res.status || res.error, jobsCount: 0 };
    const count = typeof res.data?.totalFound === 'number'
      ? res.data.totalFound
      : (Array.isArray(res.data?.content) ? res.data.content.length : 0);
    return { company, ok: true, status: 200, jobsCount: count };
  }
  if (ats === 'workday') {
    const url = `https://${company.workdayHost}/wday/cxs/${encodeURIComponent(company.tenant)}/${encodeURIComponent(company.board)}/jobs`;
    const res = await postJsonWithTimeout(url, { appliedFacets: {}, limit: 1, offset: 0, searchText: '' }, 15000);
    if (!res.ok) return { company, ok: false, status: res.status || res.error, jobsCount: 0 };
    const count = typeof res.data?.total === 'number'
      ? res.data.total
      : (Array.isArray(res.data?.jobPostings) ? res.data.jobPostings.length : 0);
    return { company, ok: true, status: 200, jobsCount: count };
  }
  if (ats === 'workable') {
    const url = `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(company.boardToken)}`;
    const res = await fetchJsonWithTimeout(url, 15000);
    if (!res.ok) return { company, ok: false, status: res.status || res.error, jobsCount: 0 };
    const count = Array.isArray(res.data?.jobs) ? res.data.jobs.length : 0;
    return { company, ok: true, status: 200, jobsCount: count };
  }

  return { company, ok: false, status: 'UNKNOWN_ATS', jobsCount: 0 };
}

module.exports = {
  MAX_ATS_AGE_DAYS,
  ATS_FETCH_TIMEOUT_MS,
  MAX_TEXT_CHARS,
  THIRD_PARTY_ATS_DOMAINS,
  USER_AGENT,
  getRootDomain,
  isThirdPartyAtsUrl,
  resolveOfficialApplyLink,
  stripHtml,
  extractRelevantJdText,
  isJobFresh,
  fetchJsonWithTimeout,
  postJsonWithTimeout,
  fetchHtmlTextWithTimeout,
  fetchCompanyAtsJobs,
  fetchAllAtsCompanies,
  pingAtsCompany
};
