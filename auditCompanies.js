const fs = require('fs');
const path = require('path');
const { pingAtsCompany } = require('./atsHelper');

const COMPANY_FILES = [
  path.join(__dirname, 'bangalore_companies.json'),
  path.join(__dirname, 'kerala_ats_companies.json'),
  path.join(__dirname, 'chennai_companies.json')
];

async function auditFile(filePath) {
  if (!fs.existsSync(filePath)) {
    console.warn(`\nSkipping missing file: ${path.basename(filePath)}`);
    return { file: path.basename(filePath), total: 0, live: 0, broken: [], rateLimited: [] };
  }

  const companies = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  console.log(`\nAuditing ${companies.length} companies in ${path.basename(filePath)}...`);

  const restList = companies.filter(c => c.ats !== 'workday' && c.ats !== 'workable');
  const pacedList = companies.filter(c => c.ats === 'workday' || c.ats === 'workable');

  const results = [];

  for (let i = 0; i < restList.length; i += 12) {
    const batch = restList.slice(i, i + 12);
    const batchRes = await Promise.all(batch.map(c => pingAtsCompany(c)));
    results.push(...batchRes);
  }

  for (let i = 0; i < pacedList.length; i++) {
    const r = await pingAtsCompany(pacedList[i]);
    results.push(r);
    if (i < pacedList.length - 1) {
      await new Promise(res => setTimeout(res, 1100));
    }
  }

  const live = results.filter(r => r.ok);
  const rateLimited = results.filter(r => !r.ok && r.status === 429);
  const broken = results.filter(r => !r.ok && r.status !== 429);

  console.log(`\n=== Audit Results: ${path.basename(filePath)} ===`);
  console.log(`Total: ${companies.length}`);
  console.log(`Live (HTTP 200): ${live.length}`);
  console.log(`Rate Limited (HTTP 429): ${rateLimited.length}`);
  console.log(`Broken / Dead: ${broken.length}`);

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
    rateLimited
  };
}

async function runAudit() {
  let anyBroken = false;
  for (const filePath of COMPANY_FILES) {
    const summary = await auditFile(filePath);
    if (summary.broken.length > 0) {
      anyBroken = true;
    }
  }
  return !anyBroken;
}

if (require.main === module) {
  runAudit()
    .then(ok => {
      process.exit(ok ? 0 : 1);
    })
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { auditFile, runAudit };
