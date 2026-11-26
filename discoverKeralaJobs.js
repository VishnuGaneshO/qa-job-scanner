const fs = require('fs');
const path = require('path');
const Groq = require('groq-sdk');

const CSV_FILE = path.join(__dirname, 'kerala_discovered_qa_jobs.csv');
const REPORT_FILE = path.join(__dirname, 'KERALA_DISCOVERED_ROLES.md');

const TAVILY_API_URL = 'https://api.tavily.com/search';
const GROQ_MODEL = 'openai/gpt-oss-120b';
const GROQ_CALL_DELAY_MS = 3000; // 3-second delay between Groq calls (to stay within free-tier TPM limit)
const MAX_JD_CHARS = 4500;       // Up to 4,500 characters prioritized for experience & qualifications

// Excluded job boards and aggregators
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

// 4 Focused Search Queries
const SEARCH_QUERIES = [
  '("Quality Analyst" OR "QA Engineer" OR "Test Engineer") ("Kochi" OR "Ernakulam") ("careers" OR "jobs" OR "apply")',
  '("Quality Analyst" OR "QA Engineer" OR "Test Engineer") ("Trivandrum" OR "Thiruvananthapuram") ("careers" OR "jobs" OR "apply")',
  '("SDET" OR "Automation Engineer" OR "Software Tester") ("Kochi" OR "Trivandrum" OR "Kerala") ("careers" OR "jobs")',
  '(site:zohorecruit.in OR site:keka.com OR site:darwinbox.in OR site:lever.co OR site:greenhouse.io OR site:bamboohr.com) ("QA" OR "Test Engineer" OR "Quality Analyst" OR "SDET") ("Kochi" OR "Trivandrum" OR "Kerala")'
];

let lastGroqCallTimestamp = 0;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function rateLimitGroq() {
  const now = Date.now();
  const elapsed = now - lastGroqCallTimestamp;
  if (lastGroqCallTimestamp > 0 && elapsed < GROQ_CALL_DELAY_MS) {
    const waitTime = GROQ_CALL_DELAY_MS - elapsed;
    await sleep(waitTime);
  }
  lastGroqCallTimestamp = Date.now();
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
 * Quick fetch with an 8-second timeout to get page text if Tavily raw_content is empty.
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
 * Extracts up to maxChars prioritizing sections containing words like
 * "experience", "years", "yrs", "requirements", "qualifications", and "skills".
 */
function extractRelevantJdText(fullText, maxChars = MAX_JD_CHARS) {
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
  if (result.length < 500) {
    result = fullText.slice(0, maxChars);
  }
  return result.slice(0, maxChars);
}

/**
 * Strict JavaScript Experience Filter for a candidate with 4 years and 5 months experience.
 * - REJECT if title indicates intern, trainee, or fresher
 * - REJECT if minYears !== null && minYears >= 5 (excludes 5+, 5-8, 6+, etc.)
 * - REJECT if maxYears !== null && maxYears <= 2 (excludes fresher, intern, 0-2 years)
 * - ACCEPT if minYears <= 4 && (maxYears === null || maxYears >= 4) (e.g. 4-7, 2-8, 3-5, 3+, 4+)
 * - ACCEPT if both minYears and maxYears are null (unstated), unless title indicates intern/fresher
 */
function isExperienceMatch(job) {
  const title = (job.jobTitle || '').toLowerCase();
  if (/\b(intern|internship|trainee|fresher|entry\s*level)\b/i.test(title)) {
    return false;
  }

  const min = (typeof job.minYears === 'number' && !isNaN(job.minYears)) ? job.minYears : null;
  const max = (typeof job.maxYears === 'number' && !isNaN(job.maxYears)) ? job.maxYears : null;

  // 1. REJECT if minYears >= 5
  if (min !== null && min >= 5) {
    return false;
  }

  // 2. REJECT if maxYears <= 2
  if (max !== null && max <= 2) {
    return false;
  }

  // 3. ACCEPT if minYears <= 4 and (maxYears === null || maxYears >= 4)
  if (min !== null && min <= 4) {
    if (max === null || max >= 4) {
      return true;
    }
    // If max < 4 (e.g. 1-3 years), reject for a candidate with 4.4+ years
    return false;
  }

  // 4. If minYears is unstated (null):
  if (min === null) {
    if (max === null) {
      // Both unstated -> accept
      return true;
    }
    // max specified without min (e.g. "Up to 5 years"): accept if max >= 4, else reject
    return max >= 4;
  }

  return false;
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
 * Uses Groq (openai/gpt-oss-120b) to verify whether a candidate search result
 * is a genuine, active QA opening in Kerala, extracting exact experienceText, minYears, and maxYears.
 */
async function verifyCandidateWithGroq(groq, candidate, itemNum, total, runErrors = []) {
  await rateLimitGroq();

  // If raw_content is empty, do a quick 8s fetch
  let fullContent = candidate.raw_content || '';
  if (!fullContent || fullContent.length < 100) {
    fullContent = await fetchPageTextWithTimeout(candidate.url, 8000);
  }
  if (!fullContent || fullContent.length < 50) {
    fullContent = candidate.content || '';
  }

  const focusedJdText = extractRelevantJdText(fullContent, MAX_JD_CHARS);

  const prompt = `You are an expert technical recruiter analyzing a job opening for QA / Test Engineering vacancies in Kerala, India (Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, or Remote Kerala/India).

Candidate Profile:
- Experienced QA / Software Test Engineer with 4 years and 5 months of relevant experience.
- Target roles: QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, Automation Engineer.

CRITICAL INSTRUCTIONS:
1. Verify if this page represents an ACTIVE, currently open job vacancy for a QA/testing role.
2. STRICTLY IGNORE blog posts, articles, software testing services offered to clients, testimonials, course/training institutes, resumes, or expired/closed listings.
3. Location must be Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kerala, or Remote (India/Kerala). Exclude roles based exclusively in other cities (like Bangalore, Chennai, Hyderabad, Pune, etc.) unless specifically remote.
4. EXPERIENCE PARSING (VERY IMPORTANT):
   - Scan the entire JD text carefully for any experience requirements before returning "Not specified".
   - Look for terms like "3-5 years", "4+ yrs", "2 to 6 years of experience", "min 4 years", etc.
   - Extract:
     * experienceText: the exact text snippet from the JD (e.g. "4-7 years", "3+ yrs", "2-8 years", "5+ years", or "Not specified")
     * minYears: numeric lower bound (e.g. 4 for "4-7 years", 3 for "3+ yrs", 0 for "Fresher", or null if unstated)
     * maxYears: numeric upper bound (e.g. 7 for "4-7 years", null for "3+ yrs", or null if unstated)

Job Page Details:
Title: ${candidate.title || ''}
URL: ${candidate.url || ''}

Job Description Content (~4,500 chars focused on requirements & qualifications):
${focusedJdText}

Respond ONLY with a valid JSON object in one of two formats:

If this is a genuine QA opening:
{
  "isMatch": true,
  "companyName": "Company Name",
  "jobTitle": "Exact Job Title",
  "location": "Kochi / Trivandrum / Kerala / Remote",
  "experienceText": "Exact text from JD or 'Not specified'",
  "minYears": 4,
  "maxYears": 7,
  "directJobUrl": "${candidate.url}"
}

If NOT an active QA opening:
{
  "isMatch": false,
  "reason": "Brief reason (e.g. blog post / training institute / wrong location / expired)"
}`;

  try {
    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are a strict technical recruiting assistant. Respond only with valid JSON matching the requested schema.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.1
    });

    const responseText = completion.choices[0]?.message?.content || '{}';
    let parsed;
    try {
      parsed = JSON.parse(responseText);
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
      // JavaScript strict experience filter for 4 years 5 months
      const candidateJob = {
        companyName: parsed.companyName || 'Unknown',
        jobTitle: parsed.jobTitle,
        location: parsed.location || 'Kerala',
        experienceText: parsed.experienceText || 'Not specified',
        minYears: typeof parsed.minYears === 'number' ? parsed.minYears : null,
        maxYears: typeof parsed.maxYears === 'number' ? parsed.maxYears : null,
        directJobUrl: parsed.directJobUrl || candidate.url
      };

      if (isExperienceMatch(candidateJob)) {
        console.log(`[${itemNum}/${total}] 🎯 ACCEPTED (4y 5m match): ${candidateJob.companyName} - ${candidateJob.jobTitle} (${candidateJob.experienceText}, min: ${candidateJob.minYears}, max: ${candidateJob.maxYears})`);
        return candidateJob;
      } else {
        console.log(`[${itemNum}/${total}] ⚪ Filtered out by experience: ${candidateJob.companyName} - ${candidateJob.jobTitle} (${candidateJob.experienceText}, min: ${candidateJob.minYears}, max: ${candidateJob.maxYears})`);
        return null;
      }
    } else {
      console.log(`[${itemNum}/${total}] ⚪ Groq rejected: ${candidate.title?.slice(0, 50)}... (${parsed.reason || 'No match'})`);
      return null;
    }
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`[${itemNum}/${total}] ⚠️ Groq verification error for ${candidate.url}:`, errMsg);
    runErrors.push({
      type: 'Groq API Error',
      target: candidate.url || candidate.title || 'Candidate',
      message: errMsg
    });
    return null;
  }
}

/**
 * Formats deduplicated/grouped errors into a Markdown table.
 */
function formatErrorsMarkdown(runErrors) {
  if (!runErrors || runErrors.length === 0) {
    return '';
  }

  const errorMap = new Map();

  for (const err of runErrors) {
    const type = err.type || 'Runtime Error';
    const message = err.message || 'Unknown error occurred';
    const target = err.target || 'General';
    const key = `${type}:::${message}`;

    if (!errorMap.has(key)) {
      errorMap.set(key, {
        type,
        message,
        targets: []
      });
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
 * Generates clean KERALA_DISCOVERED_ROLES.md report with Run Summary and Errors section.
 */
function generateMarkdownReport(verifiedOpenings, totalCandidates, runErrors = []) {
  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Error(s)`;

  let md = `# Kerala Web Discovery - Confirmed QA / SDET Openings\n\n`;
  md += `### 📋 Run Summary\n`;
  md += `- **Last Run:** ${istDateString}\n`;
  md += `- **Status:** ${statusStr}\n`;
  md += `- **Total Evaluated:** ${totalCandidates} candidate URLs\n`;
  md += `- **Confirmed Openings:** ${verifiedOpenings.length}\n`;
  md += `- **Search Engine:** Tavily Search API (Direct web & ATS index, raw content enabled)\n`;
  md += `- **AI Model:** Groq (\`${GROQ_MODEL}\`) (Strict filter for 4y 5m experience)\n\n`;
  md += `---\n\n`;

  md += `## 🎯 Active QA / Test Engineering Vacancies\n\n`;

  if (verifiedOpenings.length === 0) {
    md += `*No active QA roles matching 4y 5m experience detected in this discovery run.*\n\n`;
  } else {
    md += `| # | Company Name | Job Title | Location | Experience | Direct Job Link |\n`;
    md += `|---|---|---|---|---|---|\n`;
    verifiedOpenings.forEach((job, idx) => {
      const linkText = job.directJobUrl.startsWith('http') ? `[Apply / View Role](${job.directJobUrl})` : escapeMd(job.directJobUrl);
      md += `| ${idx + 1} | **${escapeMd(job.companyName)}** | ${escapeMd(job.jobTitle)} | ${escapeMd(job.location)} | ${escapeMd(job.experienceText || 'Not specified')} | ${linkText} |\n`;
    });
    md += `\n`;
  }

  // Include errors & warnings section if any occurred
  if (runErrors.length > 0) {
    md += formatErrorsMarkdown(runErrors);
  }

  md += `---\n*Report generated automatically by [infopark-qa-scanner](file:///d:/Project/infopark-qa-scanner). Discovers roles outside Infopark & Technopark directories.*\n`;

  return md;
}

async function runKeralaJobDiscovery() {
  console.log('======================================================');
  console.log('Kerala QA Job Web Discovery Engine (Tavily + Groq)');
  console.log('Scope: Kochi & Trivandrum Non-Park / Standalone IT Offices');
  console.log(`AI Model: ${GROQ_MODEL} (Groq) | Filter: 4 Years 5 Months Experience`);
  console.log('======================================================\n');

  const runErrors = [];

  const tavilyApiKey = process.env.TAVILY_API_KEY;
  if (!tavilyApiKey) {
    const msg = 'TAVILY_API_KEY environment variable not set.';
    console.error(`⚠️ ${msg} Aborting web discovery.`);
    runErrors.push({ type: 'Configuration Error', target: 'Environment', message: msg });
    fs.writeFileSync(CSV_FILE, 'Company Name,Job Title,Location,Experience,Direct Job Link\n', 'utf8');
    fs.writeFileSync(REPORT_FILE, generateMarkdownReport([], 0, runErrors), 'utf8');
    return [];
  }

  const groqApiKey = process.env.GROQ_API_KEY;
  if (!groqApiKey) {
    const msg = 'GROQ_API_KEY environment variable not set.';
    console.error(`⚠️ ${msg} Aborting AI verification.`);
    runErrors.push({ type: 'Configuration Error', target: 'Environment', message: msg });
    fs.writeFileSync(CSV_FILE, 'Company Name,Job Title,Location,Experience,Direct Job Link\n', 'utf8');
    fs.writeFileSync(REPORT_FILE, generateMarkdownReport([], 0, runErrors), 'utf8');
    return [];
  }

  const groq = new Groq({ apiKey: groqApiKey });

  // Step 1: Run 4 Focused Tavily Searches
  console.log(`Running ${SEARCH_QUERIES.length} focused queries across Tavily API...\n`);
  const candidateUrlMap = new Map();

  for (let i = 0; i < SEARCH_QUERIES.length; i++) {
    const q = SEARCH_QUERIES[i];
    console.log(`[Query ${i + 1}/${SEARCH_QUERIES.length}] Searching: ${q}`);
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
  console.log(`\nFound ${uniqueCandidates.length} unique candidate URLs after deduplication.\n`);

  if (uniqueCandidates.length === 0) {
    console.log('No candidates returned from search queries.');
    fs.writeFileSync(CSV_FILE, 'Company Name,Job Title,Location,Experience,Direct Job Link\n', 'utf8');
    fs.writeFileSync(REPORT_FILE, generateMarkdownReport([], 0, runErrors), 'utf8');
    return [];
  }

  // Step 2: Groq Verification with 3-second delay and JD analysis
  console.log('Starting Groq AI verification and strict experience filtering...\n');
  const verifiedOpenings = [];

  for (let i = 0; i < uniqueCandidates.length; i++) {
    const candidate = uniqueCandidates[i];
    const verifiedJob = await verifyCandidateWithGroq(groq, candidate, i + 1, uniqueCandidates.length, runErrors);
    if (verifiedJob) {
      verifiedOpenings.push(verifiedJob);
    }
  }

  console.log(`\n======================================================`);
  console.log(`Verification Complete: Found ${verifiedOpenings.length} confirmed QA/SDET openings matching 4y 5m experience.`);
  console.log(`Total runtime errors recorded: ${runErrors.length}`);
  console.log('======================================================\n');

  // Step 3: Write CSV (clean, only confirmed openings)
  const csvHeader = 'Company Name,Job Title,Location,Experience,Direct Job Link\n';
  const csvRows = verifiedOpenings.map(job => [
    escapeCsv(job.companyName),
    escapeCsv(job.jobTitle),
    escapeCsv(job.location),
    escapeCsv(job.experienceText || 'Not specified'),
    escapeCsv(job.directJobUrl)
  ].join(',')).join('\n') + (verifiedOpenings.length > 0 ? '\n' : '');

  fs.writeFileSync(CSV_FILE, csvHeader + csvRows, 'utf8');
  console.log(`Saved results to: ${CSV_FILE} (${verifiedOpenings.length} openings)`);

  // Step 4: Write Markdown Report (with Run Summary and Errors section)
  const mdReport = generateMarkdownReport(verifiedOpenings, uniqueCandidates.length, runErrors);
  fs.writeFileSync(REPORT_FILE, mdReport, 'utf8');
  console.log(`Saved report to: ${REPORT_FILE}`);

  return verifiedOpenings;
}

if (require.main === module) {
  runKeralaJobDiscovery()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal error in Kerala job discovery:', err);
      process.exit(1);
    });
}

module.exports = {
  runKeralaJobDiscovery,
  SEARCH_QUERIES,
  EXCLUDE_DOMAINS,
  formatErrorsMarkdown,
  isExperienceMatch,
  extractRelevantJdText
};
