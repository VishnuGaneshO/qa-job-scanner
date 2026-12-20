const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { callGroqWithFallback, FALLBACK_MODELS, INTER_CALL_DELAY_MS } = require('./groqHelper');
const { sendTelegramAlert, sendHighMatchAlerts } = require('./telegramHelper');
const { cleanupOldResults, pruneExpiredSeenJobs } = require('./cleanupHelper');
const { isCompanyIgnored, shouldIgnoreJob } = require('./appliedFilter');
const {
  MIN_MATCH_SCORE,
  isBlockedJobTitle,
  isQaTitleCandidate,
  isExperienceMatch,
  meetsMatchScoreThreshold,
  extractHrEmail,
  isChennaiOrIndiaRemote,
  getTodayIstInfo
} = require('./filterHelpers');
const {
  MAX_ATS_AGE_DAYS,
  isThirdPartyAtsUrl,
  resolveOfficialApplyLink,
  stripHtml,
  extractRelevantJdText,
  isJobFresh,
  detectAtsTokenFromUrl,
  fetchAllAtsCompanies
} = require('./atsHelper');
const { processHighMatchResumes } = require('./resumeHelper');
const { normalizeJobUrl, computeFingerprints, formatErrorsMarkdown } = require('./runBangaloreScan');

// File paths
const COMPANIES_FILE = path.join(__dirname, 'chennai_companies.json');
const ARCHIVE_CSV_FILE = path.join(__dirname, 'chennai_jobs_archive.csv');
const SEEN_JOBS_FILE = path.join(__dirname, 'chennai_seen_jobs.json');
const JOBSPY_SCRIPT = path.join(__dirname, 'fetchJobSpy.py');
const RESULTS_DIR = path.join(__dirname, 'results');

function buildKnownAtsKeySet(companies) {
  const keys = new Set();
  for (const c of companies || []) {
    const ats = String(c.ats || '').toLowerCase();
    if (ats === 'workday' && c.workdayHost && c.board) {
      keys.add(`workday:${c.workdayHost.toLowerCase()}:${c.board.toLowerCase()}`);
    } else if (ats && c.boardToken) {
      keys.add(`${ats}:${String(c.boardToken).toLowerCase()}`);
    }
  }
  return keys;
}

/**
 * Phase 2: 48-hour Live Feeder via python-jobspy (Indeed + Naukri, soft-fail if unavailable).
 */
function fetchJobSpyCandidates(companies, shouldSkipFn) {
  if (!fs.existsSync(JOBSPY_SCRIPT)) {
    console.warn('⚠️ [JobSpy] fetchJobSpy.py not found. Skipping Phase 2.');
    return [];
  }

  const pythonCmds = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  let execResult = null;
  let usedCmd = '';

  for (const cmd of pythonCmds) {
    const attempt = spawnSync(cmd, [JOBSPY_SCRIPT, '--location', 'Chennai, Tamil Nadu', '--hours', '48'], {
      encoding: 'utf8',
      timeout: 180000,
      maxBuffer: 10 * 1024 * 1024
    });
    if (attempt.error && attempt.error.code === 'ENOENT') {
      continue;
    }
    execResult = attempt;
    usedCmd = cmd;
    break;
  }

  if (!execResult) {
    console.warn('⚠️ [JobSpy] Python runtime not available. Skipping Phase 2 gracefully.');
    return [];
  }

  if (execResult.stderr && execResult.stderr.trim()) {
    for (const line of execResult.stderr.trim().split(/\r?\n/)) {
      console.log(line);
    }
  }

  if (execResult.status !== 0 && !execResult.stdout?.trim()) {
    console.warn(`⚠️ [JobSpy] ${usedCmd} exited with status ${execResult.status}. Skipping Phase 2.`);
    return [];
  }

  let rows = [];
  try {
    rows = JSON.parse((execResult.stdout || '[]').trim());
    if (!Array.isArray(rows)) rows = [];
  } catch (err) {
    console.warn(`⚠️ [JobSpy] Failed to parse JSON output (${err.message}). Skipping Phase 2.`);
    return [];
  }

  const knownAtsKeys = buildKnownAtsKeySet(companies);
  const candidates = [];
  let titlePassed = 0;
  let locPassed = 0;
  let freshPassed = 0;

  for (const row of rows) {
    const title = String(row.title || '').trim();
    const companyName = String(row.company || 'Unknown Company').trim();
    const locationText = String(row.location || '').trim();
    const directUrl = String(row.job_url_direct || '').trim();
    const aggUrl = String(row.job_url || '').trim();
    const companyCareersUrl =
      row.company_url && !isThirdPartyAtsUrl(row.company_url) ? String(row.company_url).trim() : '';

    // Auto-harvest newly discovered company ATS tokens from job_url_direct / job_url
    const harvestSourceUrl = directUrl || aggUrl;
    const harvested = detectAtsTokenFromUrl(harvestSourceUrl);
    if (harvested) {
      const key =
        harvested.ats === 'workday'
          ? `workday:${harvested.workdayHost.toLowerCase()}:${harvested.board.toLowerCase()}`
          : `${harvested.ats}:${harvested.boardToken.toLowerCase()}`;
      if (!knownAtsKeys.has(key)) {
        knownAtsKeys.add(key);
        const tokenLabel =
          harvested.ats === 'workday'
            ? `${harvested.workdayHost} (${harvested.tenant}/${harvested.board})`
            : harvested.boardToken;
        console.log(
          `🌱 [ATS Auto-Harvest] Discovered new ${harvested.ats} board for "${companyName}": ${tokenLabel} (${harvestSourceUrl})`
        );
      }
    }

    if (!isQaTitleCandidate(title) || isBlockedJobTitle(title)) continue;
    titlePassed++;

    if (!isChennaiOrIndiaRemote(locationText)) continue;
    locPassed++;

    if (row.date_posted && !isJobFresh(row.date_posted, Date.now(), MAX_ATS_AGE_DAYS)) continue;
    freshPassed++;

    const preferredUrl = resolveOfficialApplyLink({
      companyCareersUrl,
      atsJobUrl: directUrl || aggUrl,
      extractedOfficialUrl: directUrl && !isThirdPartyAtsUrl(directUrl) ? directUrl : ''
    });
    const atsJobUrl = directUrl || aggUrl;

    if (shouldSkipFn({ companyName, jobTitle: title, atsJobUrl: preferredUrl || atsJobUrl })) {
      continue;
    }

    const rawDesc = stripHtml(row.description || '');
    const hrEmail = extractHrEmail(`${row.emails || ''}\n${rawDesc}`);

    candidates.push({
      companyName,
      companyCareersUrl: companyCareersUrl || (directUrl && !isThirdPartyAtsUrl(directUrl) ? directUrl : ''),
      ats: harvested?.ats || row.site || 'jobspy',
      atsJobUrl,
      directJobUrl: preferredUrl || atsJobUrl,
      jobTitle: title,
      locationText,
      postedDate: row.date_posted || 'Last 48h',
      hrEmail,
      jdSnippet: extractRelevantJdText(rawDesc) || `Title: ${title}\nCompany: ${companyName}\nLocation: ${locationText}`,
      source: `JobSpy (${row.site || 'web'})`
    });
  }

  console.log(
    `📊 [JobSpy Funnel] Raw: ${rows.length} -> Title match: ${titlePassed} -> Chennai/India match: ${locPassed} -> Fresh: ${freshPassed} -> Unseen candidates: ${candidates.length}`
  );
  return candidates;
}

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
  const str = String(value).replace(/\r\n|\r|\n/g, ' ').trim();
  if (str.includes('"') || str.includes(',')) {
    return '"' + str.replace(/"/g, '""') + '"';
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
 * Loads chennai_seen_jobs.json and prunes entries strictly older than 60 days.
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
 * Verifies an ATS candidate via Groq, applying strict experience & score >= 45 gates.
 */
async function verifyAtsJobWithGroq(candidate, itemNum, total, runErrors = []) {
  const prompt = `You are an expert technical recruiter verifying a job opening for Software QA / Test Engineering vacancies in Chennai, Tamil Nadu, India (OMR, Siruseri, Guindy, Taramani, Perungudi, Sholinganallur, or India Remote).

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
4. Location MUST be Chennai, Tamil Nadu (OMR, Siruseri, Guindy, Taramani, Perungudi, Sholinganallur), or Remote (India). Strictly reject US-only, UK-only, EU-only, or other Indian cities unless hybrid/remote India is clear.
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
  "location": "Chennai / India Remote",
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
      console.error(
        `[ATS Groq] [${itemNum}/${total}] ⚠️ JSON parse error for ${candidate.companyName} - ${candidate.jobTitle}: ${parseErr.message}`
      );
      runErrors.push({
        type: 'JSON Parse Error',
        target: `${candidate.companyName} - ${candidate.jobTitle}`,
        message: parseErr.message
      });
      return null;
    }

    if (!parsed.isMatch) {
      console.log(
        `[ATS Groq] [${itemNum}/${total}] ⚪ Rejected: ${candidate.companyName} - ${candidate.jobTitle} (${parsed.reason || 'No match'})`
      );
      return null;
    }

    const applyUrl = resolveOfficialApplyLink({
      companyCareersUrl: candidate.companyCareersUrl,
      atsJobUrl: candidate.atsJobUrl
    });

    const verifiedJob = {
      companyName: parsed.companyName || candidate.companyName,
      jobTitle: parsed.jobTitle || candidate.jobTitle,
      location: parsed.location || candidate.locationText || 'Chennai',
      park: parsed.location || candidate.locationText || 'Chennai',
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
      console.log(
        `[ATS Groq] [${itemNum}/${total}] ⚪ Filtered (experience/title): ${verifiedJob.companyName} - ${verifiedJob.jobTitle} (${verifiedJob.experience})`
      );
      return null;
    }

    if (!meetsMatchScoreThreshold(verifiedJob, MIN_MATCH_SCORE)) {
      console.log(
        `[ATS Groq] [${itemNum}/${total}] ⚪ Filtered (matchScore ${verifiedJob.matchScore} < ${MIN_MATCH_SCORE}): ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`
      );
      return null;
    }

    console.log(
      `[ATS Groq] [${itemNum}/${total}] 🎯 ACCEPTED (${modelUsed}, ${verifiedJob.matchScore}%): ${verifiedJob.companyName} - ${verifiedJob.jobTitle}`
    );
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
 * Generates date-stamped Markdown report (columns aligned identically with Kerala and Bangalore).
 */
function generateLatestMarkdownReport(newJobs, atsStats, runErrors = []) {
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(new Date());

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Warning(s)/Error(s)`;

  let md = `# Chennai QA Scanner - Verified Active Openings\n\n`;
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
 * Main orchestrator for Chennai QA Job Scanner (V2+ Direct 6-ATS Engine).
 */
async function runChennaiScan() {
  const startTime = Date.now();
  const dateKey = getIstDateKey();

  if (!fs.existsSync(RESULTS_DIR)) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
  }

  const latestMdFile = path.join(RESULTS_DIR, `CHENNAI_ROLES_${dateKey}.md`);
  const latestCsvFile = path.join(RESULTS_DIR, `chennai_roles_${dateKey}.csv`);

  console.log(`\n🚀 Starting Chennai QA Job Scanner (V2+ Direct 6-ATS Engine) for ${dateKey}...`);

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
  const atsResult = await fetchAllAtsCompanies(companies, isChennaiOrIndiaRemote, {
    isCompanyIgnored,
    shouldSkipCandidate: shouldSkipBeforeDetailOrGroq,
    concurrency: 10
  });

  appliedSkippedCount += atsResult.stats.ignoredCompaniesCount || 0;
  for (const w of atsResult.errors) {
    console.warn(`[Chennai ATS Warning] ${w}`);
    runErrors.push({ type: 'ATS Fetch Warning', target: 'Chennai ATS', message: w });
  }

  console.log(
    `[ATS Fast-Track] Checked ${companies.length} companies -> ${atsResult.candidates.length} unseen candidate(s) (${atsResult.stats.staleFiltered} stale >${MAX_ATS_AGE_DAYS}d dropped, ${atsResult.stats.preSkipped} already seen/ignored).`
  );

  console.log(`\n================== PHASE 2: 48H JOBSPY LIVE FEEDER ==================`);
  const jobSpyCandidates = fetchJobSpyCandidates(companies, shouldSkipBeforeDetailOrGroq);

  const uniqueCandidates = [];
  const batchFingerprints = new Set();
  for (const c of [...atsResult.candidates, ...jobSpyCandidates]) {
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
      if (
        shouldIgnoreJob({
          companyName: verified.companyName,
          directJobUrl: verified.directJobUrl,
          sourceUrl: verified.underlyingUrl
        })
      ) {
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
  console.log(`\nBrand-new verified Chennai roles (matchScore >= ${MIN_MATCH_SCORE}): ${brandNewJobs.length}`);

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

  const reportUrl = `https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/CHENNAI_ROLES_${dateKey}.md`;
  await sendTelegramAlert({
    stateName: 'Chennai',
    dateStr: dateKey,
    newJobs: brandNewJobs,
    errors: runErrors,
    reportUrl
  });

  await sendHighMatchAlerts(brandNewJobs, 'Chennai');
  await processHighMatchResumes(brandNewJobs, '/tmp/resumes');

  cleanupOldResults(RESULTS_DIR, dateKey);

  const elapsedSec = Math.round((Date.now() - startTime) / 1000);
  console.log(`\n🏁 Chennai QA Scan completed in ${elapsedSec}s (${(elapsedSec / 60).toFixed(1)} mins).`);
  return brandNewJobs;
}

if (require.main === module) {
  runChennaiScan()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal error in runChennaiScan:', err);
      process.exit(1);
    });
}

module.exports = {
  runChennaiScan,
  normalizeJobUrl,
  computeFingerprints,
  isChennaiOrIndiaRemote,
  isExperienceMatch,
  isBlockedJobTitle,
  extractRelevantJdText,
  resolveOfficialApplyLink,
  formatErrorsMarkdown,
  getIstDateKey
};
