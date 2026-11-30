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

module.exports = {
  QA_TITLE_REGEX,
  BLOCKED_TITLE_KEYWORDS,
  isBlockedJobTitle,
  isQaTitleCandidate,
  isExperienceMatch
};
