// Local pre-filter regex for QA/Testing job titles
const QA_TITLE_REGEX = /\b(qa|qae|quality|test|tester|testing|sdet|automation)\b/i;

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
 * Local title pre-filter for QA/Testing roles (passes QA keywords and excludes blocked titles).
 */
function isQaTitleCandidate(jobTitle) {
  if (!jobTitle) return false;
  if (isBlockedJobTitle(jobTitle)) return false;
  return QA_TITLE_REGEX.test(jobTitle);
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
  const title = (job && job.jobTitle) || '';
  if (isBlockedJobTitle(title)) {
    return false;
  }

  const min = (typeof job.minYears === 'number' && !isNaN(job.minYears)) ? job.minYears : null;
  const max = (typeof job.maxYears === 'number' && !isNaN(job.maxYears)) ? job.maxYears : null;

  if (min !== null && min >= 5) return false;
  if (max !== null && max <= 2) return false;

  if (min !== null && min <= 4) {
    return max === null || max >= 4;
  }

  if (min === null) {
    return max === null || max >= 4;
  }

  return false;
}

const MIN_MATCH_SCORE = 45;
const DAY_MS = 24 * 60 * 60 * 1000;

const OTHER_INDIAN_CITIES_FOR_BANGALORE_REGEX =
  /\b(mumbai|delhi|ncr|gurgaon|gurugram|noida|hyderabad|chennai|pune|kolkata|ahmedabad|jaipur|kochi|cochin|trivandrum|thiruvananthapuram|kozhikode|calicut|coimbatore|indore|chandigarh|bhubaneswar|nagpur|surat|vadodara)\b/i;

const OTHER_INDIAN_CITIES_FOR_KERALA_REGEX =
  /\b(bengaluru|bangalore|karnataka|mumbai|delhi|ncr|gurgaon|gurugram|noida|hyderabad|chennai|pune|kolkata|ahmedabad|jaipur|coimbatore|indore|chandigarh|bhubaneswar|nagpur|surat|vadodara)\b/i;

const OTHER_INDIAN_CITIES_FOR_CHENNAI_REGEX =
  /\b(bengaluru|bangalore|karnataka|mumbai|delhi|ncr|gurgaon|gurugram|noida|hyderabad|pune|kolkata|ahmedabad|jaipur|kochi|cochin|trivandrum|thiruvananthapuram|kozhikode|calicut|indore|chandigarh|bhubaneswar|nagpur|surat|vadodara)\b/i;

const BANGALORE_REGION_REGEX = /\b(bengaluru|bangalore|karnataka)\b/i;
const KERALA_REGION_REGEX =
  /\b(kochi|cochin|ernakulam|kakkanad|infopark|thiruvananthapuram|trivandrum|technopark|kazhakuttam|kozhikode|calicut|cyberpark|thrissur|koratty|kerala)\b/i;
const CHENNAI_REGION_REGEX =
  /\b(chennai|tamil\s+nadu|omr|siruseri|guindy|taramani|perungudi|sholinganallur)\b/i;

const FOREIGN_REGION_REGEX =
  /\b(usa|united states|u\.s\.|uk|united kingdom|london|canada|toronto|vancouver|germany|berlin|munich|france|paris|europe|eu|australia|sydney|melbourne|singapore|dubai|uae|ireland|dublin|netherlands|amsterdam|poland|brazil|mexico|latam|emea|apac|north america|americas|california|san francisco|new york|texas|austin|seattle)\b/i;

const EXCLUDED_EMAIL_LOCAL_PREFIXES = new Set([
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'webmaster',
  'privacy',
  'security',
  'abuse'
]);

const EXCLUDED_PORTAL_EMAILS = new Set([
  'info@ulcyberpark.com',
  'info@infopark.in',
  'careers@infopark.in',
  'support@infopark.in',
  'info@technopark.org',
  'info@technopark.in',
  'support@technopark.org',
  'info@cyberparks.in',
  'contact@cyberparks.in'
]);

const EXCLUDED_EMAIL_DOMAINS = new Set([
  'ulcyberpark.com',
  'infopark.in',
  'technopark.org',
  'technopark.in',
  'cyberparks.in',
  'example.com',
  'sentry.io',
  'wixpress.com',
  'schema.org',
  'w3.org'
]);

/**
 * Checks whether a scored job meets the minimum skill-match threshold (default >= 45).
 */
function meetsMatchScoreThreshold(jobOrScore, minScore = MIN_MATCH_SCORE) {
  const rawScore =
    typeof jobOrScore === 'object' && jobOrScore !== null ? jobOrScore.matchScore : jobOrScore;
  const num = Number(rawScore);
  return Number.isFinite(num) && num >= minScore;
}

/**
 * Extracts an HR/application email from JD text or mailto links, filtering out
 * generic IT park contact addresses and automated system emails.
 */
function extractHrEmail(text = '', mailtoLinks = []) {
  const candidates = [];

  for (const href of mailtoLinks || []) {
    const cleaned = String(href || '')
      .replace(/^mailto:/i, '')
      .split('?')[0]
      .trim()
      .toLowerCase();
    if (cleaned) candidates.push(cleaned);
  }

  const emailMatches = String(text || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  for (const m of emailMatches) {
    candidates.push(m.toLowerCase().trim());
  }

  const valid = [];
  const seen = new Set();

  for (const email of candidates) {
    if (!email || seen.has(email)) continue;
    seen.add(email);

    if (EXCLUDED_PORTAL_EMAILS.has(email)) continue;
    if (/\.(png|jpe?g|gif|svg|webp|css|js)$/i.test(email)) continue;

    const atIdx = email.indexOf('@');
    if (atIdx <= 0) continue;
    const local = email.slice(0, atIdx);
    const domain = email.slice(atIdx + 1);

    if (EXCLUDED_EMAIL_LOCAL_PREFIXES.has(local)) continue;
    if (EXCLUDED_EMAIL_DOMAINS.has(domain)) continue;

    valid.push(email);
  }

  if (valid.length === 0) return '';

  const preferred = valid.find(e =>
    /(^|[._-])(hr|careers?|jobs?|recruit|talent|hiring|resumes?|cv|apply)([._@-]|$)/i.test(e)
  );
  return preferred || valid[0];
}

/**
 * Shared regional + India Remote matcher parameterized by region and excluded-city regexes.
 */
function matchesIndianRegionOrRemote(locationStr, extraContext = {}, regionRegex, otherCitiesRegex) {
  const loc = String(locationStr || '').trim();
  const country = String(extraContext.country || '').trim();
  const workplaceType = String(extraContext.workplaceType || '').trim();
  const isRemoteFlag =
    Boolean(extraContext.isRemote) || /\bremote\b/i.test(loc) || /\bremote\b/i.test(workplaceType);

  if (regionRegex.test(loc)) {
    return true;
  }

  if (otherCitiesRegex.test(loc)) {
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
 * Location filter for Bangalore scanner: accepts ONLY Bengaluru/Bangalore/Karnataka or India Remote.
 */
function isBangaloreOrIndiaRemote(locationStr, extraContext = {}) {
  return matchesIndianRegionOrRemote(
    locationStr,
    extraContext,
    BANGALORE_REGION_REGEX,
    OTHER_INDIAN_CITIES_FOR_BANGALORE_REGEX
  );
}

/**
 * Location filter for Kerala enterprise ATS: accepts Kochi/Trivandrum/Kozhikode/Kerala or India Remote.
 */
function isKeralaOrIndiaRemote(locationStr, extraContext = {}) {
  return matchesIndianRegionOrRemote(
    locationStr,
    extraContext,
    KERALA_REGION_REGEX,
    OTHER_INDIAN_CITIES_FOR_KERALA_REGEX
  );
}

/**
 * Location filter for Chennai scanner: accepts Chennai/Tamil Nadu/OMR hubs or India Remote.
 */
function isChennaiOrIndiaRemote(locationStr, extraContext = {}) {
  return matchesIndianRegionOrRemote(
    locationStr,
    extraContext,
    CHENNAI_REGION_REGEX,
    OTHER_INDIAN_CITIES_FOR_CHENNAI_REGEX
  );
}

const MONTH_MAP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
};

/**
 * Returns today's IST date string (YYYY-MM-DD) and UTC midnight ms for today's IST calendar date.
 */
function getTodayIstInfo(nowMs = Date.now()) {
  const istMs = nowMs + 5.5 * 60 * 60 * 1000;
  const d = new Date(istMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { key, midnightUtcMs: Date.UTC(year, month, day) };
}

/**
 * Parses common Kerala portal date strings into UTC midnight ms for that calendar day:
 * - DD-MMM-YYYY (11-Dec-2026)
 * - DD,MMM YYYY / DD MMM YYYY (19,Dec 2026 or 11 Dec 2026)
 * - DD-MM-YYYY / DD/MM/YYYY (31-12-2026)
 * - Month DD, YYYY (December 11, 2026)
 * - YYYY-MM-DD or RFC2822 pubDate
 */
function parsePortalDateToUtcMs(rawDateStr) {
  if (!rawDateStr) return null;
  const str = String(rawDateStr)
    .replace(/^(created date|end date|posted date|posted on|closes|closing date)\s*:?\s*/i, '')
    .trim();
  if (!str) return null;

  // DD-MM-YYYY or DD/MM/YYYY
  let m = str.match(/\b(\d{1,2})[-/](\d{1,2})[-/](\d{4})\b/);
  if (m) {
    const day = parseInt(m[1], 10);
    const month = parseInt(m[2], 10) - 1;
    const year = parseInt(m[3], 10);
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      return Date.UTC(year, month, day);
    }
  }

  // DD-MMM-YYYY or DD,MMM YYYY or DD MMM YYYY
  m = str.match(/\b(\d{1,2})[\s,-]+([A-Za-z]+)[\s,-]+(\d{4})\b/);
  if (m) {
    const day = parseInt(m[1], 10);
    const month = MONTH_MAP[m[2].toLowerCase()];
    const year = parseInt(m[3], 10);
    if (month !== undefined && day >= 1 && day <= 31) {
      return Date.UTC(year, month, day);
    }
  }

  // Month DD, YYYY
  m = str.match(/\b([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})\b/);
  if (m) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    const day = parseInt(m[2], 10);
    const year = parseInt(m[3], 10);
    if (month !== undefined && day >= 1 && day <= 31) {
      return Date.UTC(year, month, day);
    }
  }

  // YYYY-MM-DD
  m = str.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) {
    return Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  }

  // Fallback Date.parse (e.g. RSS RFC2822)
  const parsed = Date.parse(str);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }

  return null;
}

/**
 * Date gate for Kerala IT park portal listings:
 * - If closingDateStr is present & valid: active only if closing date >= today IST.
 * - Else if postedDateStr is present & valid: active only if posted within maxAgeDays (14 days).
 */
function isPortalListingActive({ postedDateStr, closingDateStr }, nowMs = Date.now(), maxAgeDays = 14) {
  const { midnightUtcMs: todayMs } = getTodayIstInfo(nowMs);
  const closingMs = parsePortalDateToUtcMs(closingDateStr);
  if (closingMs !== null) {
    return closingMs >= todayMs;
  }

  const postedMs = parsePortalDateToUtcMs(postedDateStr);
  if (postedMs !== null) {
    const ageDays = (todayMs - postedMs) / DAY_MS;
    return ageDays <= maxAgeDays;
  }

  return true;
}

module.exports = {
  QA_TITLE_REGEX,
  BLOCKED_TITLE_KEYWORDS,
  MIN_MATCH_SCORE,
  isBlockedJobTitle,
  isQaTitleCandidate,
  isExperienceMatch,
  meetsMatchScoreThreshold,
  extractHrEmail,
  isBangaloreOrIndiaRemote,
  isKeralaOrIndiaRemote,
  isChennaiOrIndiaRemote,
  getTodayIstInfo,
  parsePortalDateToUtcMs,
  isPortalListingActive
};
