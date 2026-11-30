const fs = require('fs');
const path = require('path');

const DEFAULT_APPLIED_PATH = path.join(__dirname, 'applied.json');

let cachedConfig = null;
let cachedPath = null;

/**
 * Escapes regex metacharacters in a literal string.
 */
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalizes a company name for matching (trimmed, lowercased, collapsed spaces).
 */
function normalizeCompanyName(name) {
  if (!name || typeof name !== 'string') return '';
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Normalizes a URL for ignore-list comparison:
 * lowercases, strips hash fragments, query parameters, and trailing slashes.
 */
function normalizeUrlForIgnore(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  try {
    let clean = trimmed;
    if (!/^https?:\/\//i.test(clean)) {
      clean = 'https://' + clean;
    }
    const u = new URL(clean);
    const pathname = u.pathname.replace(/\/+$/, '').toLowerCase();
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed
      .toLowerCase()
      .split('#')[0]
      .split('?')[0]
      .replace(/\/+$/, '');
  }
}

/**
 * Safely loads applied.json (or a custom path). Never throws on missing or malformed files.
 */
function loadAppliedConfig(filePath = DEFAULT_APPLIED_PATH) {
  const empty = {
    ignoreCompanies: [],
    ignoreUrls: [],
    companyMatchers: [],
    ignoredUrlSet: new Set()
  };

  try {
    if (!fs.existsSync(filePath)) {
      console.warn(`⚠️ [Applied Filter] ${path.basename(filePath)} not found. Continuing with empty ignore lists.`);
      return empty;
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);

    if (!parsed || typeof parsed !== 'object') {
      console.warn(`⚠️ [Applied Filter] ${path.basename(filePath)} has invalid format. Continuing with empty ignore lists.`);
      return empty;
    }

    const ignoreCompanies = Array.isArray(parsed.ignoreCompanies)
      ? parsed.ignoreCompanies.map(normalizeCompanyName).filter(Boolean)
      : [];

    const ignoreUrls = Array.isArray(parsed.ignoreUrls)
      ? parsed.ignoreUrls.map(normalizeUrlForIgnore).filter(Boolean)
      : [];

    const companyMatchers = ignoreCompanies.map(entry => {
      // Replace spaces with \s+ so whitespace variants match, and enforce alphanumeric boundaries
      const pattern = escapeRegex(entry).replace(/\s+/g, '\\s+');
      return {
        exact: entry,
        regex: new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, 'i')
      };
    });

    return {
      ignoreCompanies,
      ignoreUrls,
      companyMatchers,
      ignoredUrlSet: new Set(ignoreUrls)
    };
  } catch (err) {
    console.warn(`⚠️ [Applied Filter] Could not parse ${path.basename(filePath)} (${err.message}). Continuing with empty ignore lists.`);
    return empty;
  }
}

/**
 * Returns the cached applied.json configuration, loading it if needed.
 */
function getAppliedConfig(filePath) {
  if (filePath && cachedPath !== filePath) {
    cachedConfig = loadAppliedConfig(filePath);
    cachedPath = filePath;
  } else if (!cachedConfig) {
    const targetPath = filePath || DEFAULT_APPLIED_PATH;
    cachedConfig = loadAppliedConfig(targetPath);
    cachedPath = targetPath;
  }
  return cachedConfig;
}

/**
 * Forces a reload of applied.json (useful in tests or long-running processes).
 */
function reloadAppliedConfig(filePath = DEFAULT_APPLIED_PATH) {
  cachedConfig = loadAppliedConfig(filePath);
  cachedPath = filePath;
  return cachedConfig;
}

/**
 * Checks whether a company name matches applied.json ignoreCompanies
 * (case-insensitive exact or whole-word/alphanumeric-boundary match).
 */
function isCompanyIgnored(companyName) {
  const norm = normalizeCompanyName(companyName);
  if (!norm) return false;

  const { companyMatchers } = getAppliedConfig();
  for (const matcher of companyMatchers) {
    if (norm === matcher.exact || matcher.regex.test(norm)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a URL matches applied.json ignoreUrls after normalizing
 * (lowercasing, stripping trailing slashes and query parameters).
 */
function isUrlIgnored(url) {
  const norm = normalizeUrlForIgnore(url);
  if (!norm) return false;

  const { ignoredUrlSet } = getAppliedConfig();
  return ignoredUrlSet.has(norm);
}

/**
 * Returns true if either the company name or any provided URL matches applied.json.
 */
function shouldIgnoreJob({ companyName, directJobUrl, sourceUrl, directJobLink } = {}) {
  if (companyName && isCompanyIgnored(companyName)) {
    return true;
  }
  if (directJobUrl && isUrlIgnored(directJobUrl)) {
    return true;
  }
  if (directJobLink && isUrlIgnored(directJobLink)) {
    return true;
  }
  if (sourceUrl && isUrlIgnored(sourceUrl)) {
    return true;
  }
  return false;
}

module.exports = {
  loadAppliedConfig,
  reloadAppliedConfig,
  isCompanyIgnored,
  isUrlIgnored,
  shouldIgnoreJob,
  normalizeCompanyName,
  normalizeUrlForIgnore
};
