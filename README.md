# 🚀 Automated IT Park QA Job Scanner

[![Node.js](https://img.shields.io/badge/Node.js-20.x-green.svg?logo=node.js)](https://nodejs.org/)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-blue.svg?logo=playwright)](https://playwright.dev/)
[![Groq API](https://img.shields.io/badge/Groq-Multi--Model_Fallback-orange.svg?logo=groq)](https://groq.com/)
[![GitHub Actions](https://img.shields.io/badge/CI%2FCD-GitHub_Actions-purple.svg?logo=github-actions)](https://github.com/features/actions)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](LICENSE)

An intelligent, autonomous end-to-end job hunting engine designed to discover, extract, verify, and track **Mid-to-Senior QA / SDET (3–6+ years)** job vacancies across 900+ companies hosted in **Infopark (Kochi)** and **Technopark (Thiruvananthapuram)**, plus web-discovered off-park IT employers across Kerala.

Powered by **Playwright headless browsers**, **Tavily Search API**, **Groq Multi-Model Fallback** (`openai/gpt-oss-120b` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`) structured verification, and fully isolated **GitHub Actions** daily cron pipelines.

---

## 📌 Architecture Overview

```mermaid
flowchart TD
    subgraph CI["GitHub Actions (Daily Automation)"]
        CronInfopark["Infopark Workflow (07:00 IST)"]
        CronTechno["Technopark Workflow (07:30 IST)"]
        CronKerala["Kerala Discovery Workflow (08:00 IST)"]
    end

    subgraph Engine["Scanner & Discovery Engine"]
        TargetSelect["Target Selector: infopark / technopark"]
        TavilySearch["Tavily Search API (4 Focused Kerala Queries + Raw Text)"]
        WorkerPool["Playwright Concurrency Pool (5 Workers)"]
        HardTimeout["30-Second Hard Timeout Guard (Promise.race)"]
        CareerFinder["Career & ATS Page Discovery (Zoho, Keka, Darwinbox, etc.)"]
        DirectJdReader["Direct QA Link Inspection (Reads Full JD if Unstated)"]
        RegexGate{"Pre-Filter Regex (QA / SDET Keywords)"}
        SnippetTrim["Focused Text Trimmer (~2,500 Chars + Max 15 Links)"]
    end

    subgraph AI["Groq Resilience Engine (groqHelper.js)"]
        PacingDelay["4-Second Inter-Call Pacing Queue"]
        Model1["Primary: openai/gpt-oss-120b"]
        Model2["Fallback 1: qwen/qwen3.8-27b"]
        Model3["Fallback 2: openai/gpt-oss-20b"]
        AutoRetry["429 Backoff & Auto-Retry Loop (Parsed Retry-After)"]
        AIFilter["Strict JS Experience Filter (Min <= 4 Yrs, Excludes 5+ & 0-2)"]
    end

    subgraph Output["Artifacts & Version Control"]
        InfoparkArtifacts["infopark_qa_job_results.csv & INFOPARK_OPEN_ROLES.md"]
        TechnoparkArtifacts["technopark_qa_job_results.csv & TECHNOPARK_OPEN_ROLES.md"]
        KeralaArtifacts["kerala_discovered_qa_jobs.csv & KERALA_DISCOVERED_ROLES.md"]
        GitPush["3-Attempt Retry Loop (git pull --rebase && git push)"]
    end

    CronInfopark --> TargetSelect
    CronTechno --> TargetSelect
    TargetSelect --> WorkerPool
    WorkerPool --> HardTimeout
    HardTimeout --> CareerFinder
    CareerFinder --> DirectJdReader
    DirectJdReader --> RegexGate
    RegexGate -- "No QA Mentions" --> Skip["Skip Company"]
    RegexGate -- "QA Mentions Found" --> SnippetTrim

    CronKerala --> TavilySearch
    TavilySearch --> SnippetTrim

    SnippetTrim --> PacingDelay
    PacingDelay --> Model1
    Model1 -- "429 TPM Limit" --> Model2
    Model2 -- "429 TPM Limit" --> Model3
    Model3 -- "All 429" --> AutoRetry
    AutoRetry --> Model1

    Model1 --> AIFilter
    Model2 --> AIFilter
    Model3 --> AIFilter

    AIFilter --> InfoparkArtifacts
    AIFilter --> TechnoparkArtifacts
    AIFilter --> KeralaArtifacts

    InfoparkArtifacts --> GitPush
    TechnoparkArtifacts --> GitPush
    KeralaArtifacts --> GitPush
```

---

<!-- LATEST_ROLES_START -->
## 📊 Live Verified QA Openings Dashboard

> **Target Profile:** 4 Years 5 Months Relevant Experience (Targeting Mid/Senior QA & SDET)  
> **Infopark Openings:** [View Report](INFOPARK_OPEN_ROLES.md) | **Technopark Openings:** [View Report](TECHNOPARK_OPEN_ROLES.md) | **Off-Park Discovery:** [View Report](KERALA_DISCOVERED_ROLES.md)  
> **AI Verification Engine:** Groq Multi-Model Engine (`openai/gpt-oss-120b` / `qwen/qwen3.8-27b` / `openai/gpt-oss-20b`)

For individual park listings and raw CSV datasets, view [INFOPARK_OPEN_ROLES.md](INFOPARK_OPEN_ROLES.md), [TECHNOPARK_OPEN_ROLES.md](TECHNOPARK_OPEN_ROLES.md), and [KERALA_DISCOVERED_ROLES.md](KERALA_DISCOVERED_ROLES.md).
<!-- LATEST_ROLES_END -->

---

## ✨ Key Features

- **Decoupled Multi-Park Workflows**:
  Runs dedicated, independent workflows for **Infopark** (409 companies), **Technopark** (499 companies), and **Kerala Web Discovery** (independent off-park employers). All pipelines execute with zero collisions or shared output files.
- **Strict Career & ATS Hunting**:
  Bypasses homepages and corporate marketing pages. Identifies true career boards including third-party ATS platforms (*Zoho Recruit, Darwinbox, Keka, Lever, Greenhouse, Workable, BambooHR, Personio*), inspecting both top-level navigation and embedded `<iframe>` elements.
- **Groq Multi-Model Fallback & 429 Resilience**:
  Maintains an ordered cascade of free Groq models (`openai/gpt-oss-120b` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-20b`), each with its own separate 8,000 TPM bucket. If a 429 error occurs, the request instantly cascades to the next model. If all models are rate-limited, it automatically parses the `retry-after` header and re-attempts up to 2 full cycles.
- **Token Optimization & 4s Inter-Call Pacing**:
  Extracted JD text is trimmed to the most relevant ~2,500 characters (preserving title, location, and paragraphs mentioning requirements, skills, and experience), with max 15 links and `max_tokens: 450` to prevent exhausting TPM limits.
- **Strict Post-AI Experience Filtering (4y 5m Match)**:
  Extracts exact `experienceText`, `minYears`, and `maxYears`. In JavaScript, strictly excludes roles requiring `>= 5` minimum years or `<= 2` maximum years, retaining 4-7, 2-8, 3-5, 3+, 4+, and unstated roles while discarding freshers, interns, and director positions.
- **Run Summary & Error Transparency**:
  Every generated report (`INFOPARK_OPEN_ROLES.md`, `TECHNOPARK_OPEN_ROLES.md`, and `KERALA_DISCOVERED_ROLES.md`) surfaces a concise Run Summary block at the top showing execution status and error counts. Any runtime API issues or scraping warnings are automatically deduplicated and logged in a structured table.
- **Hard 30-Second Timeout Protection**:
  Guards against frozen websites, broken redirects, and unresponsive third-party job widgets using `Promise.race` and context-level teardown.
- **Automated CI/CD with Concurrency Resilience**:
  Scheduled daily runs via GitHub Actions. Push steps include a 3-attempt automated rebase-and-retry loop (`for i in 1 2 3; do git pull --rebase origin main && git push && break || sleep 5; done`) to prevent conflicts even when multiple jobs complete simultaneously.

---

## 🛠️ Tech Stack

| Component | Technology | Description |
| :--- | :--- | :--- |
| **Runtime** | Node.js (v20+) | High-performance asynchronous JavaScript runtime |
| **Browser Automation** | Playwright Chromium | Headless browser management, DOM evaluation, iframe traversal |
| **Web Discovery** | Tavily Search API | Targeted web & direct ATS search across Kochi & Trivandrum |
| **AI Verification** | Groq Multi-Model Cascade via `groq-sdk` | `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-20b` |
| **Orchestration** | GitHub Actions | Scheduled daily cron triggers and automated Git publishing |
| **Output Formats** | Markdown & CSV | Human-readable dashboards and structured tabular datasets |

---

## 📂 Project Structure

```text
infopark-qa-scanner/
├── .github/
│   └── workflows/
│       ├── infopark-scan.yml          # Infopark daily scan pipeline (07:00 IST)
│       ├── technopark-scan.yml        # Technopark daily scan pipeline (07:30 IST)
│       └── kerala-discovery.yml       # Off-park web discovery pipeline (08:00 IST)
├── getCompanies.js                    # Scrapes company directory from infopark.in
├── getTechnoparkCompanies.js          # Scrapes company directory from technopark.in
├── groqHelper.js                      # Multi-model fallback, rate limiting & 429 auto-retry
├── infopark_companies.json            # Cached directory of 400+ Infopark companies
├── technopark_companies.json          # Cached directory of 490+ Technopark companies
├── scanner.js                         # Unified scanning engine (Playwright + Groq API)
├── discoverKeralaJobs.js              # Web discovery engine (Tavily + Groq API)
├── infopark_qa_job_results.csv        # Output: Confirmed Infopark QA roles (CSV)
├── INFOPARK_OPEN_ROLES.md             # Output: Infopark report & markdown job table
├── technopark_qa_job_results.csv      # Output: Confirmed Technopark QA roles (CSV)
├── TECHNOPARK_OPEN_ROLES.md           # Output: Technopark report & markdown job table
├── kerala_discovered_qa_jobs.csv      # Output: Confirmed Off-Park QA roles (CSV)
├── KERALA_DISCOVERED_ROLES.md         # Output: Off-Park report & markdown job table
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
Clone the repository and install dependencies:
```bash
git clone https://github.com/VishnuGaneshO/qa-job-scanner.git
cd qa-job-scanner
npm install
npx playwright install --with-deps chromium
```

### 3. Configure API Keys
Set your API keys in your terminal session:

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

### Test Runs (Using Limits)
Run test scans on a subset of companies to verify functionality quickly without scanning hundreds of sites:
```bash
# Test the first 5 Infopark companies
node scanner.js infopark --limit 5

# Test the first 5 Technopark companies
node scanner.js technopark --limit 5
```

### Full Local Scans
```bash
# Scan all Infopark companies
node scanner.js infopark

# Scan all Technopark companies
node scanner.js technopark

# Run off-park Kerala job discovery
node discoverKeralaJobs.js
```

### Refreshing Company Listings
To scrape and update the underlying company directories:
```bash
# Scrape Infopark directory
node getCompanies.js

# Scrape Technopark directory
node getTechnoparkCompanies.js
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
5. In the **Actions** tab of your repository, you can manually trigger:
   - **Infopark Career Workflow**
   - **Technopark Career Workflow**
   - **Kerala Web Discovery Workflow**

All workflows run automatically on schedule and commit updated Markdown and CSV reports directly back to the `main` branch.

---

## 📄 License

This project is licensed under the [ISC License](LICENSE).
