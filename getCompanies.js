const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://infopark.in/companies';
const OUTPUT_FILE = path.join(__dirname, 'infopark_companies.json');
const STATE_FILE = path.join(__dirname, 'state.json');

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
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  return url;
}

async function scrapeCompanies() {
  console.log('Starting Playwright scraper for Infopark companies...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();

  const allCompanies = [];
  let currentPage = 1;

  try {
    let currentUrl = BASE_URL;

    while (currentUrl) {
      console.log(`Navigating to Page ${currentPage}: ${currentUrl}`);
      await page.goto(currentUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

      // Wait for company cards to be available
      await page.waitForSelector('.compy', { timeout: 15000 });

      // Extract company details from the current page
      const pageCompanies = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.compy'));
        return cards.map(card => {
          const nameEl = card.querySelector('h5');
          const webEl = card.querySelector('.web');
          const name = nameEl ? nameEl.innerText.trim() : '';
          const rawWeb = webEl ? webEl.innerText.trim() : '';
          return { name, rawWeb };
        });
      });

      for (const item of pageCompanies) {
        allCompanies.push({
          name: item.name,
          url: normalizeUrl(item.rawWeb)
        });
      }

      console.log(`  Captured ${pageCompanies.length} companies on page ${currentPage} (Total so far: ${allCompanies.length})`);

      // Check for next page
      const nextHref = await page.evaluate(() => {
        const nextLink = document.querySelector('a[rel="next"]');
        return nextLink ? nextLink.href : null;
      });

      if (nextHref) {
        currentUrl = nextHref;
        currentPage++;
      } else {
        console.log('No next page link found. Finished crawling all pages.');
        currentUrl = null;
      }
    }

    // Write companies.json
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(allCompanies, null, 2), 'utf-8');
    console.log(`\nSuccessfully saved ${allCompanies.length} companies to ${OUTPUT_FILE}`);

    // Initialize state.json
    const stateData = { nextIndex: 0 };
    fs.writeFileSync(STATE_FILE, JSON.stringify(stateData, null, 2), 'utf-8');
    console.log(`Initialized state in ${STATE_FILE} with:`, stateData);

    return allCompanies.length;
  } catch (error) {
    console.error('Error during scraping:', error);
    throw error;
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  scrapeCompanies()
    .then(count => {
      console.log(`\nVerification: ${count} companies were captured.`);
      process.exit(0);
    })
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { scrapeCompanies, normalizeUrl };
