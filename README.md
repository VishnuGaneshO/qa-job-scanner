# 🚀 Automated IT Park QA Job Scanner

[![Node.js](https://img.shields.io/badge/Node.js-20.x-green.svg?logo=node.js)](https://nodejs.org/)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-blue.svg?logo=playwright)](https://playwright.dev/)
[![Gemini API](https://img.shields.io/badge/Google_Gemini-3.8_Flash-orange.svg?logo=google)](https://ai.google.dev/)
[![GitHub Actions](https://img.shields.io/badge/CI%2FCD-GitHub_Actions-purple.svg?logo=github-actions)](https://github.com/features/actions)
[![License: ISC](https://img.shields.io/badge/License-ISC-yellow.svg)](LICENSE)

An intelligent, autonomous end-to-end job hunting engine designed to discover, extract, verify, and track **Mid-to-Senior QA / SDET (3–6+ years)** job vacancies across 900+ companies hosted in **Infopark (Kochi)** and **Technopark (Thiruvananthapuram)**.

Powered by **Playwright headless browsers**, **Google Gemini 3.8 Flash** structured verification, and fully isolated **GitHub Actions** daily cron pipelines.

---

## 📌 Architecture Overview

```mermaid
flowchart TD
    subgraph CI["GitHub Actions (Daily Automation)"]
        CronInfopark["Infopark Workflow (07:00 IST)"]
        CronTechno["Technopark Workflow (07:30 IST)"]
    end

    subgraph Engine["Scanner Engine (scanner.js)"]
        TargetSelect["Target Selector: infopark / technopark"]
        WorkerPool["Playwright Concurrency Pool (5 Workers)"]
        HardTimeout["30-Second Hard Timeout Guard (Promise.race)"]
        CareerFinder["Career & ATS Page Discovery (Zoho, Keka, Darwinbox, etc.)"]
        IframeExtract["Deep Text & Link Extractor (Main DOM + Embedded ATS Iframes)"]
        RegexGate{"Pre-Filter Regex (QA / SDET / Automation Keywords)"}
    end

    subgraph AI["Gemini Verification"]
        GeminiFlash["Gemini 3.8 Flash (Structured JSON Schema)"]
        AIFilter["Strict Filter: 3-6+ Yrs Mid/Senior QA (Excludes Freshers, Interns, Directors)"]
    end

    subgraph Output["Artifacts & Version Control"]
        InfoparkArtifacts["infopark_qa_job_results.csv & INFOPARK_OPEN_ROLES.md"]
        TechnoparkArtifacts["technopark_qa_job_results.csv & TECHNOPARK_OPEN_ROLES.md"]
        GitPush["3-Attempt Retry Loop (git pull --rebase && git push)"]
    end

    CronInfopark --> TargetSelect
    CronTechno --> TargetSelect
    TargetSelect --> WorkerPool
    WorkerPool --> HardTimeout
    HardTimeout --> CareerFinder
    CareerFinder --> IframeExtract
    IframeExtract --> RegexGate
    RegexGate -- "No QA Mentions" --> Skip["Skip Company"]
    RegexGate -- "QA Mentions Found" --> GeminiFlash
    GeminiFlash --> AIFilter
    AIFilter --> InfoparkArtifacts
    AIFilter --> TechnoparkArtifacts
    InfoparkArtifacts --> GitPush
    TechnoparkArtifacts --> GitPush
```

---

## ✨ Key Features

- **Decoupled Multi-Park Workflows**:
  Runs dedicated, independent workflows for **Infopark** (409 companies) and **Technopark** (499 companies). Both pipelines execute without collisions or shared output files.
- **Strict Career & ATS Hunting**:
  Bypasses homepages and corporate marketing pages. Identifies true career boards including third-party ATS platforms (*Zoho Recruit, Darwinbox, Keka, Lever, Greenhouse, Workable, BambooHR, Personio*), inspecting both top-level navigation and embedded `<iframe>` elements.
- **Fast Pre-Filter + AI Verification**:
  Saves token costs and execution time by running a regex pre-filter before calling **Gemini 3.8 Flash**. The AI validates that roles are currently active, ignores service descriptions or blog posts, extracts direct application links, and enforces a strict experience filter (**3–6+ years**, excluding fresher/intern and high-level director roles).
- **Hard 30-Second Timeout Protection**:
  Guards against frozen websites, broken redirects, and unresponsive third-party job widgets using `Promise.race` and context-level teardown.
- **Automated CI/CD with Concurrency Resilience**:
  Scheduled daily runs via GitHub Actions. Push steps include a 3-attempt automated rebase-and-retry loop (`for i in 1 2 3; do git pull --rebase origin main && git push && break || sleep 5; done`) to prevent conflicts even when multiple jobs complete simultaneously.
- **Clean, Portfolio-Ready Outputs**:
  Generates clean CSV data alongside beautifully formatted Markdown dashboards displaying verified job titles, required experience, and direct application links.

---

## 🛠️ Tech Stack

| Component | Technology | Description |
| :--- | :--- | :--- |
| **Runtime** | Node.js (v20+) | High-performance asynchronous JavaScript runtime |
| **Browser Automation** | Playwright Chromium | Headless browser management, DOM evaluation, iframe traversal |
| **AI Verification** | Google Gemini 3.8 Flash (`@google/genai`) | Structured JSON extraction, experience analysis, vacancy filtering |
| **Orchestration** | GitHub Actions | Scheduled daily cron triggers and automated Git publishing |
| **Output Formats** | Markdown & CSV | Human-readable dashboards and structured tabular datasets |

---

## 📂 Project Structure

```text
infopark-qa-scanner/
├── .github/
│   └── workflows/
│       ├── infopark-scan.yml          # Infopark daily scan pipeline (07:00 IST)
│       └── technopark-scan.yml        # Technopark daily scan pipeline (07:30 IST)
├── getCompanies.js                    # Scrapes company directory from infopark.in
├── getTechnoparkCompanies.js          # Scrapes company directory from technopark.in
├── infopark_companies.json            # Cached directory of 400+ Infopark companies
├── technopark_companies.json          # Cached directory of 490+ Technopark companies
├── scanner.js                         # Unified scanning engine (Playwright + Gemini API)
├── infopark_qa_job_results.csv        # Output: Confirmed Infopark QA roles (CSV)
├── INFOPARK_OPEN_ROLES.md             # Output: Infopark report & markdown job table
├── technopark_qa_job_results.csv      # Output: Confirmed Technopark QA roles (CSV)
├── TECHNOPARK_OPEN_ROLES.md           # Output: Technopark report & markdown job table
├── package.json                       # Dependencies and project metadata
└── README.md                          # Project documentation
```

---

## 🚀 Setup & Usage Instructions

### 1. Prerequisites
- **Node.js**: v20 or newer installed
- **Git**
- **Google Gemini API Key**: Obtain a key from [Google AI Studio](https://aistudio.google.com/)

### 2. Installation
Clone the repository and install dependencies:
```bash
git clone https://github.com/VishnuGaneshO/qa-job-scanner.git
cd qa-job-scanner
npm install
npx playwright install --with-deps chromium
```

### 3. Configure API Key
Set your Gemini API key in your terminal session:

**Windows (PowerShell):**
```powershell
$env:GEMINI_API_KEY="your-gemini-api-key-here"
```

**Linux / macOS:**
```bash
export GEMINI_API_KEY="your-gemini-api-key-here"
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
4. Set Name to `GEMINI_API_KEY` and Value to your Google AI Studio API key.
5. In the **Actions** tab of your repository, you can manually trigger either:
   - **Infopark Career Workflow**
   - **Technopark Career Workflow**

Both workflows run automatically on schedule and commit updated Markdown and CSV reports directly back to the `main` branch.

---

## 📄 License

This project is licensed under the [ISC License](LICENSE).
