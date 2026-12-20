const fs = require('fs');
const path = require('path');
const { pingAtsCompany, WORKDAY_COMPANY_DELAY_MS } = require('./atsHelper');
const {
  isBangaloreOrIndiaRemote,
  isKeralaOrIndiaRemote,
  isChennaiOrIndiaRemote
} = require('./filterHelpers');

const COMPANY_FILES = [
  { filePath: path.join(__dirname, 'bangalore_companies.json'), regionFilter: isBangaloreOrIndiaRemote, label: 'Bangalore' },
  { filePath: path.join(__dirname, 'kerala_ats_companies.json'), regionFilter: isKeralaOrIndiaRemote, label: 'Kerala' },
  { filePath: path.join(__dirname, 'chennai_companies.json'), regionFilter: isChennaiOrIndiaRemote, label: 'Chennai' }
];

async function auditFile(filePathOrConfig, extraOpts = {}) {
  const filePath = typeof filePathOrConfig === 'string' ? filePathOrConfig : filePathOrConfig.filePath;
  const regionFilter = extraOpts.regionFilter || (typeof filePathOrConfig === 'object' ? filePathOrConfig.regionFilter : null);
  const label = extraOpts.label || (typeof filePathOrConfig === 'object' ? filePathOrConfig.label : 'Target');

  if (!fs.existsSync(filePath)) {
    console.warn(`\nSkipping missing file: ${path.basename(filePath)}`);
    return { file: path.basename(filePath), total: 0, live: 0, broken: [], rateLimited: [], zeroIndia: [] };
  }

  const companies = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const checkRegion = path.basename(filePath) === 'chennai_companies.json' || Boolean(extraOpts.checkRegion);
  console.log(`\nAuditing ${companies.length} companies in ${path.basename(filePath)}...`);

  const restList = companies.filter(c => c.ats !== 'workday' && c.ats !== 'workable');
  const workableList = companies.filter(c => c.ats === 'workable');
  const workdayList = companies.filter(c => c.ats === 'workday');

  const auditOpts = { regionFilter, checkRegion, searchText: label };
  const results = [];

  for (let i = 0; i < restList.length; i += 12) {
    const batch = restList.slice(i, i + 12);
    const batchRes = await Promise.all(batch.map(c => pingAtsCompany(c, auditOpts)));
    results.push(...batchRes);
  }

  for (let i = 0; i < workableList.length; i++) {
    const r = await pingAtsCompany(workableList[i], auditOpts);
    results.push(r);
    if (i < workableList.length - 1) {
      await new Promise(res => setTimeout(res, 1100));
    }
  }

  for (let i = 0; i < workdayList.length; i++) {
    const r = await pingAtsCompany(workdayList[i], auditOpts);
    results.push(r);
    if (i < workdayList.length - 1) {
      await new Promise(res => setTimeout(res, WORKDAY_COMPANY_DELAY_MS));
    }
  }

  const live = results.filter(r => r.ok);
  const rateLimited = results.filter(r => !r.ok && r.status === 429);
  const broken = results.filter(r => !r.ok && r.status !== 429);
  const zeroIndia = live.filter(r => r.jobsCount > 0 && r.indiaCount === 0);

  console.log(`\n=== Audit Results: ${path.basename(filePath)} ===`);
  console.log(`Total: ${companies.length}`);
  console.log(`Live (HTTP 200): ${live.length}`);
  console.log(`Rate Limited (HTTP 429): ${rateLimited.length}`);
  console.log(`Broken / Dead: ${broken.length}`);

  if (checkRegion && live.length > 0) {
    console.log(`\n--- ${label} / India Presence Report (${live.length} live boards) ---`);
    for (const r of live) {
      const indiaStr = r.indiaCount === null ? 'n/a' : String(r.indiaCount);
      const regStr = r.regionCount === null ? 'n/a' : String(r.regionCount);
      console.log(
        `  HTTP ${r.status} | ${r.company.name} [${r.company.ats}] | total=${r.jobsCount} | india=${indiaStr} | ${label.toLowerCase()}=${regStr}`
      );
    }
  }

  if (zeroIndia.length > 0) {
    console.log(`\nZero-India presence boards (${zeroIndia.length}):`);
    for (const z of zeroIndia) {
      console.log(`  - ${z.company.name} [${z.company.ats}] (${z.company.boardToken || z.company.workdayHost}) | total=${z.jobsCount}, india=0`);
    }
  }

  if (broken.length > 0) {
    console.log('\nBroken entries:');
    for (const b of broken) {
      console.log(`  - ${b.company.name} [${b.company.ats}] (${b.company.boardToken || b.company.workdayHost}) -> ${b.status}`);
    }
  }

  if (rateLimited.length > 0) {
    console.log('\nRate-limited (429) entries (verify with lower burst):');
    for (const r of rateLimited) {
      console.log(`  - ${r.company.name} [${r.company.ats}] (${r.company.boardToken || r.company.workdayHost}) -> 429`);
    }
  }

  return {
    file: path.basename(filePath),
    total: companies.length,
    live: live.length,
    broken,
    rateLimited,
    zeroIndia
  };
}

async function runAudit(targetFilter = '') {
  let anyBroken = false;
  const targets = targetFilter
    ? COMPANY_FILES.filter(c => path.basename(c.filePath).toLowerCase().includes(targetFilter.toLowerCase()))
    : COMPANY_FILES;

  for (const cfg of targets) {
    const summary = await auditFile(cfg);
    if (summary.broken.length > 0) {
      anyBroken = true;
    }
  }
  return !anyBroken;
}

if (require.main === module) {
  const arg = process.argv[2] || '';
  runAudit(arg)
    .then(ok => {
      process.exit(ok ? 0 : 1);
    })
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { auditFile, runAudit };
