const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function cleanUrl(rawUrl) {
  if (!rawUrl) return '';
  let cleaned = rawUrl.trim();
  if (cleaned.startsWith('http://https//')) {
    cleaned = cleaned.replace('http://https//', 'https://');
  }
  if (!cleaned.startsWith('http://') && !cleaned.startsWith('https://')) {
    cleaned = 'https://' + cleaned;
  }
  // Remove trailing slashes
  try {
    const u = new URL(cleaned);
    // keep path if it exists, but clean trailing slash if it's root
    if (u.pathname === '/') {
      return `${u.protocol}//${u.host}`;
    }
    return u.toString();
  } catch (e) {
    return cleaned;
  }
}

function getNormalizedDomain(rawUrl) {
  if (!rawUrl) return '';
  try {
    const cleaned = cleanUrl(rawUrl);
    const u = new URL(cleaned);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch (e) {
    return rawUrl.toLowerCase().replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].trim();
  }
}

async function scrapeCyberpark(browser) {
  console.log('[1/4] Scraping Cyberpark Kozhikode (https://cyberparks.in/companies-at-park/)...');
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    extraHTTPHeaders: {
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });

  const page = await context.newPage();
  const companies = [];

  try {
    await page.goto('https://cyberparks.in/companies-at-park/', {
      timeout: 35000,
      waitUntil: 'networkidle'
    });

    const scraped = await page.evaluate(() => {
      const results = [];
      const cards = document.querySelectorAll('.company-email');
      
      cards.forEach(c => {
        let nameEl = c.querySelector('.comp_name');
        let name = nameEl ? nameEl.innerText.trim() : '';
        let webA = c.querySelector('.comp_web a[href*="http"]');
        let url = webA ? webA.href : '';
        
        // Handle edge case where name is empty or '.'
        if (!name || name === '.') {
          const detailsA = c.querySelector('a[href*="/listings/"]');
          if (detailsA) {
            const match = detailsA.href.match(/\/listings\/([^/]+)\/?/);
            if (match && match[1] && isNaN(match[1])) {
              name = match[1].replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
            }
          }
        }

        // Clean trailing dot and whitespace
        name = name.replace(/\.+$/, '').trim();

        if (name && url) {
          results.push({ name, url });
        }
      });

      return results;
    });

    for (const item of scraped) {
      const cleaned = cleanUrl(item.url);
      if (cleaned) {
        companies.push({
          name: item.name,
          url: cleaned,
          park: 'Cyberpark Kozhikode'
        });
      }
    }

    console.log(`  -> Successfully extracted ${companies.length} companies from Cyberpark Kozhikode.`);
  } catch (err) {
    console.error('  ⚠️ Error scraping Cyberpark Kozhikode:', err.message);
  } finally {
    await context.close();
  }

  return companies;
}

async function scrapeULCyberpark(browser) {
  console.log('[2/4] Scraping UL CyberPark (https://www.ulcyberpark.com/companies)...');
  const context = await browser.newContext({
    userAgent: USER_AGENT
  });

  const page = await context.newPage();
  const companies = [];

  try {
    await page.goto('https://www.ulcyberpark.com/companies', {
      timeout: 35000,
      waitUntil: 'networkidle'
    });

    const scraped = await page.evaluate(() => {
      const results = [];
      const links = Array.from(document.querySelectorAll('a'));

      for (const a of links) {
        const href = a.href || '';
        if (!href || href.startsWith('javascript:') || href.includes('ulcyberpark.com') ||
            /facebook|twitter|instagram|linkedin|youtube/i.test(href)) {
          continue;
        }

        let name = a.innerText.trim();
        // If link text is empty, check closest heading or parent container
        if (!name) {
          const heading = a.closest('.card, .company, div')?.querySelector('h1, h2, h3, h4, h5, h6');
          if (heading) {
            name = heading.innerText.trim();
          }
        }

        if (name && name.length > 1 && !/website|details|view|read more|apply/i.test(name)) {
          results.push({ name, url: href });
        }
      }

      return results;
    });

    for (const item of scraped) {
      const cleaned = cleanUrl(item.url);
      if (cleaned) {
        companies.push({
          name: item.name,
          url: cleaned,
          park: 'UL CyberPark'
        });
      }
    }

    console.log(`  -> Successfully extracted ${companies.length} companies from UL CyberPark.`);
  } catch (err) {
    console.error('  ⚠️ Error scraping UL CyberPark:', err.message);
  } finally {
    await context.close();
  }

  return companies;
}

function loadExistingParks() {
  console.log('[3/4] Loading existing Infopark and Technopark directories...');
  const infoparkPath = path.join(__dirname, 'infopark_companies.json');
  const technoparkPath = path.join(__dirname, 'technopark_companies.json');

  const infopark = fs.existsSync(infoparkPath) ? JSON.parse(fs.readFileSync(infoparkPath, 'utf8')) : [];
  const technopark = fs.existsSync(technoparkPath) ? JSON.parse(fs.readFileSync(technoparkPath, 'utf8')) : [];

  console.log(`  -> Infopark: ${infopark.length} companies`);
  console.log(`  -> Technopark: ${technopark.length} companies`);

  const infoparkTagged = infopark.map(c => ({
    name: c.name.trim(),
    url: cleanUrl(c.url),
    park: 'Infopark'
  }));

  const technoparkTagged = technopark.map(c => ({
    name: c.name.trim(),
    url: cleanUrl(c.url),
    park: 'Technopark'
  }));

  return { infoparkTagged, technoparkTagged };
}

function mergeAndDeduplicate(allEntries) {
  console.log('[4/4] Merging all 4 parks and deduplicating by normalized website domain...');
  const domainMap = new Map();
  const nameMap = new Map();
  const finalCompanies = [];

  for (const entry of allEntries) {
    if (!entry.name) continue;
    const domain = getNormalizedDomain(entry.url);

    let existing = null;
    if (domain) {
      existing = domainMap.get(domain);
    }
    if (!existing) {
      const normName = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      existing = nameMap.get(normName);
    }

    if (existing) {
      // Merge park tags
      const currentParks = existing.park.split(',').map(p => p.trim());
      const newParks = entry.park.split(',').map(p => p.trim());
      for (const p of newParks) {
        if (!currentParks.includes(p)) {
          currentParks.push(p);
        }
      }
      existing.park = currentParks.join(', ');

      // If existing had no URL or http, and new entry has https, upgrade URL
      if ((!existing.url || existing.url.startsWith('http://')) && entry.url && entry.url.startsWith('https://')) {
        existing.url = entry.url;
      }
      // If new entry has a longer/more formal company name, keep the better one
      if (entry.name.length > existing.name.length && !existing.name.includes('Pvt') && entry.name.includes('Pvt')) {
        existing.name = entry.name;
      }
    } else {
      const record = {
        name: entry.name,
        url: entry.url,
        park: entry.park
      };
      if (domain) {
        domainMap.set(domain, record);
      }
      const normName = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      nameMap.set(normName, record);
      finalCompanies.push(record);
    }
  }

  // Sort alphabetically by company name
  finalCompanies.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  return finalCompanies;
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  try {
    const cyberpark = await scrapeCyberpark(browser);
    const ulCyberpark = await scrapeULCyberpark(browser);
    const { infoparkTagged, technoparkTagged } = loadExistingParks();

    const allEntries = [
      ...infoparkTagged,
      ...technoparkTagged,
      ...cyberpark,
      ...ulCyberpark
    ];

    console.log(`\nTotal raw company records collected across 4 parks: ${allEntries.length}`);

    const deduplicated = mergeAndDeduplicate(allEntries);
    console.log(`Total unique companies after domain deduplication: ${deduplicated.length}`);

    // Count multi-park companies
    const multiPark = deduplicated.filter(c => c.park.includes(','));
    console.log(`Companies present across multiple parks: ${multiPark.length}`);
    if (multiPark.length > 0) {
      console.log('Sample multi-park companies:');
      multiPark.slice(0, 5).forEach(c => console.log(`  - ${c.name} (${c.park}) -> ${c.url}`));
    }

    const outputPath = path.join(__dirname, 'kerala_companies.json');
    fs.writeFileSync(outputPath, JSON.stringify(deduplicated, null, 2), 'utf8');
    console.log(`\n✅ Successfully generated and saved to: ${outputPath}`);

  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal error in buildKeralaCompanies:', err);
      process.exit(1);
    });
}

module.exports = {
  scrapeCyberpark,
  scrapeULCyberpark,
  loadExistingParks,
  mergeAndDeduplicate,
  cleanUrl,
  getNormalizedDomain
};
