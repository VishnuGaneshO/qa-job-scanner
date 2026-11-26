# 🚀 Kerala State-Wise QA Job Scanner & Discovery Engine

[![Node.js](https://img.shields.io/badge/Node.js-20.x-green.svg?logo=node.js)](https://nodejs.org/)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-blue.svg?logo=playwright)](https://playwright.dev/)
[![Groq API](https://img.shields.io/badge/Groq-Multi--Model_Fallback-orange.svg?logo=groq)](https://groq.com/)
[![Tavily](https://img.shields.io/badge/Search-Tavily_API-teal.svg)](https://tavily.com/)
[![GitHub Actions](https://img.shields.io/badge/CI%2FCD-GitHub_Actions-purple.svg?logo=github-actions)](https://github.com/features/actions)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](LICENSE)

An intelligent, autonomous state-wise job hunting engine designed to discover, verify, track, and delta-filter **Mid-to-Senior QA / SDET (3–6+ years)** job vacancies across Kerala, India.

It unifies **all 4 major Kerala IT Parks** (Infopark Kochi, Technopark Trivandrum, Cyberpark Kozhikode, and UL CyberPark) covering **980+ IT companies**, combined with **Tavily-powered statewide web discovery** for standalone offices across Kochi, Ernakulam, Trivandrum, Thiruvananthapuram, Kozhikode (Calicut), and remote Kerala/India.

Powered by **Playwright headless browsers**, **Groq Multi-Model Fallback** (`openai/gpt-oss-120b` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`), and a **delta-filtering engine** (`kerala_seen_jobs.json`) so only brand-new openings appear in daily reports.

---

## 📌 Architecture Overview

```mermaid
flowchart TD
    subgraph CI["GitHub Actions Workflow (kerala-scan.yml)"]
        CronDaily["Daily Cron (07:00 IST / 01:30 UTC) & workflow_dispatch"]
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
        Model1["Primary: openai/gpt-oss-120b"]
        Model2["Fallback 1: qwen/qwen3.8-27b"]
        Model3["Fallback 2: openai/gpt-oss-20b"]
        AutoRetry["429 Auto-Backoff & Retry Loop (Parsed Retry-After)"]
        StrictFilter["Strict JS Experience Match (Min <= 4 Yrs, Excludes 5+ & 0-2)"]
    end

    subgraph Delta["Deduplication & Delta Engine"]
        MergePhases["Merge & Deduplicate Phase 1 & Phase 2 Openings"]
        SeenCheck{"Check kerala_seen_jobs.json (URL & Company+Title Fingerprints)"}
        ExistingRole["Previously Seen Role -> Skipped from Latest"]
        NewRole["Brand-New Opening Detected!"]
    end

    subgraph Artifacts["Output Reports & Historical Archive"]
        LatestMD["KERALA_LATEST_ROLES.md (Brand-New Roles & Run Summary)"]
        LatestCSV["kerala_latest_qa_jobs.csv (Brand-New Roles Only)"]
        ArchiveCSV["kerala_jobs_archive.csv (Full Historical Archive)"]
        SeenDB["kerala_seen_jobs.json (Tracked Fingerprints)"]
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
    Model1 -- "429 Rate Limit" --> Model2
    Model2 -- "429 Rate Limit" --> Model3
    Model3 -- "All 429" --> AutoRetry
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

> **Target Profile:** 4 Years 5 Months Relevant Experience (Targeting Mid/Senior QA & SDET)  
> **Latest Openings Report:** [View KERALA_LATEST_ROLES.md](KERALA_LATEST_ROLES.md)  
> **Latest Openings CSV:** [View kerala_latest_qa_jobs.csv](kerala_latest_qa_jobs.csv)  
> **Historical Archive CSV:** [View kerala_jobs_archive.csv](kerala_jobs_archive.csv)  
> **AI Verification Engine:** Groq Multi-Model Engine (`openai/gpt-oss-120b` / `qwen/qwen3.8-27b` / `openai/gpt-oss-20b`)

---

## ✨ Key Features

- **Unified State-Wise Directory (4 Parks)**:
  Merges **Infopark** (409 companies), **Technopark** (499 companies), **Cyberpark Kozhikode** (76 companies), and **UL CyberPark** (47 companies) into `kerala_companies.json` (980+ unique companies), deduplicated by domain so multi-park employers (e.g. QBurst, Gritstone Technologies, Experion, Tata Elxsi) are only evaluated once.
- **Sequential Multi-Phase Pipeline**:
  Executes Phase 1 (Playwright 5-worker pool for park directories) and Phase 2 (Tavily search for non-park standalone IT offices) sequentially within a single process so they never compete for Groq's TPM rate limit.
- **Delta-Filtering & Seen-Job Memory (`kerala_seen_jobs.json`)**:
  Generates robust URL and title fingerprints for every verified vacancy. If an opening was already found in earlier runs, it is filtered out so **`KERALA_LATEST_ROLES.md` and `kerala_latest_qa_jobs.csv` contain ONLY brand-new openings**.
- **Permanent Historical Archive (`kerala_jobs_archive.csv`)**:
  Brand-new roles are automatically appended to the permanent historical archive with first-seen timestamps.
- **Groq Multi-Model Fallback & 429 Backoff**:
  Cascades through 3 free Groq models (`openai/gpt-oss-120b` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`), each with its own separate 8,000 TPM bucket. Dynamically parses the `retry-after` header if all models are temporarily busy.
- **Strict Post-AI Experience Filtering (4y 5m Match)**:
  Extracts exact `experienceText`, `minYears`, and `maxYears`. In JavaScript, strictly excludes roles requiring `>= 5` minimum years or `<= 2` maximum years, retaining 4-7, 2-8, 3-5, 3+, 4+, and unstated roles while discarding freshers, interns, and lead/managerial positions exceeding the candidate profile.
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
| **Orchestration** | GitHub Actions | Daily cron workflow (`kerala-scan.yml`) with concurrency-safe git push |
| **Data & Tracking** | JSON, CSV, Markdown | Delta tracking, historical archive, and human-readable dashboards |

---

## 📂 Project Structure

```text
infopark-qa-scanner/
├── .github/
│   └── workflows/
│       └── kerala-scan.yml            # Unified daily scan & discovery workflow (07:00 IST)
├── buildKeralaCompanies.js            # Scrapes Cyberpark & UL Cyberpark, merges 4 parks
├── runKeralaScan.js                   # Unified runner: Phase 1 (Parks) + Phase 2 (Web) + Delta
├── groqHelper.js                      # Multi-model fallback, rate limiting & 429 auto-retry
├── kerala_companies.json              # Unified directory of 980+ companies across 4 parks
├── infopark_companies.json            # Infopark company directory
├── technopark_companies.json          # Technopark company directory
├── kerala_seen_jobs.json              # Delta database tracking previously seen openings
├── KERALA_LATEST_ROLES.md             # Output: Markdown dashboard of brand-new roles
├── kerala_latest_qa_jobs.csv          # Output: CSV of brand-new roles from the latest run
├── kerala_jobs_archive.csv            # Output: Permanent historical archive of all roles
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
node buildKeralaCompanies.js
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
5. In the **Actions** tab of your repository, the **Kerala QA Job Scanner** workflow runs automatically daily at 7:00 AM IST (`cron: '30 1 * * *'`) and can also be triggered manually via **workflow_dispatch**.

---

## 📄 License

This project is licensed under the [ISC License](LICENSE).
