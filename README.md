# QA Job Scanner

[![Unit Tests](https://github.com/VishnuGaneshO/qa-job-scanner/actions/workflows/tests.yml/badge.svg)](https://github.com/VishnuGaneshO/qa-job-scanner/actions/workflows/tests.yml)

Automated, cloud-scheduled Software QA and Test Automation job scanner for Kerala and Bangalore. Built with Node.js, Playwright, ATS JSON APIs, Groq AI, Tavily Search, and Telegram alerts, it discovers mid-level QA and SDET openings, filters out duplicates and mismatched roles, writes daily reports, and sends notifications when new roles appear.

## Key Features

- **Dual-Region Coverage**
  - **Kerala**: Uses Playwright to scrape career pages (including embedded iframe job boards from Zoho Recruit, Keka, Freshteam, Breezy, Greenhouse, and Lever) across 989 companies in Infopark, Technopark, Cyberpark Kozhikode, and UL CyberPark, paired with 5 Tavily web discovery queries covering major cities and non-park hubs (SmartCity Kochi, KINFRA, HiLITE Business Park, Kazhakuttam, Kakkanad).
  - **Bangalore**: Queries public ATS JSON APIs (Greenhouse, Lever, Ashby, and SmartRecruiters) across 110 product companies and GCCs without Playwright overhead, paired with 7 targeted Tavily queries covering Workday, Greenhouse, Lever, Ashby, SmartRecruiters, Zoho Recruit, Keka, Darwinbox, Built In, and direct company career pages.
- **Official Apply Link Priority**: Prefers a company's official career page or company-domain job URL over third-party ATS links when available.
- **AI Verification and Rate-Limit Resilience**: Uses `groqHelper.js` to serialize requests with a 4-second pacing delay, low reasoning effort (`reasoning_effort: "low"`), and automatic 3-model rotation (`openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`) with 429 retry handling.
- **Strict Role and Experience Filtering**: Targets mid-level Software QA and SDET roles (`minYears <= 4` or unstated), while rejecting 5+ years, 0-2 years/fresher roles, junior/intern/trainee titles, and non-software automation roles (vehicle, automotive, mechanical, PLC, SCADA, embedded).
- **Smart Stack-Match Scoring**: Evaluates Bangalore openings (0-100%) against a core QA stack (Selenium with Java, Playwright with JS/TS, Postman REST API testing, SQL, JMeter, Azure DevOps, JIRA, Manual Testing, PoS/Retail ERP, and mobile testing) and sorts results by highest match first.
- **Noise Control and Maintenance**:
  - Tracks previously reported roles in `kerala_seen_jobs.json` and `bangalore_seen_jobs.json` with automatic 60-day entry expiry.
  - Mutes specific companies or job URLs via `applied.json` before scraping or calling Groq.
  - Writes daily Markdown and CSV reports for new roles only in `results/` (automatically cleaned up after 7 days) and appends to persistent root CSV archives (`kerala_jobs_archive.csv`, `bangalore_jobs_archive.csv`).
  - Sends formatted Telegram alerts via `telegramHelper.js` when new roles or run errors occur, skipping quiet runs.

## Automated Workflows

| Workflow File | Schedule (IST / UTC) | Trigger Events | Purpose |
| :--- | :--- | :--- | :--- |
| `.github/workflows/kerala-scan.yml` | Daily at 9:00 AM IST (`03:30 UTC`, `30 3 * * *`) | `schedule`, `workflow_dispatch` | Runs `runKeralaScan.js` (Playwright + Tavily + Groq), updates `results/` and Kerala tracking files, and sends Telegram alerts. |
| `.github/workflows/bangalore-scan.yml` | Daily at 9:23 AM IST (`03:53 UTC`, `53 3 * * *`) | `schedule`, `workflow_dispatch` | Runs `runBangaloreScan.js` (ATS JSON APIs + Tavily + Groq), updates `results/` and Bangalore tracking files, and sends Telegram alerts. |
| `.github/workflows/refresh-kerala-companies.yml` | 1st of every month at 6:11 AM IST (`00:41 UTC`, `41 0 1 * *`) | `schedule`, `workflow_dispatch` | Runs `buildKeralaCompanies.js`, validates at least 50 companies exist, and commits updates to `kerala_companies.json`. |
| `.github/workflows/tests.yml` | On code changes | `push` to `main`, `pull_request`, `workflow_dispatch` | Runs `npm test` on Node.js 20 without installing Playwright. |

## Project Structure

```text
.
├── .github/
│   └── workflows/
│       ├── bangalore-scan.yml
│       ├── kerala-scan.yml
│       ├── refresh-kerala-companies.yml
│       └── tests.yml
├── results/                         # Daily Markdown & CSV reports (auto-deleted after 7 days)
├── tests/
│   └── filters.test.js              # Unit tests for experience, title, applied, and expiry helpers
├── applied.json                     # User-editable ignore list for muted companies and URLs
├── appliedFilter.js                 # Whole-word company and normalized URL ignore matcher
├── bangalore_companies.json         # Curated list of 110 Bangalore ATS boards
├── bangalore_jobs_archive.csv       # Persistent historical archive of Bangalore openings
├── bangalore_seen_jobs.json         # Seen-job fingerprints for Bangalore (60-day expiry)
├── buildKeralaCompanies.js          # Rebuilds kerala_companies.json from Kerala IT park directories
├── cleanupHelper.js                 # 7-day results cleanup and 60-day seen-jobs expiry helpers
├── filterHelpers.js                 # Shared title blocklist and experience range filters
├── groqHelper.js                    # Serialized Groq client with 3-model fallback and 429 retries
├── kerala_companies.json            # Directory of 989 Kerala IT park companies
├── kerala_jobs_archive.csv          # Persistent historical archive of Kerala openings
├── kerala_seen_jobs.json            # Seen-job fingerprints for Kerala (60-day expiry)
├── package.json
├── runBangaloreScan.js              # Bangalore ATS fast-track and Tavily discovery runner
├── runKeralaScan.js                 # Kerala Playwright and Tavily discovery runner
└── telegramHelper.js                # Native fetch Telegram HTML alert sender with message splitting
```

## Setup and Local Usage

### Prerequisites

- Node.js 20 or newer

### Environment Variables and GitHub Secrets

Configure these keys in **GitHub Repository Settings -> Secrets and variables -> Actions** for automated runs, or export them in your local shell before running manually:

| Variable | Required For | Notes |
| :--- | :--- | :--- |
| `GROQ_API_KEY` | Phase 1 & Phase 2 AI verification | Required to verify and parse job descriptions. |
| `TAVILY_API_KEY` | Phase 2 web discovery | Optional; if omitted, Phase 2 is skipped with a warning. |
| `TELEGRAM_BOT_TOKEN` | Telegram notifications | Optional; if omitted, Telegram alerts are skipped without failing the run. |
| `TELEGRAM_CHAT_ID` | Telegram notifications | Target chat or user ID for your Telegram bot. |

### Installation and Commands

```bash
# Install Node dependencies
npm ci

# Install Chromium (required for Kerala scanning and directory rebuilds)
npx playwright install --with-deps chromium

# Run unit tests (fast, no Playwright required)
npm test

# Run the Bangalore QA scanner
node runBangaloreScan.js

# Run the Kerala QA scanner (use --limit for quick local checks)
node runKeralaScan.js --limit 10

# Rebuild the Kerala IT park company directory
npm run build-companies
```

### Muting Companies or Job URLs (`applied.json`)

Edit `applied.json` in the repository root (directly on GitHub or locally) to skip companies you have already applied to or want to ignore:

```json
{
  "ignoreCompanies": [
    "Mantle Solutions",
    "UST",
    "TCS"
  ],
  "ignoreUrls": [
    "https://example.com/careers/qa-engineer"
  ]
}
```

- `ignoreCompanies`: Matched case-insensitively on exact or whole-word boundaries (so `"UST"` blocks `"UST Global"` without blocking `"Trust"` or `"Custom"`).
- `ignoreUrls`: Normalized by lowercasing and stripping query parameters and trailing slashes before matching.
