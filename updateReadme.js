const fs = require('fs');
const path = require('path');
const Groq = require('groq-sdk');

const README_PATH = path.join(__dirname, 'README.md');
const INFOPARK_CSV = path.join(__dirname, 'infopark_qa_job_results.csv');
const TECHNOPARK_CSV = path.join(__dirname, 'technopark_qa_job_results.csv');
const INFOPARK_MD = path.join(__dirname, 'INFOPARK_OPEN_ROLES.md');
const TECHNOPARK_MD = path.join(__dirname, 'TECHNOPARK_OPEN_ROLES.md');

const GROQ_MODEL = 'llama-3.3-70b-versatile';

/**
 * Parses a simple CSV file into an array of objects.
 */
function parseCsv(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, 'utf8').trim();
  if (!content) return [];

  const lines = content.split(/\r?\n/);
  if (lines.length <= 1) return [];

  const headers = lines[0].split(',').map(h => h.replace(/^"|"$/g, '').trim());
  const rows = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    // Simple CSV parser supporting quotes
    const values = [];
    let current = '';
    let insideQuotes = false;

    for (let c = 0; c < line.length; c++) {
      const char = line[c];
      if (char === '"' && (c === 0 || line[c - 1] !== '\\')) {
        insideQuotes = !insideQuotes;
      } else if (char === ',' && !insideQuotes) {
        values.push(current.replace(/^"|"$/g, '').trim());
        current = '';
      } else {
        current += char;
      }
    }
    values.push(current.replace(/^"|"$/g, '').trim());

    if (values.length >= headers.length) {
      const row = {};
      headers.forEach((h, idx) => {
        row[h] = values[idx] || '';
      });
      rows.push(row);
    }
  }

  return rows;
}

/**
 * Generates an executive summary of active roles using Groq API.
 */
async function generateGroqMarketSummary(infoparkJobs, technoparkJobs) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    console.log('[updateReadme] No GROQ_API_KEY set. Skipping AI summary generation.');
    return null;
  }

  const allJobs = [
    ...infoparkJobs.map(j => ({ ...j, park: 'Infopark' })),
    ...technoparkJobs.map(j => ({ ...j, park: 'Technopark' }))
  ];

  if (allJobs.length === 0) {
    return 'No active mid/senior QA roles currently confirmed across Infopark or Technopark.';
  }

  const prompt = `You are an expert tech recruiter in Kerala, India. Analyze these confirmed active Mid/Senior QA (3-6+ yrs) job openings from Infopark (Kochi) and Technopark (Thiruvananthapuram):

Openings List:
${JSON.stringify(allJobs, null, 2)}

Provide a concise 2-3 bullet point summary highlighting:
1. Total verified opportunities and prominent tech stacks/skills demanded (e.g. Automation, Selenium, Playwright, SDET).
2. Key companies currently hiring.
Keep it strictly under 100 words. Respond in plain markdown bullet points only.`;

  try {
    const groq = new Groq({ apiKey });
    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are a professional tech recruitment analyst. Provide concise, high-value bullet summaries in Markdown.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      temperature: 0.3
    });

    return completion.choices[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.error('[updateReadme] Error generating summary with Groq:', err.message);
    return null;
  }
}

async function updateReadme() {
  console.log('======================================================');
  console.log('Updating README.md with Latest QA Openings Dashboard');
  console.log(`AI Engine: Groq (${GROQ_MODEL})`);
  console.log('======================================================\n');

  if (!fs.existsSync(README_PATH)) {
    console.error('README.md not found.');
    process.exit(1);
  }

  const infoparkJobs = parseCsv(INFOPARK_CSV);
  const technoparkJobs = parseCsv(TECHNOPARK_CSV);

  const totalOpenings = infoparkJobs.length + technoparkJobs.length;
  console.log(`Found ${infoparkJobs.length} Infopark openings and ${technoparkJobs.length} Technopark openings.`);

  const now = new Date();
  const istDateString = new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'full',
    timeStyle: 'medium',
    timeZone: 'Asia/Kolkata'
  }).format(now);

  const aiSummary = await generateGroqMarketSummary(infoparkJobs, technoparkJobs);

  let dashboardMd = `<!-- LATEST_ROLES_START -->\n`;
  dashboardMd += `## 📊 Live Verified QA Openings Dashboard\n\n`;
  dashboardMd += `> **Last Synchronized:** ${istDateString}  \n`;
  dashboardMd += `> **Total Verified Mid/Senior Roles (3–6+ Yrs):** **${totalOpenings}**  \n`;
  dashboardMd += `> **Infopark Openings:** [${infoparkJobs.length} Roles](INFOPARK_OPEN_ROLES.md) | **Technopark Openings:** [${technoparkJobs.length} Roles](TECHNOPARK_OPEN_ROLES.md)  \n`;
  dashboardMd += `> **AI Verification Engine:** Groq (\`${GROQ_MODEL}\`)\n\n`;

  if (aiSummary) {
    dashboardMd += `### 💡 Market Insights & Highlights\n${aiSummary}\n\n`;
  }

  dashboardMd += `### 🏢 Featured Openings Across Parks\n\n`;

  if (totalOpenings === 0) {
    dashboardMd += `*No active mid/senior QA vacancies detected in the latest scan. Check the dedicated park reports for full details.*\n\n`;
  } else {
    dashboardMd += `| Park | Company | Job Title | Experience | Link |\n`;
    dashboardMd += `| :--- | :--- | :--- | :--- | :--- |\n`;

    infoparkJobs.forEach(job => {
      const link = job['Direct Job Link']?.startsWith('http') ? `[Apply](${job['Direct Job Link']})` : 'Career Page';
      dashboardMd += `| **Infopark** | ${job['Company Name'] || ''} | ${job['Job Title'] || ''} | ${job['Experience'] || ''} | ${link} |\n`;
    });

    technoparkJobs.forEach(job => {
      const link = job['Direct Job Link']?.startsWith('http') ? `[Apply](${job['Direct Job Link']})` : 'Career Page';
      dashboardMd += `| **Technopark** | ${job['Company Name'] || ''} | ${job['Job Title'] || ''} | ${job['Experience'] || ''} | ${link} |\n`;
    });
    dashboardMd += `\n`;
  }

  dashboardMd += `For individual park listings and raw CSV datasets, view [INFOPARK_OPEN_ROLES.md](INFOPARK_OPEN_ROLES.md) and [TECHNOPARK_OPEN_ROLES.md](TECHNOPARK_OPEN_ROLES.md).\n`;
  dashboardMd += `<!-- LATEST_ROLES_END -->`;

  let readmeContent = fs.readFileSync(README_PATH, 'utf8');

  if (readmeContent.includes('<!-- LATEST_ROLES_START -->') && readmeContent.includes('<!-- LATEST_ROLES_END -->')) {
    const regex = /<!-- LATEST_ROLES_START -->[\s\S]*?<!-- LATEST_ROLES_END -->/;
    readmeContent = readmeContent.replace(regex, dashboardMd);
  } else {
    // Insert right before "## ✨ Key Features" or after the Architecture diagram
    const targetHeader = '## ✨ Key Features';
    if (readmeContent.includes(targetHeader)) {
      readmeContent = readmeContent.replace(targetHeader, `${dashboardMd}\n\n---\n\n${targetHeader}`);
    } else {
      readmeContent += `\n\n---\n\n${dashboardMd}\n`;
    }
  }

  fs.writeFileSync(README_PATH, readmeContent, 'utf8');
  console.log('Successfully updated README.md with live openings dashboard.');
}

if (require.main === module) {
  updateReadme()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal error in updateReadme:', err);
      process.exit(1);
    });
}

module.exports = { updateReadme, generateGroqMarketSummary };
