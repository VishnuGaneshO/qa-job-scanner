const fs = require('fs');
const path = require('path');

const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_SEEN_EXPIRY_DAYS = 60;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Returns today's date in IST formatted as YYYY-MM-DD.
 */
function getIstDateKey(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Parses a YYYY-MM-DD string into UTC midnight milliseconds, or null if invalid.
 */
function parseIsoDateUtcMs(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const d = new Date(utcMs);

  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Scans the results directory for date-stamped .md and .csv files containing YYYY-MM-DD
 * and deletes any file strictly older than maxAgeDays compared to today's IST date.
 * Never deletes *_seen_jobs.json or *_jobs_archive.csv.
 *
 * @param {string} resultsDir - Path to the results/ directory
 * @param {string} [todayDateStr] - Optional IST date string (YYYY-MM-DD) for testing
 * @param {number} [maxAgeDays=7] - Retention window in days (files with age > maxAgeDays are deleted)
 * @returns {{ deletedFiles: string[], keptFiles: string[] }}
 */
function cleanupOldResults(resultsDir, todayDateStr = getIstDateKey(), maxAgeDays = DEFAULT_RETENTION_DAYS) {
  const deletedFiles = [];
  const keptFiles = [];

  if (!resultsDir || !fs.existsSync(resultsDir)) {
    return { deletedFiles, keptFiles };
  }

  const todayUtcMs = parseIsoDateUtcMs(todayDateStr);
  if (todayUtcMs === null) {
    console.warn(`⚠️ [Cleanup] Invalid reference IST date "${todayDateStr}". Skipping cleanup.`);
    return { deletedFiles, keptFiles };
  }

  const entries = fs.readdirSync(resultsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const fileName = entry.name;

    // Never delete seen-jobs or archive files even if placed in results/
    if (/(_seen_jobs\.json|_jobs_archive\.csv)$/i.test(fileName)) {
      keptFiles.push(fileName);
      continue;
    }

    // Only inspect .md and .csv files with YYYY-MM-DD in the filename
    if (!/\.(md|csv)$/i.test(fileName)) {
      keptFiles.push(fileName);
      continue;
    }

    const dateMatch = fileName.match(/(\d{4}-\d{2}-\d{2})/);
    if (!dateMatch) {
      keptFiles.push(fileName);
      continue;
    }

    const fileUtcMs = parseIsoDateUtcMs(dateMatch[1]);
    if (fileUtcMs === null) {
      keptFiles.push(fileName);
      continue;
    }

    const ageDays = Math.floor((todayUtcMs - fileUtcMs) / MS_PER_DAY);
    if (ageDays > maxAgeDays) {
      const fullPath = path.join(resultsDir, fileName);
      try {
        fs.unlinkSync(fullPath);
        deletedFiles.push(fileName);
        console.log(`🧹 [Cleanup] Deleted old result (${ageDays}d old): results/${fileName}`);
      } catch (err) {
        console.warn(`⚠️ [Cleanup] Could not delete results/${fileName}: ${err.message}`);
      }
    } else {
      keptFiles.push(fileName);
    }
  }

  if (deletedFiles.length === 0) {
    console.log(`🧹 [Cleanup] No result files strictly older than ${maxAgeDays} days found in results/.`);
  } else {
    console.log(`🧹 [Cleanup] Removed ${deletedFiles.length} expired result file(s) (> ${maxAgeDays} days).`);
  }

  return { deletedFiles, keptFiles };
}

/**
 * Extracts a YYYY-MM-DD IST date key from an ISO timestamp or YYYY-MM-DD string.
 * Returns null if the input cannot be parsed as a valid date.
 */
function extractIstDateKeyFromRecorded(rawDate) {
  if (!rawDate) return null;
  const str = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return parseIsoDateUtcMs(str) !== null ? str : null;
  }
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) {
    return null;
  }
  return getIstDateKey(parsed);
}

/**
 * Prunes seen_jobs entries strictly older than maxAgeDays compared to today's IST date.
 * Legacy entries missing firstSeen/seenAt (or with invalid dates) are stamped with today's IST date.
 *
 * @param {Array<Object>} seenJobs - Array of seen job entries
 * @param {string} [todayDateStr] - Reference IST date string (YYYY-MM-DD)
 * @param {number} [maxAgeDays=60] - Expiry window in days
 * @returns {{ activeSeenJobs: Array<Object>, prunedCount: number, stampedCount: number }}
 */
function pruneExpiredSeenJobs(seenJobs, todayDateStr = getIstDateKey(), maxAgeDays = DEFAULT_SEEN_EXPIRY_DAYS) {
  if (!Array.isArray(seenJobs)) {
    return { activeSeenJobs: [], prunedCount: 0, stampedCount: 0 };
  }

  const todayUtcMs = parseIsoDateUtcMs(todayDateStr);
  if (todayUtcMs === null) {
    console.warn(`⚠️ [Seen Jobs] Invalid reference IST date "${todayDateStr}". Skipping expiry pruning.`);
    return { activeSeenJobs: seenJobs, prunedCount: 0, stampedCount: 0 };
  }

  const activeSeenJobs = [];
  let prunedCount = 0;
  let stampedCount = 0;

  for (const item of seenJobs) {
    if (!item || typeof item !== 'object') continue;

    const rawRecorded = item.firstSeen || item.seenAt;
    const entryDateKey = extractIstDateKeyFromRecorded(rawRecorded);

    if (!entryDateKey) {
      stampedCount++;
      activeSeenJobs.push({
        ...item,
        firstSeen: todayDateStr
      });
      continue;
    }

    const entryUtcMs = parseIsoDateUtcMs(entryDateKey);
    const ageDays = Math.floor((todayUtcMs - entryUtcMs) / MS_PER_DAY);

    if (ageDays > maxAgeDays) {
      prunedCount++;
    } else {
      activeSeenJobs.push(item);
    }
  }

  if (prunedCount > 0) {
    console.log(`🧹 [Seen Jobs] Pruned ${prunedCount} expired entry/entries strictly older than ${maxAgeDays} days.`);
  }
  if (stampedCount > 0) {
    console.log(`🏷️ [Seen Jobs] Stamped ${stampedCount} legacy entry/entries missing a date with ${todayDateStr}.`);
  }

  return { activeSeenJobs, prunedCount, stampedCount };
}

module.exports = {
  cleanupOldResults,
  pruneExpiredSeenJobs,
  extractIstDateKeyFromRecorded,
  parseIsoDateUtcMs,
  getIstDateKey,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SEEN_EXPIRY_DAYS
};
