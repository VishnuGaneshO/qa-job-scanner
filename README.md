# 🚀 Kerala State-Wise QA Job Scanner & Discovery Engine

[![Node.js](https://img.shields.io/badge/Node.js-20.x-green.svg?logo=node.js)](https://nodejs.org/)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-blue.svg?logo=playwright)](https://playwright.dev/)
[![Groq API](https://img.shields.io/badge/Groq-Multi--Model_Fallback-orange.svg?logo=groq)](https://groq.com/)
[![Tavily](https://img.shields.io/badge/Search-Tavily_API-teal.svg)](https://tavily.com/)
[![GitHub Actions](https://img.shields.io/badge/CI%2FCD-GitHub_Actions-purple.svg?logo=github-actions)](https://github.com/features/actions)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](LICENSE)

An intelligent, autonomous state-wise job hunting engine designed to discover, verify, track, and delta-filter **Mid-to-Senior Software QA / SDET (3–6+ years)** job vacancies across Kerala, India.

It unifies **all 4 major Kerala IT Parks** (Infopark Kochi, Technopark Trivandrum, Cyberpark Kozhikode, and UL CyberPark) covering **980+ IT companies**, combined with **Tavily-powered statewide web discovery** for standalone offices across Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode (Calicut), and remote Kerala/India.

Powered by **Playwright headless browsers**, **Groq Multi-Model Fallback** (`openai/gpt-oss-120b` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`) with `reasoning_effort: "low"` and `max_tokens: 1000`, strict JavaScript post-filters blocking junior and non-software automation roles, and a **delta-filtering engine** (`kerala_seen_jobs.json`) outputting daily date-stamped results in `results/`.

---

## 📌 Architecture Overview

```mermaid
flowchart TD
    subgraph CI["GitHub Actions Workflow (kerala-scan.yml)"]
        CronDaily["Daily Cron (09:00 IST / 03:30 UTC) & workflow_dispatch"]
    end

    subgraph Phase1["Phase 1: IT Park Scanner (Playwright + Groq)"]
        LoadParks["Load kerala_companies.json (980+ Deduplicated Companies)"]
        PlaywrightPool["Playwright Concurrency Pool (5 Workers)"]
        HardTimeout["30s Hard Timeout Guard (Promise.race)"]
        CareerATS["Career & ATS Discovery (Zoho, Keka, Darwinbox, Lever, etc.)"]
        DeepJD["Deeper JD Inspection (Opens Specific Role Link)"]
        PrefilterRegex{"Pre-Filter Regex (QA / SDET Keywords)"}
    end

    subgraph Phase2["Phase 2: Statewide Web Discovery (Tavily + Groq)"]
        TavilySearch["Tavily Search API (4 Expanded Regional Queries + Raw Text)"]
        DedupWeb["URL Normalization & Candidate Filtering"]
    end

    subgraph AI["Groq Multi-Model Resilience Engine (groqHelper.js)"]
        PacingDelay["4-Second Sequential Queue Delay"]
        Model1["Primary: openai/gpt-oss-120b (reasoning_effort: low)"]
        Model2["Fallback 1: qwen/qwen3.8-27b"]
        Model3["Fallback 2: openai/gpt-oss-20b (reasoning_effort: low)"]
        AutoRetry["429 Auto-Backoff & Retry Loop (Parsed Retry-After)"]
        StrictFilter["Strict Software QA Filter (Blocks Junior & Non-Software Roles)"]
    end

    subgraph Delta["Deduplication & Delta Engine"]
        MergePhases["Merge & Deduplicate Phase 1 & Phase 2 Openings"]
        SeenCheck{"Check kerala_seen_jobs.json (URL & Company+Title Fingerprints)"}
        ExistingRole["Previously Seen Role -> Skipped from Latest"]
        NewRole["Brand-New Opening Detected!"]
    end

    subgraph Artifacts["Daily Dated Results & Persistent Archive"]
        LatestMD["results/KERALA_ROLES_YYYY-MM-DD.md"]
        LatestCSV["results/kerala_roles_YYYY-MM-DD.csv"]
        ArchiveCSV["kerala_jobs_archive.csv (Root Historical Archive)"]
        SeenDB["kerala_seen_jobs.json (Persistent Seen Jobs Database)"]
        GitPush["3-Attempt Push Retry Loop (git pull --rebase && git push)"]
    end

    CronDaily --> LoadParks
    LoadParks --> PlaywrightPool
    PlaywrightPool --> HardTimeout
    HardTimeout --> CareerATS
    CareerATS --> DeepJD
    DeepJD --> PrefilterRegex
    PrefilterRegex -- "No QA Mentions" --> Skip["Skip Company"]
    PrefilterRegex -- "QA Mentions Found" --> PacingDelay

    CronDaily --> TavilySearch
    TavilySearch --> DedupWeb
    DedupWeb --> PacingDelay

    PacingDelay --> Model1
    Model1 -- "429 Rate Limit / Error" --> Model2
    Model2 -- "429 Rate Limit / Error" --> Model3
    Model3 -- "All Rate-Limited" --> AutoRetry
    AutoRetry --> Model1

    Model1 --> StrictFilter
    Model2 --> StrictFilter
    Model3 --> StrictFilter

    StrictFilter --> MergePhases
    MergePhases --> SeenCheck

    SeenCheck -- "Already Tracked" --> ExistingRole
    SeenCheck -- "New Role" --> NewRole

    NewRole --> LatestMD
    NewRole --> LatestCSV
    NewRole --> ArchiveCSV
    NewRole --> SeenDB

    LatestMD --> GitPush
    LatestCSV --> GitPush
    ArchiveCSV --> GitPush
    SeenDB --> GitPush
```

---

## 📊 Live Verified QA Openings Dashboard

> **Target Profile:** 4 Years 5 Months Relevant Experience (Targeting Mid/Senior Software QA & SDET)  
> **Daily Reports Directory:** [Browse results/](results/)  
> **Historical Archive CSV:** [View kerala_jobs_archive.csv](kerala_jobs_archive.csv)  
> **AI Verification Engine:** Groq Multi-Model Engine (`openai/gpt-oss-120b` / `qwen/qwen3.8-27b` / `openai/gpt-oss-20b`) with `reasoning_effort: "low"` and 1,000 token completion budget

---

## ✨ Key Features

- **Unified State-Wise Directory (4 Parks)**:
  Merges **Infopark** (409 companies), **Technopark** (499 companies), **Cyberpark Kozhikode** (76 companies), and **UL CyberPark** (47 companies) into `kerala_companies.json` (980+ unique companies), deduplicated by domain so multi-park employers (e.g. QBurst, Gritstone Technologies, Experion, Tata Elxsi) are only evaluated once.
- **Strict Software QA & Anti-Junior Post-Filters**:
  - Exclusively targets **Software QA, Quality Analyst, Software Tester, Test Engineer, SDET, and Software Test Automation** (web, mobile, API, game, ERP/PoS).
  - Explicitly rejects hardware, mechanical, vehicle, automotive, industrial, PLC, robotics, or manufacturing automation roles.
  - Automatically drops any role with titles containing: `junior`, `jr.`, `jr `, `intern`, `trainee`, `fresher`, `entry level`, `entry-level`, `graduate`, `vehicle`, `automotive`, `mechanical`, `plc`, `scada`, `industrial automation`, `hardware test`, or `embedded`.
- **Groq Token Optimization & Reasoning Mode**:
  `max_tokens` / `max_completion_tokens` set to `1000` preventing JSON truncation errors (`json_validate_failed`), and `reasoning_effort: "low"` enabled for OpenAI OSS reasoning models to avoid internal reasoning token exhaustion.
- **Daily Date-Stamped Reports in `results/`**:
  Brand-new openings are archived per run into `results/KERALA_ROLES_<YYYY-MM-DD>.md` and `results/kerala_roles_<YYYY-MM-DD>.csv` (IST date key), while `kerala_seen_jobs.json` and `kerala_jobs_archive.csv` persist in the repository root.
- **Delta-Filtering & Seen-Job Memory (`kerala_seen_jobs.json`)**:
  Generates robust URL and title fingerprints for every verified vacancy so only genuinely new roles are reported each day.
- **Run Summary & Error Transparency**:
  Reports include a live IST timestamp, execution status, and a deduplicated `## Errors & Warnings` table for complete visibility into any network or scraping issues.

---

## 🛠️ Tech Stack

| Component | Technology | Description |
| :--- | :--- | :--- |
| **Runtime** | Node.js (v20+) | High-performance asynchronous JavaScript runtime |
| **Browser Automation** | Playwright Chromium | Headless browser management, DOM evaluation, iframe traversal |
| **Web Discovery** | Tavily Search API | Targeted web & direct ATS search across Kochi, Trivandrum & Kozhikode |
| **AI Verification** | Groq Multi-Model Cascade via `groq-sdk` | `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-20b` |
| **Orchestration** | GitHub Actions | Daily cron workflow (`kerala-scan.yml`) at 9:00 AM IST |
| **Data & Tracking** | JSON, CSV, Markdown | Delta tracking, historical archive, and human-readable dashboards |

---

## 📂 Project Structure

```text
infopark-qa-scanner/
├── .github/
│   └── workflows/
│       └── kerala-scan.yml            # Unified daily scan & discovery workflow (09:00 IST)
├── buildKeralaCompanies.js            # Scrapes Cyberpark & UL Cyberpark, merges 4 parks
├── runKeralaScan.js                   # Unified runner: Phase 1 (Parks) + Phase 2 (Web) + Delta
├── groqHelper.js                      # Multi-model fallback, 1000 max tokens & reasoning_effort
├── kerala_companies.json              # Unified directory of 980+ companies across 4 parks
├── infopark_companies.json            # Cached Infopark directory
├── technopark_companies.json          # Cached Technopark directory
├── kerala_seen_jobs.json              # Persistent delta database tracking seen openings
├── kerala_jobs_archive.csv            # Persistent historical archive of all discovered roles
├── results/                           # Daily dated scan reports
│   ├── KERALA_ROLES_YYYY-MM-DD.md     # Daily Markdown dashboard with Run Summary
│   └── kerala_roles_YYYY-MM-DD.csv    # Daily CSV of brand-new roles
├── package.json                       # Dependencies and project metadata
└── README.md                          # Project documentation
```

---

## 🚀 Setup & Usage Instructions

### 1. Prerequisites
- **Node.js**: v20 or newer installed
- **Git**
- **Groq API Key**: Obtain a free API key from [Groq Console](https://console.groq.com/keys)
- **Tavily API Key**: Obtain a free search key from [Tavily](https://tavily.com/)

### 2. Installation
```bash
git clone https://github.com/VishnuGaneshO/qa-job-scanner.git
cd qa-job-scanner
npm install
npx playwright install --with-deps chromium
```

### 3. Configure API Keys

**Windows (PowerShell):**
```powershell
$env:GROQ_API_KEY="your-groq-api-key-here"
$env:TAVILY_API_KEY="your-tavily-api-key-here"
```

**Linux / macOS:**
```bash
export GROQ_API_KEY="your-groq-api-key-here"
export TAVILY_API_KEY="your-tavily-api-key-here"
```

---

## 🧪 Running Scans Locally

### Test Run (Using Limits)
Run a quick test on the first 5 companies to verify functionality:
```bash
node runKeralaScan.js --limit 5
```

### Full Local Scan
Execute the full unified statewide pipeline:
```bash
node runKeralaScan.js
```

### Refreshing Company Listings
To re-scrape Cyberpark & UL CyberPark and re-merge all 4 parks into `kerala_companies.json`:
```bash
npm run build-companies
```

---

## ⚙️ GitHub Actions CI/CD Setup

To enable automated daily scans in your GitHub repository:

1. Navigate to your repository on GitHub.
2. Go to **Settings** > **Secrets and variables** > **Actions**.
3. Under **Repository secrets**, click **New repository secret**.
4. Add:
   - `GROQ_API_KEY`: Your Groq API key
   - `TAVILY_API_KEY`: Your Tavily Search API key
5. In the **Actions** tab of your repository, the **Kerala QA Job Scanner** workflow runs automatically daily at 9:00 AM IST (`cron: '30 3 * * *'`) and can also be triggered manually via **workflow_dispatch**.

---

## 📄 License

This project is licensed under the [ISC License](LICENSE).
