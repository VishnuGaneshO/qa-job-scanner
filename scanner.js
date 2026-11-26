const { chromium } = require('playwright');
const Groq = require('groq-sdk');
const fs = require('fs');
const path = require('path');

// Target definitions for Infopark and Technopark
const TARGET_CONFIGS = {
  infopark: {
    id: 'infopark',
    title: 'Infopark',
    companiesFile: path.join(__dirname, 'infopark_companies.json'),
    resultsFile: path.join(__dirname, 'infopark_qa_job_results.csv'),
    reportFile: path.join(__dirname, 'INFOPARK_OPEN_ROLES.md'),
  },
  technopark: {
    id: 'technopark',
    title: 'Technopark',
    companiesFile: path.join(__dirname, 'technopark_companies.json'),
    resultsFile: path.join(__dirname, 'technopark_qa_job_results.csv'),
    reportFile: path.join(__dirname, 'TECHNOPARK_OPEN_ROLES.md'),
  }
};

const CONCURRENCY = 5;
const TIMEOUT_MS = 15000;
const COMPANY_HARD_TIMEOUT_MS = 30000;

// Groq API Configuration
const GROQ_MODEL = 'openai/gpt-oss-120b';
const GROQ_CALL_DELAY_MS = 3000; // 3-second delay between calls to stay under 8,000 TPM limit
const MAX_TEXT_CHARS = 2000;      // Trim extracted text to max 2,000 characters around QA keywords
const MAX_LINKS_COUNT = 25;       // Max 25 job-related clickable links

// Known ATS and job board platforms
const ATS_REGEX = /zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io|smartrecruiters|recruitee|freshteam|personio/i;

// Pre-filter regex: Only call Groq if the career page text mentions QA/testing
const QA_PREFILTER_REGEX = /\b(QA|Quality\s+Analyst|Quality\s+Assurance|Software\s+Tester|Test\s+Engineer|Tester|Testing|SDET|Automation\s+Engineer|Selenium|Playwright|Cypress|Test\s+Automation)\b/i;

// Rate-limiting lock for Groq API calls
let lastGroqCallTimestamp = 0;
let groqQueue = Promise.resolve();

/**
 * Enforces a sequential queue with at least 3-second spacing between Groq calls.
 */
async function callGroqWithRateLimit(taskFn) {
  return new Promise((resolve, reject) => {
    groqQueue = groqQueue.then(async () => {
      try {
        const now = Date.now();
        const elapsed = now - lastGroqCallTimestamp;
        if (lastGroqCallTimestamp > 0 && elapsed < GROQ_CALL_DELAY_MS) {
          const waitTime = GROQ_CALL_DELAY_MS - elapsed;
          await new Promise(r => setTimeout(r, waitTime));
        }
        lastGroqCallTimestamp = Date.now();
        const result = await taskFn();
        resolve(result);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Trims text to maxChars centered around the first occurrence of QA keywords.
 */
function extractSnippetAroundQa(text, maxChars = MAX_TEXT_CHARS) {
  if (!text || text.length <= maxChars) return text || '';

  const match = text.match(QA_PREFILTER_REGEX);
  if (!match || match.index === undefined) {
    return text.slice(0, maxChars);
  }

  const matchIdx = match.index;
  const halfWindow = Math.floor(maxChars / 2);
  let start = Math.max(0, matchIdx - halfWindow);
  let end = start + maxChars;

  if (end > text.length) {
    end = text.length;
    start = Math.max(0, end - maxChars);
  }

  let snippet = text.slice(start, end);
  if (start > 0) snippet = '...' + snippet;
  if (end < text.length) snippet = snippet + '...';
  return snippet;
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
 * Extracts visible text and all clickable links from the page and any iframes.
 */
async function extractPageTextAndLinks(page) {
  let combinedText = '';
  const allLinks = [];

  // 1. Main frame
  try {
    const mainData = await page.evaluate(() => {
      const text = document.body ? document.body.innerText : '';
      const links = Array.from(document.querySelectorAll('a'))
        .map(a => ({
          text: (a.innerText || '').trim().replace(/\s+/g, ' '),
          href: a.href || ''
        }))
        .filter(l => l.href && !l.href.startsWith('javascript:') && !l.href.startsWith('#'));
      return { text, links };
    });

    if (mainData.text) combinedText += mainData.text;
    allLinks.push(...mainData.links);
  } catch (err) {}

  // 2. Embedded iframes (e.g. Zoho Recruit, Keka, Darwinbox)
  try {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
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
          combinedText += `\n\n[Iframe: ${frame.url()}]\n` + frameData.text.trim();
        }
        allLinks.push(...frameData.links);
      } catch (fErr) {}
    }
  } catch (err) {}

  // De-duplicate links by href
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
 * Searches homepage for Careers / Jobs links or embedded ATS iframes.
 * Strictly ignores blog posts, articles, and general navigation.
 */
async function findCareersUrl(page, originUrl) {
  try {
    return await page.evaluate((currentOrigin) => {
      // 1. Check embedded iframes for known ATS platforms first
      const iframes = Array.from(document.querySelectorAll('iframe'));
      for (const f of iframes) {
        const src = f.src || '';
        if (/zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io|smartrecruiters|recruitee|freshteam|personio/i.test(src)) {
          return src;
        }
      }

      // 2. Check candidate anchor links
      const anchors = Array.from(document.querySelectorAll('a'));
      const candidates = [];

      for (const a of anchors) {
        const text = (a.innerText || '').trim();
        const href = a.href || '';
        if (!href || href.startsWith('javascript:') || href === currentOrigin || href === currentOrigin + '/') continue;

        let score = 0;

        // Dedicated job portals get top priority
        if (/zohorecruit|keka|darwinbox|bamboohr|workable|lever\.co|greenhouse\.io/i.test(href)) {
          score += 150;
        } else if (/\b(?:careers?|jobs?)\.[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/i.test(href)) {
          score += 120;
        }

        // Text-based scoring
        if (/^(?:careers?|jobs?|current openings|open positions|view openings|join us|work with us)$/i.test(text)) {
          score += 100;
        } else if (/\b(?:careers?|jobs?|openings?|join\s*us|work\s*with\s*us|we(?:'re| are) hiring|now hiring)\b/i.test(text)) {
          score += 60;
        }

        // Path-based scoring
        if (/\/(?:careers?|jobs?|current-openings|open-positions|join-us|work-with-us|join-our-team|join-with-us)\/?$/i.test(href)) {
          score += 80;
        } else if (/\b(?:careers?|jobs?|openings?|join-us|work-with-us|vacancies|job-openings)\b/i.test(href)) {
          score += 40;
        }

        // Penalize same-page hash fragments (#career)
        if (href.includes('#')) {
          score -= 50;
        }

        // Penalize completely unrelated paths
        if (/blog|news|article|case-study|case-studies|privacy|terms|cookie|portfolio/i.test(href)) {
          score -= 90;
        }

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
 * Calls Groq API (openai/gpt-oss-120b) to verify active QA job openings.
 * Enforces rate limiting, text trimming (<= 2000 chars), and max 25 links.
 */
async function verifyJobsWithGroq(companyName, careersUrl, text, links, runErrors = []) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    const msg = 'GROQ_API_KEY environment variable not set.';
    console.log(`  [Groq] ⚠️ ${msg} Skipping AI verification for ${companyName}.`);
    runErrors.push({ type: 'Configuration Error', target: companyName, message: msg });
    return [];
  }

  // Filter links for relevance (max 25 links)
  const relevantLinks = links
    .filter(l => /job|career|opening|position|apply|detail|view|req|recruit|qa|test|engineer|sdet/i.test(l.text + ' ' + l.href) || l.href.includes(new URL(careersUrl).hostname))
    .slice(0, MAX_LINKS_COUNT);

  const linksList = relevantLinks.map(l => `- [${l.text || 'Link'}](${l.href})`).join('\n');
  const focusedText = extractSnippetAroundQa(text, MAX_TEXT_CHARS);

  const prompt = `You are an expert technical recruiter analyzing a company's career page for QA / Test Engineering job vacancies.

Candidate Profile:
- Experienced QA / Software Test Engineer with 4 years and 4 months of relevant experience.
- Target roles: QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, Automation Engineer.
- Experience criteria: Target mid-to-senior level (accept 3–6 years or unstated experience).
- STRICT RULES:
  1. Identify ONLY active, currently open job vacancies for QA/testing roles.
  2. STRICTLY IGNORE company service descriptions, capabilities, software testing services offered to clients, testimonials, blog posts, or closed/expired roles.
  3. STRICTLY EXCLUDE fresher, intern, internship, trainee, junior, 0-2 years roles, or high-level 8+ years manager/director roles.
  4. For directJobUrl, find the exact clickable URL pointing to that specific job opening from the provided list of links. If the job is listed inline without its own URL, use "${careersUrl}".

Company: ${companyName}
Career Page: ${careersUrl}

Clickable Links on Career Page (Max 25):
${linksList || '(No separate job links detected)'}

Career Page Text Excerpt (~2000 chars around QA keywords):
${focusedText}

Respond ONLY with a valid JSON object in this exact format:
{
  "matchingJobs": [
    {
      "jobTitle": "Exact Job Title",
      "experienceRequired": "e.g. 3-5 years, 4+ years, or Not stated",
      "directJobUrl": "Direct URL or career page URL"
    }
  ]
}

If no active mid/senior QA vacancies are found, return {"matchingJobs": []}.`;

  try {
    return await callGroqWithRateLimit(async () => {
      const groq = new Groq({ apiKey });
      const completion = await groq.chat.completions.create({
        model: GROQ_MODEL,
        messages: [
          {
            role: 'system',
            content: 'You are a strict technical recruiting assistant. Respond only with valid JSON containing the matchingJobs array.'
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
        runErrors.push({ type: 'JSON Parse Error', target: companyName, message: msg });
        return [];
      }
      return Array.isArray(parsed.matchingJobs) ? parsed.matchingJobs : [];
    });
  } catch (err) {
    const errMsg = err.message ? err.message.split('\n')[0] : String(err);
    console.error(`  [Groq Error] ${companyName}:`, errMsg);
    runErrors.push({ type: 'Groq API Error', target: companyName, message: errMsg });
    return [];
  }
}

/**
 * Scans a single company:
 * 1. Strict Career Page only: finds career page. If none, skips completely.
 * 2. Extracts text and links from career page and iframes.
 * 3. Pre-filters with regex: only calls Groq if QA/testing keywords appear.
 * 4. Groq verifies and extracts exact job vacancies, experience, and direct links.
 */
async function scanSingleCompany(context, comp, itemNum, total, workerId, runErrors = []) {
  if (!comp.url) {
    return [];
  }

  const page = await context.newPage();
  let careersUrl = null;
  let pageText = '';
  let pageLinks = [];

  try {
    // Step 1: Open homepage to locate Careers / Openings link or ATS iframe
    await page.goto(comp.url, {
      timeout: TIMEOUT_MS,
      waitUntil: 'domcontentloaded'
    });

    careersUrl = await findCareersUrl(page, comp.url);

    // Strict Career Page check: If no career page or job board found, skip completely!
    if (!careersUrl) {
      console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⏩ Skipped: ${comp.name} (No career page / job board found)`);
      return [];
    }

    console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🔍 Found Career Page: ${comp.name} -> ${careersUrl}`);

    // Step 2: Navigate to the Career page
    await page.goto(careersUrl, {
      timeout: TIMEOUT_MS,
      waitUntil: 'domcontentloaded'
    });
    // Wait 2 seconds for JS job boards / ATS iframes to render
    await page.waitForTimeout(2000);

    // Step 3: Extract visible text and links from career page and any iframes
    const extracted = await extractPageTextAndLinks(page);
    pageText = extracted.text;
    pageLinks = extracted.links;

  } catch (err) {
    // If navigation times out or fails, skip safely
    return [];
  } finally {
    try { await page.close(); } catch (e) {}
  }

  // Step 4: Pre-filter: Check if career page mentions QA/testing
  if (!QA_PREFILTER_REGEX.test(pageText)) {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⚪ No QA keywords on career page: ${comp.name}`);
    return [];
  }

  console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🤖 Pre-filter matched QA keywords! Verifying with Groq (${GROQ_MODEL}): ${comp.name}`);

  // Step 5: Groq Verification
  const confirmedJobs = await verifyJobsWithGroq(comp.name, careersUrl, pageText, pageLinks, runErrors);

  if (confirmedJobs.length > 0) {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🎯 GROQ CONFIRMED ${confirmedJobs.length} QA ROLE(S) for ${comp.name}:`);
    for (const job of confirmedJobs) {
      console.log(`     - ${job.jobTitle} (${job.experienceRequired}) -> ${job.directJobUrl}`);
    }
  } else {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] ❌ Groq rejected: No active mid/senior QA vacancies for ${comp.name}`);
  }

  // Format into final records
  return confirmedJobs.map(job => ({
    companyName: comp.name,
    jobTitle: job.jobTitle,
    experience: job.experienceRequired,
    directJobLink: job.directJobUrl
  }));
}

/**
 * Wraps scanSingleCompany in a hard 30-second timeout using Promise.race.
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
 * Generates clean Markdown report with Run Summary and Errors section.
 */
function generateOpenRolesMarkdown(targetConfig, confirmedOpenings, totalCompaniesScanned, runErrors = []) {
  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  const statusStr = runErrors.length === 0 ? 'Success' : `Completed with ${runErrors.length} Error(s)`;

  let md = `# ${targetConfig.title} QA Scanner - Confirmed Active QA Roles\n\n`;
  md += `### 📋 Run Summary\n`;
  md += `- **Last Run:** ${istDateString}\n`;
  md += `- **Status:** ${statusStr}\n`;
  md += `- **Total Checked:** ${totalCompaniesScanned} companies\n`;
  md += `- **Confirmed Openings:** ${confirmedOpenings.length}\n`;
  md += `- **AI Model:** Groq (\`${GROQ_MODEL}\`) (Targeting 4+ years / Mid-Senior QA: 3–6 years)\n\n`;
  md += `---\n\n`;

  md += `## 🎯 Active QA / Test Engineering Vacancies\n\n`;

  if (confirmedOpenings.length === 0) {
    md += `*No active mid/senior QA roles detected in this scan.*\n\n`;
  } else {
    md += `| # | Company Name | Job Title | Experience | Direct Job Link |\n`;
    md += `|---|---|---|---|---|\n`;
    confirmedOpenings.forEach((job, idx) => {
      const linkText = job.directJobLink.startsWith('http') ? `[Apply / View Role](${job.directJobLink})` : escapeMd(job.directJobLink);
      md += `| ${idx + 1} | **${escapeMd(job.companyName)}** | ${escapeMd(job.jobTitle)} | ${escapeMd(job.experience)} | ${linkText} |\n`;
    });
    md += `\n`;
  }

  // Include errors & warnings section if any occurred
  if (runErrors.length > 0) {
    md += formatErrorsMarkdown(runErrors);
  }

  md += `---\n*Report generated automatically by [infopark-qa-scanner](file:///d:/Project/infopark-qa-scanner). Only active, verified vacancies are listed.*\n`;

  return md;
}

/**
 * Determines target configuration from CLI arguments or environment variable.
 */
function resolveTargetConfig(explicitTarget = null) {
  if (explicitTarget && TARGET_CONFIGS[explicitTarget.toLowerCase()]) {
    return TARGET_CONFIGS[explicitTarget.toLowerCase()];
  }

  const args = process.argv.slice(2);
  for (const arg of args) {
    const lower = arg.toLowerCase().replace(/^-+/, '');
    if (TARGET_CONFIGS[lower]) {
      return TARGET_CONFIGS[lower];
    }
  }

  if (process.env.TARGET && TARGET_CONFIGS[process.env.TARGET.toLowerCase()]) {
    return TARGET_CONFIGS[process.env.TARGET.toLowerCase()];
  }

  console.log(`[Scanner] No target specified (infopark|technopark). Defaulting to 'infopark'.`);
  return TARGET_CONFIGS.infopark;
}

async function runScanner(targetArg = null, customLimit = null) {
  const targetConfig = resolveTargetConfig(targetArg);
  const companiesFile = targetConfig.companiesFile;
  const resultsFile = targetConfig.resultsFile;
  const reportFile = targetConfig.reportFile;

  if (!fs.existsSync(companiesFile)) {
    console.error(`Companies file not found at ${companiesFile}. Scrape the company list first.`);
    process.exit(1);
  }

  const allCompanies = JSON.parse(fs.readFileSync(companiesFile, 'utf8'));

  // Support CLI limit argument: e.g. node scanner.js infopark --limit 10
  const args = process.argv.slice(2);
  let limit = customLimit;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1 && args[limitIdx + 1]) {
    limit = parseInt(args[limitIdx + 1], 10);
  } else if (process.env.SCAN_LIMIT) {
    limit = parseInt(process.env.SCAN_LIMIT, 10);
  }

  const companies = limit ? allCompanies.slice(0, limit) : allCompanies;
  const total = companies.length;

  console.log(`\n======================================================`);
  console.log(`${targetConfig.title} QA Scanner - Groq AI Verified (Concurrency: ${CONCURRENCY})`);
  console.log(`Source File: ${path.basename(companiesFile)}`);
  console.log(`Scanning: ${total} companies (${limit ? 'Test run limit: ' + limit : 'Full list of ' + allCompanies.length})`);
  console.log(`AI Model: ${GROQ_MODEL} (Groq) | Filter: Mid-Senior QA (3–6 yrs)`);
  console.log(`Rate Limit: 3s delay between calls | Snippet: ~${MAX_TEXT_CHARS} chars`);
  console.log(`CSV Output: ${path.basename(resultsFile)}`);
  console.log(`Markdown Output: ${path.basename(reportFile)}`);
  console.log(`======================================================\n`);

  const startTime = Date.now();
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const allConfirmedJobs = [];
  const runErrors = [];
  let nextCompanyIndex = 0;
  let completedCount = 0;

  async function worker(workerId) {
    while (true) {
      const i = nextCompanyIndex++;
      if (i >= total) break;

      const comp = companies[i];
      const itemNum = i + 1;

      const jobs = await scanCompanyWithHardTimeout(browser, comp, itemNum, total, workerId, runErrors);
      if (jobs && jobs.length > 0) {
        allConfirmedJobs.push(...jobs);
      }

      completedCount++;
      console.log(`[${completedCount}/${total}] Done: ${comp.name} (${jobs.length} confirmed QA roles)`);
    }
  }

  const poolSize = Math.min(CONCURRENCY, total);
  await Promise.all(
    Array.from({ length: poolSize }, (_, idx) => worker(idx + 1))
  );

  await browser.close();

  const totalTimeSec = Math.round((Date.now() - startTime) / 1000);
  console.log(`\nScan completed in ${totalTimeSec} seconds (${(totalTimeSec / 60).toFixed(1)} minutes).`);
  console.log(`Total verified active QA openings found: ${allConfirmedJobs.length}`);
  console.log(`Total runtime errors recorded: ${runErrors.length}`);

  // 1. Overwrite CSV with ONLY confirmed active openings
  // Exact columns: Company Name, Job Title, Experience, Direct Job Link
  const csvHeader = 'Company Name,Job Title,Experience,Direct Job Link\n';
  const csvRows = allConfirmedJobs.map(job => [
    escapeCsv(job.companyName),
    escapeCsv(job.jobTitle),
    escapeCsv(job.experience),
    escapeCsv(job.directJobLink)
  ].join(',')).join('\n') + (allConfirmedJobs.length > 0 ? '\n' : '');

  fs.writeFileSync(resultsFile, csvHeader + csvRows, 'utf8');
  console.log(`Successfully written fresh results to: ${resultsFile} (${allConfirmedJobs.length} rows)`);

  // 2. Overwrite Markdown report with Run Summary and Errors & Warnings section
  const markdownReport = generateOpenRolesMarkdown(targetConfig, allConfirmedJobs, total, runErrors);
  fs.writeFileSync(reportFile, markdownReport, 'utf8');
  console.log(`Successfully generated report in: ${reportFile}`);

  return allConfirmedJobs;
}

if (require.main === module) {
  runScanner()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal scanner error:', err);
      process.exit(1);
    });
}

module.exports = { runScanner, verifyJobsWithGroq, TARGET_CONFIGS, resolveTargetConfig, extractSnippetAroundQa, formatErrorsMarkdown };
