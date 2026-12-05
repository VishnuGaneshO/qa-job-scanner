const fs = require('fs');
const path = require('path');

const COMPANIES_FILE = path.join(__dirname, 'bangalore_companies.json');
const TIMEOUT_MS = 15000;
const CONCURRENCY = 15;
const WORKDAY_PACE_MS = 1000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function auditStandardCompany(company) {
  const ats = String(company.ats || '').toLowerCase().trim();
  const token = String(company.boardToken || '').trim();
  if (!token) {
    return { company, ok: false, status: 0, detail: 'Missing boardToken' };
  }

  let url = '';
  if (ats === 'greenhouse') {
    url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs`;
  } else if (ats === 'lever') {
    url = `https://api.lever.co/v0/postings/${encodeURIComponent(token)}?mode=json`;
  } else if (ats === 'ashby') {
    url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(token)}`;
  } else if (ats === 'smartrecruiters') {
    url = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(token)}/postings?limit=1`;
  } else {
    return { company, ok: false, status: 0, detail: `Unsupported ATS "${ats}"` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'Accept': 'application/json', 'User-Agent': 'Bangalore-ATS-Audit/1.0' }
    });
    if (!res.ok) {
      return { company, ok: false, status: res.status, detail: `HTTP ${res.status}` };
    }
    const data = await res.json();
    if (ats === 'greenhouse') {
      const count = Array.isArray(data?.jobs) ? data.jobs.length : -1;
      return count >= 0
        ? { company, ok: true, status: 200, jobs: count }
        : { company, ok: false, status: 200, detail: 'Unexpected Greenhouse JSON' };
    }
    if (ats === 'lever') {
      const count = Array.isArray(data) ? data.length : -1;
      return count >= 0
        ? { company, ok: true, status: 200, jobs: count }
        : { company, ok: false, status: 200, detail: 'Unexpected Lever JSON' };
    }
    if (ats === 'ashby') {
      const count = Array.isArray(data?.jobs) ? data.jobs.length : -1;
      return count >= 0
        ? { company, ok: true, status: 200, jobs: count }
        : { company, ok: false, status: 200, detail: 'Unexpected Ashby JSON' };
    }
    if (ats === 'smartrecruiters') {
      const total = typeof data?.totalFound === 'number'
        ? data.totalFound
        : (Array.isArray(data?.content) ? data.content.length : 0);
      return total > 0
        ? { company, ok: true, status: 200, jobs: total }
        : { company, ok: false, status: 200, detail: 'Empty SmartRecruiters board (0 postings)' };
    }
    return { company, ok: false, status: 0, detail: 'Unknown ATS state' };
  } catch (err) {
    return { company, ok: false, status: 0, detail: err.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function auditWorkdayCompany(company) {
  const { workdayHost, tenant, board } = company;
  if (!workdayHost || !tenant || !board) {
    return { company, ok: false, status: 0, detail: 'Missing workdayHost/tenant/board' };
  }

  const url = `https://${workdayHost}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(board)}/jobs`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
          'Origin': `https://${workdayHost}`,
          'Referer': `https://${workdayHost}/${board}`
        },
        body: JSON.stringify({ appliedFacets: {}, limit: 5, offset: 0, searchText: 'QA' })
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.jobPostings)) {
          return { company, ok: true, status: 200, jobs: data.total ?? data.jobPostings.length };
        }
        return { company, ok: false, status: 200, detail: 'Unexpected Workday JSON' };
      }
      if (res.status === 429 && attempt === 1) {
        await sleep(3000);
        continue;
      }
      return {
        company,
        ok: false,
        rateLimited: res.status === 429,
        status: res.status,
        detail: res.status === 429 ? 'HTTP 429 (rate-limited by Workday WAF)' : `HTTP ${res.status}`
      };
    } catch (err) {
      return { company, ok: false, status: 0, detail: err.message || String(err) };
    } finally {
      clearTimeout(timer);
    }
  }
  return { company, ok: false, rateLimited: true, status: 429, detail: 'HTTP 429 (rate-limited after retry)' };
}

async function runAudit() {
  if (!fs.existsSync(COMPANIES_FILE)) {
    console.error(`Missing ${COMPANIES_FILE}`);
    process.exit(1);
  }

  const companies = JSON.parse(fs.readFileSync(COMPANIES_FILE, 'utf8'));
  const standard = companies.filter(c => String(c.ats || '').toLowerCase() !== 'workday');
  const workday = companies.filter(c => String(c.ats || '').toLowerCase() === 'workday');

  console.log(`Auditing ${companies.length} companies (${standard.length} standard ATS, ${workday.length} Workday)...\n`);

  const standardResults = [];
  for (let i = 0; i < standard.length; i += CONCURRENCY) {
    const batch = standard.slice(i, i + CONCURRENCY);
    const batchRes = await Promise.all(batch.map(auditStandardCompany));
    standardResults.push(...batchRes);
  }
  const workdayResults = [];
  for (let i = 0; i < workday.length; i++) {
    if (i > 0) await sleep(WORKDAY_PACE_MS);
    workdayResults.push(await auditWorkdayCompany(workday[i]));
  }

  const allResults = [...standardResults, ...workdayResults];
  const live = allResults.filter(r => r.ok);
  const rateLimited = allResults.filter(r => !r.ok && r.rateLimited);
  const broken = allResults.filter(r => !r.ok && !r.rateLimited);

  const byAts = {};
  for (const r of live) {
    const k = String(r.company.ats || '').toLowerCase();
    byAts[k] = (byAts[k] || 0) + 1;
  }

  console.log(`=== AUDIT SUMMARY ===`);
  console.log(`Total Audited: ${allResults.length}`);
  console.log(`Live Boards:   ${live.length} (${JSON.stringify(byAts)})`);
  console.log(`Rate-Limited:  ${rateLimited.length}`);
  console.log(`Broken/Dead:   ${broken.length}`);

  if (rateLimited.length > 0) {
    console.log(`\nTemporarily Rate-Limited (HTTP 429):`);
    for (const rl of rateLimited) {
      console.log(`  ⏳ [${rl.company.ats}] ${rl.company.name}: ${rl.detail}`);
    }
  }

  if (broken.length > 0) {
    console.log(`\nBroken / 404 / Empty Entries:`);
    for (const b of broken) {
      console.log(`  ❌ [${b.company.ats}] ${b.company.name}: ${b.detail}`);
    }
  } else {
    console.log(`\n✅ Zero broken/404/empty entries in bangalore_companies.json!`);
  }

  return { total: allResults.length, live, rateLimited, broken };
}

if (require.main === module) {
  runAudit()
    .then(({ broken }) => process.exit(broken.length > 0 ? 1 : 0))
    .catch(err => {
      console.error('Audit failed:', err);
      process.exit(1);
    });
}

module.exports = { runAudit, auditStandardCompany, auditWorkdayCompany };
