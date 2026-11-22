const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const COMPANIES_FILE = path.join(__dirname, 'companies.json');
const RESULTS_FILE = path.join(__dirname, 'results.csv');
const REPORT_FILE = path.join(__dirname, 'OPEN_ROLES.md');

const CONCURRENCY = 5;
const TIMEOUT_MS = 15000;
const COMPANY_HARD_TIMEOUT_MS = 30000;

// Targeted QA and testing role patterns as requested by user
const QA_ROLE_PATTERNS = [
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+|Staff\s+|Principal\s+)?Quality\s+Analyst\b/i, name: 'Quality Analyst' },
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+|Staff\s+|Principal\s+)?QA\s+Engineer\b/i, name: 'QA Engineer' },
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+|Staff\s+|Principal\s+)?Software\s+Tester\b/i, name: 'Software Tester' },
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+|Staff\s+|Principal\s+)?(?:Software\s+)?Test\s+Engineer\b/i, name: 'Test Engineer' },
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+|Staff\s+|Principal\s+)?(?:QA\s+)?Automation\s+Engineer\b/i, name: 'Automation Engineer' },
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+)?SDET\b/i, name: 'SDET' },
  { regex: /\bSelenium\b/i, name: 'Selenium' },
  { regex: /\bPlaywright\b/i, name: 'Playwright' },
  { regex: /\bQuality\s+Assurance\s+(?:Engineer|Analyst|Specialist|Tester|Lead|Architect)\b/i, name: 'Quality Assurance Engineer' },
  { regex: /\b(?:Senior\s+|Sr\.?\s+|Lead\s+|Manual\s+|Automation\s+)?QA\s+(?:Specialist|Lead|Tester|Analyst|Architect)\b/i, name: 'QA Specialist' },
  { regex: /(?<![A-Za-z&/])QA(?![A-Za-z&/])/i, name: 'QA' }
];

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
 * Extracts visible text from main frame and any embedded iframes (e.g. Zoho, Keka, Darwinbox).
 */
async function extractAllFramesText(page) {
  const textChunks = [];

  try {
    const mainText = await page.evaluate(() => (document.body ? document.body.innerText : ''));
    if (mainText && mainText.trim()) {
      textChunks.push(mainText.trim());
    }
  } catch (err) {}

  try {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
        const frameText = await frame.evaluate(() => (document.body ? document.body.innerText : ''));
        if (frameText && frameText.trim().length > 10) {
          textChunks.push(`[Iframe: ${frame.url()}]\n` + frameText.trim());
        }
      } catch (err) {}
    }
  } catch (err) {}

  return textChunks.join('\n\n');
}

/**
 * Extracts email addresses from text and HTML.
 */
function extractEmails(text, html = '') {
  const combined = (text || '') + ' ' + (html || '');
  const emailRegex = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/gi;
  const matches = combined.match(emailRegex) || [];

  const cleanEmails = new Set();
  for (let email of matches) {
    email = email.replace(/[.,;:)]+$/, '').toLowerCase();
    // Fix sentence words accidentally attached to TLD (e.g. hr@company.com.We -> hr@company.com)
    email = email.replace(/\.(com|org|net|in|io|ai|co|ae|tech|agency|info|biz)\.[a-z]+$/i, '.$1');
    // Discard static media files matching regex
    if (/\.(png|jpg|jpeg|gif|webp|svg|css|js|woff|woff2)$/i.test(email)) continue;
    cleanEmails.add(email);
  }

  const allEmails = Array.from(cleanEmails);
  const hrEmails = allEmails.filter(e =>
    /^(?:hr|careers?|jobs?|talent|recruitment|people|hiring)/i.test(e)
  );

  return {
    allEmails,
    hrEmails,
    primaryHrEmail: hrEmails[0] || null
  };
}

/**
 * Determines whether a snippet clearly indicates a junior/fresher role (under 3 years).
 * Skips roles such as fresher, intern, trainee, junior, 0-1, 0-2, 1-2, 1-3, 2 years,
 * unless it also mentions 3+, 4+, 5+, or senior.
 */
function isJuniorRole(snippet) {
  const text = snippet.toLowerCase();

  // Override: unless it also mentions 3+, 4+, 5+, or senior
  const hasSeniorOrMid = /\b(?:senior|sr\.?|lead|principal|3\+|4\+|5\+|6\+|[3-6]\s*(?:-|–|to)\s*[4-9])\b/i.test(text);
  if (hasSeniorOrMid) {
    return false;
  }

  // 1. Junior keywords: fresher, intern, internship, trainee, junior, jr., entry level
  const juniorKeywords = /\b(?:fresher|intern|internship|trainee|junior|jr\.?|entry\s*level)\b/i;
  if (juniorKeywords.test(text)) {
    return true;
  }

  // 2. Junior year ranges: 0-1, 0-2, 1-2, 1-3, 0 to 2, 1 to 2, 0 to 1, 1 to 3
  const juniorRanges = /\b(?:0\s*(?:-|–|to)\s*[12]|1\s*(?:-|–|to)\s*[23])\s*(?:years?|yrs?|yr)?\b/i;
  if (juniorRanges.test(text)) {
    return true;
  }

  // 3. Single year indicators: 2 years, 1 year, 0 years, 1+ year, 2+ years, 2 yrs
  const juniorSingleYears = /\b(?:[012]\+?\s*(?:years?|yrs?|yr)|2\s*years?)\b/i;
  if (juniorSingleYears.test(text)) {
    return true;
  }

  // 4. Raw range notation (e.g. "0-2" or "1-2" or "1-3" in a table)
  const rawRange = /\b(?:0\s*[-–]\s*[12]|1\s*[-–]\s*[23])\b/;
  if (rawRange.test(text)) {
    return true;
  }

  return false;
}

/**
 * Evaluates experience requirement around the matched QA role context.
 * Focuses on mid-to-senior level (3–6+ years).
 */
function evaluateExperience(contextText, matchedWord) {
  // Check for explicit range, e.g. 3-6 years, 4 to 6 yrs, 3 - 5 years
  const rangeMatch = contextText.match(/(\d+)\s*(?:-|–|to)\s*(\d+)\s*(?:years?|yrs?)/i);
  if (rangeMatch) {
    const min = parseInt(rangeMatch[1], 10);
    const max = parseInt(rangeMatch[2], 10);
    if ((min >= 3 && min <= 6) || (min < 3 && max >= 4)) {
      return { suitable: true, label: `Suitable: ${min}-${max} yrs` };
    }
    if (min > 6) {
      return { suitable: true, label: `Lead (${min}-${max} yrs)` };
    }
  }

  // Check for X+ years
  const plusMatch = contextText.match(/(\d+)\+?\s*(?:years?|yrs?)(?:\s*(?:of\s*)?exp)?/i);
  if (plusMatch) {
    const yrs = parseInt(plusMatch[1], 10);
    if (yrs >= 3 && yrs <= 6) {
      return { suitable: true, label: `Suitable: ${yrs}+ yrs` };
    }
    if (yrs > 6) {
      return { suitable: true, label: `Lead (${yrs}+ yrs)` };
    }
  }

  // Check seniority keywords
  if (/\b(?:senior|sr\.?|mid-senior|mid\s*level|intermediate)\b/i.test(contextText) || /\b(?:senior|sr\.?)\b/i.test(matchedWord)) {
    return { suitable: true, label: 'Suitable: Mid-Senior level' };
  }
  if (/\b(?:lead|principal|architect|director|head\s+of)\b/i.test(contextText)) {
    return { suitable: true, label: 'Lead / Principal' };
  }

  return { suitable: null, label: null };
}

/**
 * Searches for QA roles, filters out junior roles, and extracts ~200-character snippets.
 */
function searchQARoles(textToSearch) {
  const validMatches = [];

  for (const { regex, name } of QA_ROLE_PATTERNS) {
    const r = new RegExp(regex.source, 'gi');
    let m;
    while ((m = r.exec(textToSearch)) !== null) {
      const matchIndex = m.index;
      const matchLength = m[0].length;
      const matchWord = m[0].trim();

      // Skip false positives like FAQs, general Q&A
      if (/faq|q&a/i.test(matchWord)) continue;

      // Extract ~200-character snippet around match (approx 30 chars before, 150 chars after)
      const start = Math.max(0, matchIndex - 30);
      const end = Math.min(textToSearch.length, matchIndex + matchLength + 150);
      let snippet = textToSearch.slice(start, end).replace(/\s+/g, ' ').trim();
      if (start > 0) snippet = '...' + snippet;
      if (end < textToSearch.length) snippet = snippet + '...';

      // Inspect snippet and skip if junior / fresher (under 3 years)
      if (isJuniorRole(snippet)) {
        continue;
      }

      // Wider window for experience analysis (~300 characters)
      const expStart = Math.max(0, matchIndex - 80);
      const expEnd = Math.min(textToSearch.length, matchIndex + matchLength + 200);
      const expContext = textToSearch.slice(expStart, expEnd);

      const exp = evaluateExperience(expContext, matchWord);

      let status = 'Active QA Role Found';
      if (exp.label) {
        status = `Active QA Role (${exp.label})`;
      }

      validMatches.push({
        name,
        matchWord,
        snippet,
        status,
        suitable: exp.suitable
      });

      break; // One match per pattern is sufficient
    }
  }

  // Prioritize explicitly suitable mid/senior roles
  validMatches.sort((a, b) => {
    if (a.suitable === true && b.suitable !== true) return -1;
    if (b.suitable === true && a.suitable !== true) return 1;
    return 0;
  });

  return validMatches;
}

/**
 * Finds candidate careers/jobs links on a loaded page.
 */
async function findCareerLinks(page, originUrl) {
  try {
    return await page.evaluate((currentOrigin) => {
      const anchors = Array.from(document.querySelectorAll('a'));
      const candidates = [];

      for (const a of anchors) {
        const text = (a.innerText || '').trim();
        const href = a.href || '';
        if (!href || href.startsWith('javascript:') || href === currentOrigin || href === currentOrigin + '/') continue;

        let score = 0;

        // Dedicated job portals get significant boost
        if (/\b(?:careers?|jobs?)\.[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/i.test(href)) {
          score += 120;
        }
        if (/zohorecruit|keka|darwinbox|lever\.co|greenhouse\.io|workable\.com/i.test(href)) {
          score += 150;
        }

        // Text-based scoring
        if (/^(?:careers?|jobs?|current openings|open positions|view openings|join us|work with us)$/i.test(text)) {
          score += 100;
        } else if (/\b(?:careers?|jobs?|openings?|join\s*us|work\s*with\s*us|we(?:'re| are) hiring|now hiring)\b/i.test(text)) {
          score += 60;
        }

        // Href-based scoring
        if (/\/(?:careers?|jobs?|current-openings|open-positions|join-us|work-with-us|join-our-team|join-with-us)\/?$/i.test(href)) {
          score += 80;
        } else if (/\b(?:careers?|jobs?|openings?|join-us|work-with-us|vacancies|job-openings)\b/i.test(href)) {
          score += 40;
        }

        // Penalize same-page hash anchors (e.g. #career) if external/full URLs exist
        if (href.includes('#')) {
          score -= 50;
        }

        // Penalize irrelevant paths
        if (/blog|news|article|case-study|case-studies|privacy|terms|cookie/i.test(href)) {
          score -= 80;
        }

        if (score > 0) {
          candidates.push({ text, href, score });
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      return candidates;
    }, originUrl);
  } catch (err) {
    return [];
  }
}

/**
 * Scans a single company within an isolated page.
 */
async function scanSingleCompany(context, comp, itemNum, total, workerId) {
  let record = {
    companyName: comp.name,
    website: comp.url || '',
    qaStatus: '',
    matchedSnippet: '',
    applyContact: ''
  };

  if (!comp.url) {
    record.qaStatus = 'Website Inaccessible / Timeout';
    return record;
  }

  const page = await context.newPage();
  let isAccessible = false;
  let homepageEmails = { allEmails: [], hrEmails: [], primaryHrEmail: null };
  let careersUrl = null;
  let careerPageText = '';
  let hpText = '';

  try {
    // Step 1: Open official website
    await page.goto(comp.url, {
      timeout: TIMEOUT_MS,
      waitUntil: 'domcontentloaded'
    });

    isAccessible = true;

    // Extract text and emails from homepage
    hpText = await extractAllFramesText(page);
    let hpHtml = '';
    try {
      hpHtml = await page.evaluate(() => (document.documentElement ? document.documentElement.outerHTML : ''));
    } catch (e) {}

    homepageEmails = extractEmails(hpText, hpHtml);

    // Search for careers / jobs link
    const careerCandidates = await findCareerLinks(page, comp.url);
    if (careerCandidates.length > 0) {
      careersUrl = careerCandidates[0].href;
    }

    // Step 2: Navigate to Careers page if found
    if (careersUrl) {
      try {
        await page.goto(careersUrl, {
          timeout: TIMEOUT_MS,
          waitUntil: 'domcontentloaded'
        });
        // Wait 2 seconds for JS job boards / iframes to render
        await page.waitForTimeout(2000);

        careerPageText = await extractAllFramesText(page);
        let cpHtml = '';
        try {
          cpHtml = await page.evaluate(() => (document.documentElement ? document.documentElement.outerHTML : ''));
        } catch (e) {}

        const careerEmails = extractEmails(careerPageText, cpHtml);
        if (careerEmails.primaryHrEmail) {
          homepageEmails.primaryHrEmail = careerEmails.primaryHrEmail;
        }
        homepageEmails.allEmails = Array.from(new Set([...homepageEmails.allEmails, ...careerEmails.allEmails]));
        homepageEmails.hrEmails = Array.from(new Set([...homepageEmails.hrEmails, ...careerEmails.hrEmails]));
      } catch (cErr) {
        careerPageText = '';
      }
    }
  } catch (err) {
    isAccessible = false;
  } finally {
    try { await page.close(); } catch (e) {}
  }

  // Step 3: Determine QA Status, Snippet, and Apply Email/Link
  if (!isAccessible) {
    record.qaStatus = 'Website Inaccessible / Timeout';
  } else {
    // Prioritize searching the careers page; if no careers page was found/loaded, search homepage
    const textToSearch = careerPageText && careerPageText.trim().length > 50 ? careerPageText : hpText;
    const qaMatches = searchQARoles(textToSearch);

    // Formulate Apply Contact
    const contactUrl = careersUrl || comp.url;
    const hrEmail = homepageEmails.primaryHrEmail;

    if (hrEmail && contactUrl) {
      record.applyContact = `${hrEmail} | ${contactUrl}`;
    } else {
      record.applyContact = hrEmail || contactUrl || '';
    }

    if (qaMatches.length > 0) {
      const match = qaMatches[0];
      record.matchedSnippet = match.snippet;
      record.qaStatus = match.status;
    } else if (homepageEmails.primaryHrEmail) {
      record.qaStatus = 'No active QA role (Open application available)';
    } else {
      record.qaStatus = 'No active QA role';
    }
  }

  return record;
}

/**
 * Wraps scanSingleCompany in a hard 30-second timeout using Promise.race.
 * Force-closes context if timeout fires.
 */
async function scanCompanyWithHardTimeout(browser, comp, itemNum, total, workerId) {
  let context = null;
  let timer = null;

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(async () => {
      console.log(`[Worker ${workerId}] [${itemNum}/${total}] ⚠️ Hard 30s Timeout exceeded on: ${comp.name}`);
      if (context) {
        try { await context.close(); } catch (e) {}
      }
      resolve({
        companyName: comp.name,
        website: comp.url || '',
        qaStatus: 'Website Inaccessible / Timeout',
        matchedSnippet: '',
        applyContact: ''
      });
    }, COMPANY_HARD_TIMEOUT_MS);
  });

  const scanPromise = (async () => {
    try {
      context = await browser.newContext({
        ignoreHTTPSErrors: true,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
      });
      const record = await scanSingleCompany(context, comp, itemNum, total, workerId);
      return record;
    } catch (err) {
      return {
        companyName: comp.name,
        website: comp.url || '',
        qaStatus: 'Website Inaccessible / Timeout',
        matchedSnippet: '',
        applyContact: ''
      };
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
 * Generates clean OPEN_ROLES.md report.
 */
function generateOpenRolesMarkdown(allResults) {
  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  const activeRoles = allResults.filter(r => r.qaStatus.startsWith('Active QA Role'));
  const openApplications = allResults.filter(r => r.qaStatus === 'No active QA role (Open application available)');
  const noRoles = allResults.filter(r => r.qaStatus === 'No active QA role');
  const inaccessible = allResults.filter(r => r.qaStatus === 'Website Inaccessible / Timeout');

  let md = `# Infopark QA Scanner - Open Roles Report\n\n`;
  md += `> **Last Scan:** ${istDateString}  \n`;
  md += `> **Total Companies Scanned:** ${allResults.length}  \n`;
  md += `> **Active Mid/Senior QA Roles:** ${activeRoles.length}  \n`;
  md += `> **Open Applications (HR Email Found):** ${openApplications.length}  \n`;
  md += `> **No Active Role:** ${noRoles.length} | **Inaccessible / Timed Out:** ${inaccessible.length}\n\n`;

  md += `## 🎯 Active QA Roles (Mid / Senior Level: 3–6+ Years)\n\n`;
  if (activeRoles.length === 0) {
    md += `*No active mid/senior QA roles detected in this scan.*\n\n`;
  } else {
    md += `| # | Company Name | QA Status / Experience | Matched Snippet | Apply Link / Email |\n`;
    md += `|---|---|---|---|---|\n`;
    activeRoles.forEach((r, idx) => {
      const compLink = r.website ? `[${escapeMd(r.companyName)}](${r.website})` : escapeMd(r.companyName);
      const snippet = escapeMd(r.matchedSnippet);

      let contactMd = '';
      if (r.applyContact.includes('|')) {
        const [email, link] = r.applyContact.split('|').map(s => s.trim());
        contactMd = `[\`${email}\`](mailto:${email})<br>[Careers Link](${link})`;
      } else if (r.applyContact.startsWith('http')) {
        contactMd = `[Careers Link](${r.applyContact})`;
      } else if (r.applyContact.includes('@')) {
        contactMd = `[\`${r.applyContact}\`](mailto:${r.applyContact})`;
      } else {
        contactMd = escapeMd(r.applyContact);
      }

      md += `| ${idx + 1} | ${compLink} | **${escapeMd(r.qaStatus)}** | ${snippet} | ${contactMd} |\n`;
    });
    md += `\n`;
  }

  md += `## 📬 No Active QA Role (Open Application Available)\n\n`;
  md += `These companies do not currently list an active mid/senior QA opening, but direct HR/recruitment email addresses were discovered for open or unsolicited applications:\n\n`;

  if (openApplications.length === 0) {
    md += `*No open application HR emails found.*\n\n`;
  } else {
    md += `| # | Company Name | HR / Careers Email | Careers / Official Website |\n`;
    md += `|---|---|---|---|\n`;
    openApplications.forEach((r, idx) => {
      const compLink = r.website ? `[${escapeMd(r.companyName)}](${r.website})` : escapeMd(r.companyName);
      let email = '';
      let link = r.website || '';
      if (r.applyContact.includes('|')) {
        const parts = r.applyContact.split('|').map(s => s.trim());
        email = parts[0];
        link = parts[1] || link;
      } else if (r.applyContact.includes('@')) {
        email = r.applyContact;
      }

      const emailMd = email ? `[\`${email}\`](mailto:${email})` : 'N/A';
      const linkMd = link ? `[Link](${link})` : 'N/A';

      md += `| ${idx + 1} | ${compLink} | ${emailMd} | ${linkMd} |\n`;
    });
    md += `\n`;
  }

  md += `---\n*Report generated automatically by [infopark-qa-scanner](file:///d:/Project/infopark-qa-scanner).*\n`;

  return md;
}

async function runScanner(customLimit = null) {
  if (!fs.existsSync(COMPANIES_FILE)) {
    console.error(`Companies file not found at ${COMPANIES_FILE}. Run getCompanies.js first.`);
    process.exit(1);
  }

  const allCompanies = JSON.parse(fs.readFileSync(COMPANIES_FILE, 'utf8'));

  // Support CLI limit argument: e.g. node scanner.js --limit 5
  const args = process.argv.slice(2);
  let limit = customLimit;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1 && args[limitIdx + 1]) {
    limit = parseInt(args[limitIdx + 1], 10);
  } else if (args[0] && !isNaN(parseInt(args[0], 10))) {
    limit = parseInt(args[0], 10);
  } else if (process.env.SCAN_LIMIT) {
    limit = parseInt(process.env.SCAN_LIMIT, 10);
  }

  const companies = limit ? allCompanies.slice(0, limit) : allCompanies;
  const total = companies.length;

  console.log(`\n======================================================`);
  console.log(`Infopark QA Scanner (Concurrency: ${CONCURRENCY}, Hard Timeout: ${COMPANY_HARD_TIMEOUT_MS / 1000}s)`);
  console.log(`Scanning ${total} companies (${limit ? 'Test run limit: ' + limit : 'Full list of ' + allCompanies.length})`);
  console.log(`======================================================\n`);

  const startTime = Date.now();
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const allResults = new Array(total);
  let nextCompanyIndex = 0;
  let completedCount = 0;

  async function worker(workerId) {
    while (true) {
      const i = nextCompanyIndex++;
      if (i >= total) break;

      const comp = companies[i];
      const itemNum = i + 1;

      const record = await scanCompanyWithHardTimeout(browser, comp, itemNum, total, workerId);
      allResults[i] = record;

      completedCount++;
      console.log(`[${completedCount}/${total}] Done: ${comp.name} -> ${record.qaStatus}`);
    }
  }

  // Run concurrency pool of workers (up to concurrency or total companies)
  const poolSize = Math.min(CONCURRENCY, total);
  await Promise.all(
    Array.from({ length: poolSize }, (_, idx) => worker(idx + 1))
  );

  await browser.close();

  const totalTimeSec = Math.round((Date.now() - startTime) / 1000);
  console.log(`\nScan completed in ${totalTimeSec} seconds (${(totalTimeSec / 60).toFixed(1)} minutes).`);

  // 1. Overwrite results.csv fresh (no duplicate rows)
  const csvHeader = 'Company Name,Website,QA Opening Status,Matched Snippet,Apply Email / Link\n';
  const csvRows = allResults.map(record => [
    escapeCsv(record.companyName),
    escapeCsv(record.website),
    escapeCsv(record.qaStatus),
    escapeCsv(record.matchedSnippet),
    escapeCsv(record.applyContact)
  ].join(',')).join('\n') + '\n';

  fs.writeFileSync(RESULTS_FILE, csvHeader + csvRows, 'utf8');
  console.log(`Successfully overwritten fresh results in: ${RESULTS_FILE}`);

  // 2. Generate OPEN_ROLES.md
  const markdownReport = generateOpenRolesMarkdown(allResults);
  fs.writeFileSync(REPORT_FILE, markdownReport, 'utf8');
  console.log(`Successfully generated report in: ${REPORT_FILE}`);

  // Summary Report
  console.log(`\n======================================================`);
  console.log(`Summary Report (${total} companies scanned)`);
  console.log(`======================================================`);
  const statusCounts = {};
  for (const r of allResults) {
    statusCounts[r.qaStatus] = (statusCounts[r.qaStatus] || 0) + 1;
  }
  for (const [st, count] of Object.entries(statusCounts)) {
    console.log(`- ${st}: ${count}`);
  }
  console.log(`======================================================\n`);

  return allResults;
}

if (require.main === module) {
  runScanner()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal scanner error:', err);
      process.exit(1);
    });
}

module.exports = { runScanner, generateOpenRolesMarkdown, isJuniorRole };
