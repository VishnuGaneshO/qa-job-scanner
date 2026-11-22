const { request } = require('playwright');
const fs = require('fs');
const path = require('path');

const OUTPUT_FILE = path.join(__dirname, 'technopark_companies.json');
const BASE_API_URL = 'https://technopark.in/api/paginated-companies';
const DETAILS_BASE_URL = 'https://technopark.in/company-details';
const CONCURRENCY = 15;

/**
 * Normalizes a website string into a valid URL.
 * Handles cases without protocol (adds https://) and multi-url strings.
 * @param {string} rawWeb
 * @returns {string}
 */
function normalizeUrl(rawWeb) {
  if (!rawWeb) return '';
  let url = rawWeb.trim();
  if (url.includes('&')) {
    url = url.split('&')[0].trim();
  }
  // Remove trailing slashes or spaces
  url = url.trim();
  if (!url || url === '#' || url === '/' || /^javascript:/i.test(url)) {
    return '';
  }
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  return url;
}

/**
 * Extracts the official website URL from a company detail page HTML.
 * Technopark is built with Inertia.js and embeds company details in the data-page attribute.
 * @param {string} html
 * @returns {string}
 */
function extractWebsiteFromDetailHtml(html) {
  try {
    const match = html.match(/data-page="([^"]+)"/);
    if (!match) return '';
    const rawJson = match[1].replace(/&quot;/g, '"');
    const pageData = JSON.parse(rawJson);
    return pageData?.props?.company?.website || '';
  } catch (err) {
    // Regex fallback in case JSON parse fails
    const match = html.match(/&quot;website&quot;:\s*&quot;([^&]*)&quot;/);
    return match ? match[1] : '';
  }
}

async function scrapeTechnoparkCompanies() {
  console.log('======================================================');
  console.log('Technopark Company Scraper (Playwright)');
  console.log('Target: https://technopark.in/company-list');
  console.log('======================================================\n');

  const reqContext = await request.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    extraHTTPHeaders: {
      'Accept': 'application/json, text/plain, */*'
    }
  });

  try {
    // Step 1: Discover all companies across paginated list
    console.log('Fetching initial page from Technopark API...');
    const firstPageRes = await reqContext.get(`${BASE_API_URL}?page=1&search=&location=&building=&alphabet=`);
    if (!firstPageRes.ok()) {
      throw new Error(`Failed to load Technopark API: HTTP ${firstPageRes.status()}`);
    }

    const firstPageData = await firstPageRes.json();
    const totalCompanies = firstPageData.total || 0;
    const lastPage = firstPageData.last_page || 1;

    console.log(`Found ${totalCompanies} companies across ${lastPage} pages.\n`);

    const rawCompanyList = [...(firstPageData.data || [])];

    // Fetch subsequent pages
    for (let page = 2; page <= lastPage; page++) {
      process.stdout.write(`Fetching page ${page}/${lastPage}...\r`);
      try {
        const pageRes = await reqContext.get(`${BASE_API_URL}?page=${page}&search=&location=&building=&alphabet=`);
        if (pageRes.ok()) {
          const pageJson = await pageRes.json();
          if (Array.isArray(pageJson.data)) {
            rawCompanyList.push(...pageJson.data);
          }
        }
      } catch (err) {
        console.error(`\nWarning: Error fetching page ${page}:`, err.message);
      }
    }
    console.log(`\nCollected ${rawCompanyList.length} company listings. Now resolving official websites...\n`);

    // Step 2: Fetch official website from each company's detail page with controlled concurrency
    const allCompanies = [];
    let completedCount = 0;
    let nextIndex = 0;

    async function detailWorker(workerId) {
      while (true) {
        const idx = nextIndex++;
        if (idx >= rawCompanyList.length) break;

        const comp = rawCompanyList[idx];
        const compId = comp.id;
        const compName = (comp.company || comp.short_name || '').trim();
        let website = '';

        try {
          const detailRes = await reqContext.get(`${DETAILS_BASE_URL}/${compId}`);
          if (detailRes.ok()) {
            const html = await detailRes.text();
            const rawWeb = extractWebsiteFromDetailHtml(html);
            website = normalizeUrl(rawWeb);
          }
        } catch (err) {
          // Keep empty if detail fetch fails
        }

        allCompanies.push({
          name: compName,
          url: website
        });

        completedCount++;
        if (completedCount % 25 === 0 || completedCount === rawCompanyList.length) {
          console.log(`[Progress: ${completedCount}/${rawCompanyList.length}] Captured: ${compName} -> ${website || '(No website listed)'}`);
        }
      }
    }

    const poolSize = Math.min(CONCURRENCY, rawCompanyList.length);
    await Promise.all(
      Array.from({ length: poolSize }, (_, i) => detailWorker(i + 1))
    );

    // Sort alphabetically by company name
    allCompanies.sort((a, b) => a.name.localeCompare(b.name));

    // Save to technopark_companies.json
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(allCompanies, null, 2), 'utf-8');

    const withWebsites = allCompanies.filter(c => c.url).length;
    console.log(`\n======================================================`);
    console.log(`Successfully saved ${allCompanies.length} companies to:`);
    console.log(`  ${OUTPUT_FILE}`);
    console.log(`Companies with valid websites: ${withWebsites}/${allCompanies.length}`);
    console.log(`======================================================\n`);

    return allCompanies.length;
  } finally {
    await reqContext.dispose();
  }
}

if (require.main === module) {
  scrapeTechnoparkCompanies()
    .then(count => {
      console.log(`Verification: ${count} companies were captured.`);
      process.exit(0);
    })
    .catch(err => {
      console.error('Fatal scraping error:', err);
      process.exit(1);
    });
}

module.exports = { scrapeTechnoparkCompanies, normalizeUrl, extractWebsiteFromDetailHtml };
