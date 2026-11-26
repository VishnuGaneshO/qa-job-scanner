const fs = require('fs');
const path = require('path');
const Groq = require('groq-sdk');

const CSV_FILE = path.join(__dirname, 'kerala_discovered_qa_jobs.csv');
const REPORT_FILE = path.join(__dirname, 'KERALA_DISCOVERED_ROLES.md');

const TAVILY_API_URL = 'https://api.tavily.com/search';
const GROQ_MODEL = 'llama-3.3-70b-versatile';
const GROQ_CALL_DELAY_MS = 3000; // 3-second delay between Groq calls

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
 * Calls Tavily Search API with the given query.
 */
async function searchTavily(apiKey, query) {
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
        exclude_domains: EXCLUDE_DOMAINS
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`  [Tavily Error] HTTP ${response.status}: ${errText.slice(0, 200)}`);
      return [];
    }

    const data = await response.json();
    return Array.isArray(data.results) ? data.results : [];
  } catch (err) {
    console.error(`  [Tavily Fetch Error] Query "${query}":`, err.message);
    return [];
  }
}

/**
 * Uses Groq (llama-3.3-70b-versatile) to verify whether a candidate search result
 * is a genuine, active Mid/Senior QA opening in Kerala.
 */
async function verifyCandidateWithGroq(groq, candidate, itemNum, total) {
  await rateLimitGroq();

  const prompt = `You are an expert technical recruiter analyzing web search results to identify genuine, currently active QA / Test Engineering job vacancies in Kerala, India (Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, or Remote Kerala/India).

Candidate Profile:
- Experienced QA / Software Test Engineer with 4 years and 4 months of relevant experience.
- Target roles: QA, Quality Analyst, Senior Quality Analyst, Software Tester, Test Engineer, QA Engineer, SDET, Automation Engineer.
- Experience criteria: Target mid-to-senior level (accept 3–6 years or unstated experience).

STRICT RULES:
1. Identify ONLY active, currently open job vacancies for QA/testing roles.
2. STRICTLY IGNORE blog posts, articles, company software testing service pages, marketing pages, testimonials, course/training academy offerings, resumes, or expired/closed listings.
3. STRICTLY EXCLUDE fresher, intern, trainee, junior, 0-2 years roles, or high-level 8+ years manager/director roles.
4. Location must be Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kerala, or Remote (India/Kerala). Exclude roles based solely in other cities (like Bangalore, Chennai, Hyderabad, Pune, etc.) unless specifically remote.
5. If valid, extract company name, job title, location, experience required, and the direct job link.

Web Search Result to Analyze:
Title: ${candidate.title || ''}
URL: ${candidate.url || ''}
Content Snippet: ${candidate.content || ''}

Respond ONLY with a valid JSON object in one of two formats:

If a matching active mid/senior QA opening is verified:
{
  "isMatch": true,
  "companyName": "Company Name",
  "jobTitle": "Exact Job Title",
  "location": "Kochi / Trivandrum / Kerala / Remote",
  "experienceRequired": "e.g. 3-5 years, 4+ years, or Not stated",
  "directJobUrl": "${candidate.url}"
}

If NOT an active mid/senior QA opening:
{
  "isMatch": false,
  "reason": "Brief reason (e.g. blog post / training institute / fresher role / location outside Kerala)"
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
    const parsed = JSON.parse(responseText);

    if (parsed.isMatch && parsed.jobTitle) {
      console.log(`[${itemNum}/${total}] 🎯 GROQ CONFIRMED: ${parsed.companyName || 'Unknown'} - ${parsed.jobTitle} (${parsed.location || 'Kerala'})`);
      return {
        companyName: parsed.companyName || 'Unknown',
        jobTitle: parsed.jobTitle,
        location: parsed.location || 'Kerala',
        experienceRequired: parsed.experienceRequired || 'Not stated',
        directJobUrl: parsed.directJobUrl || candidate.url
      };
    } else {
      console.log(`[${itemNum}/${total}] ⚪ Groq rejected: ${candidate.title?.slice(0, 50)}... (${parsed.reason || 'No match'})`);
      return null;
    }
  } catch (err) {
    console.error(`[${itemNum}/${total}] ⚠️ Groq verification error for ${candidate.url}:`, err.message.split('\n')[0]);
    return null;
  }
}

/**
 * Generates clean KERALA_DISCOVERED_ROLES.md report.
 */
function generateMarkdownReport(verifiedOpenings, totalCandidates) {
  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  let md = `# Kerala Web Discovery - Confirmed QA / SDET Openings\n\n`;
  md += `> **Scope:** Independent IT Offices, SmartCity, Kazhakuttam & Standalone Companies (Kochi & Trivandrum)  \n`;
  md += `> **Last Scan:** ${istDateString}  \n`;
  md += `> **Search Engine:** Tavily Search API (Direct web & ATS index)  \n`;
  md += `> **Unique Candidates Evaluated:** ${totalCandidates}  \n`;
  md += `> **Confirmed Active QA Openings:** ${verifiedOpenings.length}  \n`;
  md += `> **AI Verification:** Powered by Groq (${GROQ_MODEL}) (Targeting 4+ years / Mid-Senior QA: 3–6 years)\n\n`;

  md += `## 🎯 Active QA / Test Engineering Vacancies\n\n`;

  if (verifiedOpenings.length === 0) {
    md += `*No active mid/senior QA roles detected in this discovery run.*\n\n`;
  } else {
    md += `| # | Company Name | Job Title | Location | Experience | Direct Job Link |\n`;
    md += `|---|---|---|---|---|---|\n`;
    verifiedOpenings.forEach((job, idx) => {
      const linkText = job.directJobUrl.startsWith('http') ? `[Apply / View Role](${job.directJobUrl})` : escapeMd(job.directJobUrl);
      md += `| ${idx + 1} | **${escapeMd(job.companyName)}** | ${escapeMd(job.jobTitle)} | ${escapeMd(job.location)} | ${escapeMd(job.experienceRequired)} | ${linkText} |\n`;
    });
    md += `\n`;
  }

  md += `---\n*Report generated automatically by [infopark-qa-scanner](file:///d:/Project/infopark-qa-scanner). Discovers roles outside Infopark & Technopark directories.*\n`;

  return md;
}

async function runKeralaJobDiscovery() {
  console.log('======================================================');
  console.log('Kerala QA Job Web Discovery Engine (Tavily + Groq)');
  console.log('Scope: Kochi & Trivandrum Non-Park / Standalone IT Offices');
  console.log(`AI Model: ${GROQ_MODEL} (Groq)`);
  console.log('======================================================\n');

  const tavilyApiKey = process.env.TAVILY_API_KEY;
  if (!tavilyApiKey) {
    console.error('⚠️ TAVILY_API_KEY environment variable not set. Aborting web discovery.');
    process.exit(1);
  }

  const groqApiKey = process.env.GROQ_API_KEY;
  if (!groqApiKey) {
    console.error('⚠️ GROQ_API_KEY environment variable not set. Aborting AI verification.');
    process.exit(1);
  }

  const groq = new Groq({ apiKey: groqApiKey });

  // Step 1: Run 4 Focused Tavily Searches
  console.log(`Running ${SEARCH_QUERIES.length} focused queries across Tavily API...\n`);
  const candidateUrlMap = new Map();

  for (let i = 0; i < SEARCH_QUERIES.length; i++) {
    const q = SEARCH_QUERIES[i];
    console.log(`[Query ${i + 1}/${SEARCH_QUERIES.length}] Searching: ${q}`);
    const results = await searchTavily(tavilyApiKey, q);
    console.log(`  -> Retrieved ${results.length} raw results.`);

    for (const r of results) {
      if (!r.url) continue;
      const cleanUrl = r.url.split('#')[0].trim();
      if (!candidateUrlMap.has(cleanUrl)) {
        candidateUrlMap.set(cleanUrl, {
          title: r.title || '',
          url: cleanUrl,
          content: r.content || ''
        });
      }
    }
  }

  const uniqueCandidates = Array.from(candidateUrlMap.values());
  console.log(`\nFound ${uniqueCandidates.length} unique candidate URLs after deduplication.\n`);

  if (uniqueCandidates.length === 0) {
    console.log('No candidates returned from search queries.');
    fs.writeFileSync(CSV_FILE, 'Company Name,Job Title,Location,Experience,Direct Job Link\n', 'utf8');
    fs.writeFileSync(REPORT_FILE, generateMarkdownReport([], 0), 'utf8');
    return [];
  }

  // Step 2: Groq Verification with 3-second delay
  console.log('Starting Groq AI verification for candidates...\n');
  const verifiedOpenings = [];

  for (let i = 0; i < uniqueCandidates.length; i++) {
    const candidate = uniqueCandidates[i];
    const verifiedJob = await verifyCandidateWithGroq(groq, candidate, i + 1, uniqueCandidates.length);
    if (verifiedJob) {
      verifiedOpenings.push(verifiedJob);
    }
  }

  console.log(`\n======================================================`);
  console.log(`Verification Complete: Found ${verifiedOpenings.length} confirmed QA/SDET openings.`);
  console.log('======================================================\n');

  // Step 3: Write CSV
  const csvHeader = 'Company Name,Job Title,Location,Experience,Direct Job Link\n';
  const csvRows = verifiedOpenings.map(job => [
    escapeCsv(job.companyName),
    escapeCsv(job.jobTitle),
    escapeCsv(job.location),
    escapeCsv(job.experienceRequired),
    escapeCsv(job.directJobUrl)
  ].join(',')).join('\n') + (verifiedOpenings.length > 0 ? '\n' : '');

  fs.writeFileSync(CSV_FILE, csvHeader + csvRows, 'utf8');
  console.log(`Saved results to: ${CSV_FILE} (${verifiedOpenings.length} openings)`);

  // Step 4: Write Markdown Report
  const mdReport = generateMarkdownReport(verifiedOpenings, uniqueCandidates.length);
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

module.exports = { runKeralaJobDiscovery, SEARCH_QUERIES, EXCLUDE_DOMAINS };
