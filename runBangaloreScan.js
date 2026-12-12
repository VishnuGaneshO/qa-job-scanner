const fs = require('fs');
const path = require('path');
const { callGroqWithFallback, FALLBACK_MODELS, INTER_CALL_DELAY_MS } = require('./groqHelper');
const { sendTelegramAlert, sendHighMatchAlerts } = require('./telegramHelper');
const { cleanupOldResults, pruneExpiredSeenJobs } = require('./cleanupHelper');
const { isCompanyIgnored, shouldIgnoreJob } = require('./appliedFilter');
const {
  MIN_MATCH_SCORE,
  isBlockedJobTitle,
  isExperienceMatch,
  meetsMatchScoreThreshold,
  extractHrEmail,
  isBangaloreOrIndiaRemote,
  getTodayIstInfo
} = require('./filterHelpers');
const {
  MAX_ATS_AGE_DAYS,
  MAX_TEXT_CHARS,
  resolveOfficialApplyLink,
  extractRelevantJdText,
  fetchAllAtsCompanies
} = require('./atsHelper');
const { processHighMatchResumes } = require('./resumeHelper');

// File paths
const COMPANIES_FILE = path.join(__dirname, 'bangalore_companies.json');
const ARCHIVE_CSV_FILE = path.join(__dirname, 'bangalore_jobs_archive.csv');
const SEEN_JOBS_FILE = path.join(__dirname, 'bangalore_seen_jobs.json');
const RESULTS_DIR = path.join(__dirname, 'results');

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
 * Computes deduplication keys using lowercased companyName+jobTitle and underlying ATS URL.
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

/**
 * Verifies an ATS candidate via Groq, applies strict experience & score >= 45 gates.
 */
async function verifyAtsJobWithGroq(candidate, itemNum, total, runErrors = []) {
  const prompt = `You are an expert technical recruiter verifying a job opening for Software QA / Test Engineering vacancies in Bengaluru / Bangalore, Karnataka, India (or India Remote).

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
1. ONLY accept Software QA, Quality Analyst, Software Tester, Test Engineer, SDET, or Software Test Automation (web, mobile, API, game, ERP/PoS) roles.
2. STRICTLY REJECT hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, manufacturing automation, or SAP-only functional testing roles.
3. STRICTLY REJECT junior, associate, entry-level, intern, trainee, or fresher roles.
4. Location MUST be Bengaluru, Bangalore, Karnataka, or Remote (India). Strictly reject US-only, UK-only, EU-only, or other Indian cities unless hybrid/remote India is clear.
5. Extract exact experienceText, minYears (number or null), maxYears (number or null), matchScore (0-100), and matchingSkills array.
6. If an HR/recruitment email appears in the JD text, return it as "hrEmail" (otherwise null).

Job Posting:
Company: ${candidate.companyName}
Official Company Careers URL: ${candidate.companyCareersUrl || 'Not listed'}
ATS Platform: ${candidate.ats}
Job Title: ${candidate.jobTitle}
Location Field: ${candidate.locationText || 'Not listed'}
Posted Date: ${candidate.postedDate || 'Recent'}
Detected HR Email: ${candidate.hrEmail || 'None'}

Job Description (~2,500 chars focused on requirements & qualifications):
${candidate.jdSnippet || 'No detailed description provided.'}

Respond ONLY with valid JSON:
If genuine matching software QA opening:
{
  "isMatch": true,
  "companyName": "${candidate.companyName}",
  "jobTitle": "${candidate.jobTitle}",
  "location": "Bengaluru / India Remote",
  "experienceText": "Exact text from JD or 'Not specified'",
  "minYears": 4,
  "maxYears": 7,
  "matchScore": 82,
  "matchingSkills": ["Selenium", "Java", "REST API"],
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
        content: 'You are a strict technical recruiting assistant. Respond only with valid JSON matching the requested schema.'
      },
      { role: 'user', content: prompt }
    ];

    const { content, modelUsed } = await callGroqWithFallback(messages);
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (parseErr) {
      console.error(`[ATS Groq] [${itemNum}/${total}] ⚠️ JSON parse error for ${candidate.companyName} - ${candidate.jobTitle}: ${parseErr.message}`);
      runErrors.push({
        type: 'JSON Parse Error',
        target: `${candidate.companyName} - ${candidate.jobTitle}`,
        message: parseErr.message
      });
      return null;
    }

    if (!parsed.isMatch) {
      console.log(`[ATS Groq] [${itemNum}/${total}] ⚪ Rejected: ${candidate.companyName} - ${candidate.jobTitle} (${parsed.reason || 'No match'})`);
      return null;
    }

    const applyUrl = resolveOfficialApplyLink({
      companyCareersUrl: candidate.companyCareersUrl,
      atsJobUrl: candidate.atsJobUrl
    });

    const verifiedJob = {
      companyName: parsed.companyName || candidate.companyName,
      jobTitle: parsed.jobTitle || candidate.jobTitle,
      location: parsed.location || candidate.locationText || 'Bengaluru',
      park: parsed.location || candidate.locationText || 'Bengaluru',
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
      directJobLink: applyUrl || candidate.atsJobUrl,
      directJobUrl: applyUrl || candidate.atsJobUrl,
      underlyingUrl: candidate.atsJobUrl || applyUrl,
      source: candidate.source
    };

    if (isBlockedJobTitle(verifiedJob.jobTitle) || !isExperienceMatch(verifiedJob)) {
      console.log(`[ATS Groq] [${itemNum}/${total}] ⚪ Filtered (experience/title): ${verifiedJob.companyName} - ${verifiedJob.jobTitle} (${verifiedJob.experience})`);
      return null;
    }

    if (!meetsMatchScoreThreshold(verifiedJob, MIN_MATCH_SCORE)) {
      console.log(`[ATS Groq] [${itemNum}/${total}] ⚪ Filtered (matchScore ${verifiedJob.matchScore} < ${MIN_MATCH_SCORE}): ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`);
      return null;
    }

    console.log(`[ATS Groq] [${itemNum}/${total}] 🎯 ACCEPTED (${modelUsed}, ${verifiedJob.matchScore}%): ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`);
    return verifiedJob;
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[ATS Groq] [${itemNum}/${total}] ⚠️ Error:`, errMsg);
    runErrors.push({
      type: 'Groq API Error',
      target: `${candidate.companyName} - ${candidate.jobTitle}`,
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

/**
 * Generates date-stamped Markdown report (columns aligned identically with Kerala).
 */
function generateLatestMarkdownReport(newJobs, atsStats, runErrors = []) {
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(new Date());

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Warning(s)/Error(s)`;

  let md = `# Bangalore QA Scanner - Verified Active Openings\n\n`;
  md += `### 📋 Run Summary\n`;
  md += `- **Last Run:** ${istDateString}\n`;
  md += `- **Status:** ${statusStr}\n`;
  md += `- **Verified ATS Companies Checked:** ${atsStats.companiesCount} (6-platform engine)\n`;
  md += `- **Freshness Window:** Strict <= ${MAX_ATS_AGE_DAYS} days\n`;
  md += `- **Candidates Verified via Groq:** ${atsStats.groqEvaluatedCount}\n`;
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

/**
 * Main orchestrator for Bangalore QA Job Scanner (Direct 6-ATS Engine, no Tavily).
 */
async function runBangaloreScan() {
  const startTime = Date.now();
  const dateKey = getIstDateKey();

  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
  }

  const latestMdFile = path.join(RESULTS_DIR, `BANGALORE_ROLES_${dateKey}.md`);
  const latestCsvFile = path.join(RESULTS_DIR, `bangalore_roles_${dateKey}.csv`);

  console.log(`\n🚀 Starting Bangalore QA Job Scanner (V2+ Direct 6-ATS Engine) for ${dateKey}...`);

  const runErrors = [];
  let appliedSkippedCount = 0;

  let companies = [];
  try {
    companies = JSON.parse(fs.readFileSync(COMPANIES_FILE, 'utf8'));
    if (!Array.isArray(companies)) companies = [];
  } catch (err) {
    console.error(`Fatal error reading ${COMPANIES_FILE}:`, err.message);
    process.exit(1);
  }

  // Load & 60-day prune seen jobs BEFORE fetching ATS details or calling Groq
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

  console.log(`\n================== 6-ATS DIRECT FAST-TRACK (${companies.length} companies) ==================`);
  const atsResult = await fetchAllAtsCompanies(companies, isBangaloreOrIndiaRemote, {
    isCompanyIgnored,
    shouldSkipCandidate: shouldSkipBeforeDetailOrGroq,
    concurrency: 10
  });

  appliedSkippedCount += atsResult.stats.ignoredCompaniesCount || 0;
  for (const w of atsResult.errors) {
    console.warn(`[Bangalore ATS Warning] ${w}`);
    runErrors.push({ type: 'ATS Fetch Warning', target: 'Bangalore ATS', message: w });
  }

  console.log(
    `[ATS Fast-Track] Checked ${companies.length} companies -> ${atsResult.candidates.length} unseen candidate(s) (${atsResult.stats.staleFiltered} stale >${MAX_ATS_AGE_DAYS}d dropped, ${atsResult.stats.preSkipped} already seen/ignored).`
  );

  // Deduplicate batch before Groq
  const uniqueCandidates = [];
  const batchFingerprints = new Set();
  for (const c of atsResult.candidates) {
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
    const verified = await verifyAtsJobWithGroq(uniqueCandidates[i], i + 1, uniqueCandidates.length, runErrors);
    if (verified) {
      if (shouldIgnoreJob({ companyName: verified.companyName, directJobUrl: verified.directJobUrl, sourceUrl: verified.underlyingUrl })) {
        appliedSkippedCount++;
        continue;
      }
      verifiedJobs.push(verified);
    }
  }

  verifiedJobs.sort((a, b) => (b.matchScore || 0) - (a.matchScore || 0));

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
  console.log(`\nBrand-new verified Bangalore roles (matchScore >= ${MIN_MATCH_SCORE}): ${brandNewJobs.length}`);

  // Write Markdown, Daily CSV, Archive CSV, and Seen Jobs
  const mdContent = generateLatestMarkdownReport(
    brandNewJobs,
    { companiesCount: companies.length, groqEvaluatedCount: uniqueCandidates.length },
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
  const reportUrl = `https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/BANGALORE_ROLES_${dateKey}.md`;
  await sendTelegramAlert({
    stateName: 'Bangalore',
    dateStr: dateKey,
    newJobs: brandNewJobs,
    errors: runErrors,
    reportUrl
  });

  await sendHighMatchAlerts(brandNewJobs, 'Bangalore');
  await processHighMatchResumes(brandNewJobs, '/tmp/resumes');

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
  normalizeJobUrl,
  computeFingerprints,
  isBangaloreOrIndiaRemote,
  isExperienceMatch,
  isBlockedJobTitle,
  extractRelevantJdText,
  resolveOfficialApplyLink,
  formatErrorsMarkdown,
  getIstDateKey
};
