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
const GROQ_CALL_DELAY_MS = 3000; // 3-second delay between calls to stay under free-tier TPM limit
const MAX_TEXT_CHARS = 4500;      // Increased to 4,500 characters prioritizing experience & qualifications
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
 * Extracts up to maxChars prioritizing sections containing words like
 * "experience", "years", "yrs", "requirements", "qualifications", and "skills".
 */
function extractRelevantJdText(fullText, maxChars = MAX_TEXT_CHARS) {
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
 * Calls Groq API (openai/gpt-oss-120b) to verify active QA job openings,
 * extracting exact experienceText, minYears, and maxYears.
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
  const focusedText = extractRelevantJdText(text, MAX_TEXT_CHARS);

  const prompt = `You are an expert technical recruiter analyzing a company's career page for QA / Test Engineering job vacancies.

Candidate Profile:
- Experienced QA / Software Test Engineer with 4 years and 5 months of relevant experience.
- Target roles: QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, Automation Engineer.

CRITICAL INSTRUCTIONS:
1. Identify ONLY active, currently open job vacancies for QA/testing roles.
2. STRICTLY IGNORE company service descriptions, capabilities, software testing services offered to clients, testimonials, blog posts, or closed/expired roles.
3. For directJobUrl, find the exact clickable URL pointing to that specific job opening from the provided list of links. If the job is listed inline without its own URL, use "${careersUrl}".
4. EXPERIENCE PARSING (VERY IMPORTANT):
   - Scan the entire JD text carefully for any experience requirements before returning "Not specified".
   - Look for terms like "3-5 years", "4+ yrs", "2 to 6 years of experience", "min 4 years", etc.
   - Extract:
     * experienceText: exact snippet from the JD (e.g. "4-7 years", "3+ yrs", "2-8 years", "5+ years", or "Not specified")
     * minYears: numeric lower bound (e.g. 4 for "4-7 years", 3 for "3+ yrs", 0 for "Fresher", or null if unstated)
     * maxYears: numeric upper bound (e.g. 7 for "4-7 years", null for "3+ yrs", or null if unstated)

Company: ${companyName}
Career Page: ${careersUrl}

Clickable Links on Career Page (Max 25):
${linksList || '(No separate job links detected)'}

Career Page Text Excerpt (~4,500 chars focused on requirements & qualifications):
${focusedText}

Respond ONLY with a valid JSON object in this exact format:
{
  "matchingJobs": [
    {
      "jobTitle": "Exact Job Title",
      "experienceText": "Exact text from JD or 'Not specified'",
      "minYears": 4,
      "maxYears": 7,
      "directJobUrl": "Direct URL or career page URL"
    }
  ]
}

If no active QA vacancies are found, return {"matchingJobs": []}.`;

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

      const rawJobs = Array.isArray(parsed.matchingJobs) ? parsed.matchingJobs : [];

      // Enforce strict JavaScript experience filter for 4 years 5 months
      const filteredJobs = [];
      for (const job of rawJobs) {
        const normalizedJob = {
          jobTitle: job.jobTitle || 'QA Role',
          experienceText: job.experienceText || 'Not specified',
          minYears: typeof job.minYears === 'number' ? job.minYears : null,
          maxYears: typeof job.maxYears === 'number' ? job.maxYears : null,
          directJobUrl: job.directJobUrl || careersUrl
        };

        if (isExperienceMatch(normalizedJob)) {
          filteredJobs.push(normalizedJob);
        } else {
          console.log(`  [Filter] ⚪ Excluded by experience filter: ${companyName} - ${normalizedJob.jobTitle} (${normalizedJob.experienceText}, min: ${normalizedJob.minYears}, max: ${normalizedJob.maxYears})`);
        }
      }

      return filteredJobs;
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
 * 3. If a direct QA job link exists and experience is not visible, navigates to read full JD text.
 * 4. Pre-filters with regex: only calls Groq if QA/testing keywords appear.
 * 5. Groq extracts roles + exact experience, then JS applies strict 4y 5m experience filter.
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

    // Step 4: Deeper JD Extraction:
    // If experience is not clearly visible on the listing page and there is a direct QA job link, open it
    const hasExplicitExperience = /\b\d+\s*(?:[-–to]+|\+)?\s*\d*\s*(?:years?|yrs?)\b/i.test(pageText);
    if (!hasExplicitExperience && QA_PREFILTER_REGEX.test(pageText) && pageLinks.length > 0) {
      const directQaLink = pageLinks.find(l =>
        QA_PREFILTER_REGEX.test(l.text) &&
        l.href !== careersUrl &&
        !l.href.endsWith('#')
      );

      if (directQaLink && directQaLink.href) {
        try {
          console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🔎 Opening direct QA job page to read full JD: ${directQaLink.href}`);
          await page.goto(directQaLink.href, { timeout: 8000, waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(1000);
          const detailData = await extractPageTextAndLinks(page);
          if (detailData.text && detailData.text.length > 50) {
            pageText += '\n\n[Full Job Description from Direct Job Page]:\n' + detailData.text;
          }
        } catch (detailErr) {
          // If direct job link fails or times out, proceed with existing pageText
        }
      }
    }

  } catch (err) {
    // If navigation times out or fails, skip safely
    return [];
  } finally {
    try { await page.close(); } catch (e) {}
  }

  // Step 5: Pre-filter: Check if career page mentions QA/testing
  if (!QA_PREFILTER_REGEX.test(pageText)) {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⚪ No QA keywords on career page: ${comp.name}`);
    return [];
  }

  console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🤖 Pre-filter matched QA keywords! Verifying with Groq (${GROQ_MODEL}): ${comp.name}`);

  // Step 6: Groq Verification & JS Strict 4y 5m Experience Filter
  const confirmedJobs = await verifyJobsWithGroq(comp.name, careersUrl, pageText, pageLinks, runErrors);

  if (confirmedJobs.length > 0) {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] 🎯 ACCEPTED ${confirmedJobs.length} QA ROLE(S) (4y 5m match) for ${comp.name}:`);
    for (const job of confirmedJobs) {
      console.log(`     - ${job.jobTitle} (${job.experienceText}) -> ${job.directJobUrl}`);
    }
  } else {
    console.log(`[Worker ${workerId}] [${itemNum}/${total}] ❌ No roles matched 4y 5m experience criteria for ${comp.name}`);
  }

  // Format into final records
  return confirmedJobs.map(job => ({
    companyName: comp.name,
    jobTitle: job.jobTitle,
    experience: job.experienceText || 'Not specified',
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
  md += `- **AI Model:** Groq (\`${GROQ_MODEL}\`) (Strict filter for 4y 5m experience)\n\n`;
  md += `---\n\n`;

  md += `## 🎯 Active QA / Test Engineering Vacancies\n\n`;

  if (confirmedOpenings.length === 0) {
    md += `*No active QA roles matching 4y 5m experience detected in this scan.*\n\n`;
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
  console.log(`AI Model: ${GROQ_MODEL} (Groq) | Filter: 4 Years 5 Months Experience`);
  console.log(`Rate Limit: 3s delay between calls | JD Excerpt: ~${MAX_TEXT_CHARS} chars`);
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

module.exports = {
  runScanner,
  verifyJobsWithGroq,
  TARGET_CONFIGS,
  resolveTargetConfig,
  extractRelevantJdText,
  isExperienceMatch,
  formatErrorsMarkdown
};
