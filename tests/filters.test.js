const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isExperienceMatch,
  isBlockedJobTitle,
  isQaTitleCandidate
} = require('../filterHelpers.js');
const {
  reloadAppliedConfig,
  isCompanyIgnored,
  isUrlIgnored,
  shouldIgnoreJob
} = require('../appliedFilter.js');
const { pruneExpiredSeenJobs } = require('../cleanupHelper.js');

describe('Experience Filter (isExperienceMatch)', () => {
  it('accepts 4-7 years, 2-8 years, 3-5 years, and unstated experience', () => {
    assert.equal(isExperienceMatch({ jobTitle: 'QA Engineer', minYears: 4, maxYears: 7 }), true);
    assert.equal(isExperienceMatch({ jobTitle: 'QA Engineer', minYears: 2, maxYears: 8 }), true);
    assert.equal(isExperienceMatch({ jobTitle: 'QA Engineer', minYears: 3, maxYears: 5 }), true);
    assert.equal(isExperienceMatch({ jobTitle: 'QA Engineer', minYears: null, maxYears: null }), true);
  });

  it('strictly rejects 5+ years, 6-10 years, and 0-2 years', () => {
    assert.equal(isExperienceMatch({ jobTitle: 'Lead QA Engineer', minYears: 5, maxYears: null }), false);
    assert.equal(isExperienceMatch({ jobTitle: 'Senior SDET', minYears: 6, maxYears: 10 }), false);
    assert.equal(isExperienceMatch({ jobTitle: 'QA Tester', minYears: 0, maxYears: 2 }), false);
  });
});

describe('Title Filter (isBlockedJobTitle & isQaTitleCandidate)', () => {
  it('accepts Quality Analyst, SDET, and Software Test Automation Engineer', () => {
    assert.equal(isBlockedJobTitle('Quality Analyst'), false);
    assert.equal(isBlockedJobTitle('SDET'), false);
    assert.equal(isBlockedJobTitle('Software Test Automation Engineer'), false);

    assert.equal(isQaTitleCandidate('Quality Analyst'), true);
    assert.equal(isQaTitleCandidate('SDET'), true);
    assert.equal(isQaTitleCandidate('Software Test Automation Engineer'), true);
  });

  it('strictly rejects Junior QA, QA Intern, Trainee Tester, Vehicle Automation Engineer, and Embedded Test Engineer', () => {
    assert.equal(isBlockedJobTitle('Junior QA'), true);
    assert.equal(isBlockedJobTitle('QA Intern'), true);
    assert.equal(isBlockedJobTitle('Trainee Tester'), true);
    assert.equal(isBlockedJobTitle('Vehicle Automation Engineer'), true);
    assert.equal(isBlockedJobTitle('Embedded Test Engineer'), true);

    assert.equal(isQaTitleCandidate('Junior QA'), false);
    assert.equal(isQaTitleCandidate('QA Intern'), false);
    assert.equal(isQaTitleCandidate('Trainee Tester'), false);
    assert.equal(isQaTitleCandidate('Vehicle Automation Engineer'), false);
    assert.equal(isQaTitleCandidate('Embedded Test Engineer'), false);
  });
});

describe('Applied Filter (appliedFilter.js)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'applied-unit-'));
    const customAppliedPath = path.join(tmpDir, 'applied.json');
    fs.writeFileSync(
      customAppliedPath,
      JSON.stringify({
        ignoreCompanies: ['UST', 'Mantle Solutions'],
        ignoreUrls: [
          'https://Example.COM/careers/senior-qa/?utm_source=tavily&ref=123',
          'https://jobs.lever.co/acme/abc-123/'
        ]
      }),
      'utf8'
    );
    reloadAppliedConfig(customAppliedPath);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    reloadAppliedConfig();
  });

  it('performs case-insensitive whole-word matching without false positives on substrings', () => {
    assert.equal(isCompanyIgnored('UST'), true);
    assert.equal(isCompanyIgnored('ust'), true);
    assert.equal(isCompanyIgnored('UST Global'), true);
    assert.equal(isCompanyIgnored('  mantle   solutions '), true);

    assert.equal(isCompanyIgnored('Trust'), false);
    assert.equal(isCompanyIgnored('Custom'), false);
    assert.equal(isCompanyIgnored('Trusted Tech Labs'), false);
  });

  it('normalizes URLs by lowercasing and stripping trailing slashes and query params', () => {
    assert.equal(isUrlIgnored('https://example.com/careers/senior-qa'), true);
    assert.equal(isUrlIgnored('HTTPS://EXAMPLE.COM/careers/senior-qa/'), true);
    assert.equal(isUrlIgnored('https://jobs.lever.co/acme/abc-123?source=web'), true);
    assert.equal(isUrlIgnored('https://example.com/careers/other-role'), false);

    assert.equal(
      shouldIgnoreJob({
        companyName: 'Trust',
        directJobUrl: 'https://example.com/careers/senior-qa?foo=bar',
        sourceUrl: 'https://other.com/job'
      }),
      true
    );
    assert.equal(
      shouldIgnoreJob({
        companyName: 'Custom',
        directJobUrl: 'https://example.com/careers/other-role',
        sourceUrl: 'https://other.com/job'
      }),
      false
    );
  });
});

describe('Seen Jobs 60-Day Expiry (pruneExpiredSeenJobs)', () => {
  it('prunes entries strictly older than 60 days and stamps legacy entries missing a date', () => {
    const entries = [
      { urlKey: 'old-61d', firstSeen: '2026-09-29T10:00:00.000Z' }, // 62d old vs 2026-11-30
      { urlKey: 'boundary-60d', firstSeen: '2026-10-01' },          // 60d old -> keep
      { urlKey: 'recent-5d', seenAt: '2026-11-25T12:00:00.000Z' },  // 5d old -> keep
      { urlKey: 'legacy-no-date', companyName: 'Legacy Co' }        // missing date -> stamp
    ];

    const { activeSeenJobs, prunedCount, stampedCount } = pruneExpiredSeenJobs(entries, '2026-11-30', 60);
    assert.equal(prunedCount, 1);
    assert.equal(stampedCount, 1);
    assert.equal(activeSeenJobs.length, 3);
    assert.equal(activeSeenJobs.some(e => e.urlKey === 'old-61d'), false);
    assert.equal(activeSeenJobs.some(e => e.urlKey === 'boundary-60d'), true);
    assert.equal(activeSeenJobs.some(e => e.urlKey === 'recent-5d'), true);

    const legacy = activeSeenJobs.find(e => e.urlKey === 'legacy-no-date');
    assert.equal(legacy.firstSeen, '2026-11-30');
  });
});


const { isJobFresh } = require('../atsHelper');
const {
  MIN_MATCH_SCORE,
  meetsMatchScoreThreshold,
  extractHrEmail,
  isPortalListingActive
} = require('../filterHelpers');

describe('isJobFresh (14-day window across ATS platforms)', () => {
  const fixedNow = Date.UTC(2026, 11, 12, 12, 0, 0); // 2026-12-12T12:00:00Z

  it('accepts ISO, epoch ms, and YYYY-MM-DD dates within 14 days', () => {
    assert.equal(isJobFresh('2026-12-10T09:00:00Z', fixedNow), true);
    assert.equal(isJobFresh('2026-11-29', fixedNow), true); // 13.5 days ago
    assert.equal(isJobFresh(fixedNow - 10 * 24 * 60 * 60 * 1000, fixedNow), true);
    assert.equal(isJobFresh('Posted Today', fixedNow), true);
    assert.equal(isJobFresh('Posted Yesterday', fixedNow), true);
    assert.equal(isJobFresh('Posted 14 Days Ago', fixedNow), true);
  });

  it('rejects dates strictly older than 14 days and Workday 30+ markers', () => {
    assert.equal(isJobFresh('2026-11-20T09:00:00Z', fixedNow), false);
    assert.equal(isJobFresh('2026-11-15', fixedNow), false);
    assert.equal(isJobFresh(fixedNow - 15 * 24 * 60 * 60 * 1000, fixedNow), false);
    assert.equal(isJobFresh('Posted 15 Days Ago', fixedNow), false);
    assert.equal(isJobFresh('Posted 30+ Days Ago', fixedNow), false);
  });
});

describe('extractHrEmail', () => {
  it('extracts company HR email and prefers HR/career prefixes', () => {
    const jd = 'Contact sales@acme.io or send your resume to careers@acme.io today.';
    assert.equal(extractHrEmail(jd), 'careers@acme.io');
  });

  it('extracts mailto links while stripping query params', () => {
    const email = extractHrEmail('Apply online', ['mailto:Talent@Company.in?subject=QA%20Role']);
    assert.equal(email, 'talent@company.in');
  });

  it('excludes generic IT park contact emails and noreply addresses', () => {
    const jd = 'Support: info@ulcyberpark.com, info@infopark.in, noreply@acme.io';
    assert.equal(extractHrEmail(jd, ['mailto:info@technopark.org']), '');
  });
});

describe('meetsMatchScoreThreshold (>= 45 cutoff)', () => {
  it('accepts scores >= 45 and rejects scores < 45', () => {
    assert.equal(MIN_MATCH_SCORE, 45);
    assert.equal(meetsMatchScoreThreshold({ matchScore: 75 }), true);
    assert.equal(meetsMatchScoreThreshold({ matchScore: 45 }), true);
    assert.equal(meetsMatchScoreThreshold({ matchScore: 44 }), false);
    assert.equal(meetsMatchScoreThreshold({ matchScore: 0 }), false);
    assert.equal(meetsMatchScoreThreshold({}), false);
  });
});

describe('isPortalListingActive (Kerala IT park date gate)', () => {
  const fixedNow = Date.UTC(2026, 11, 12, 6, 0, 0); // 2026-12-12 IST morning

  it('accepts listings with future or today closing date', () => {
    assert.equal(isPortalListingActive({ closingDateStr: '19,Dec 2026' }, fixedNow), true);
    assert.equal(isPortalListingActive({ closingDateStr: '12-12-2026' }, fixedNow), true);
  });

  it('rejects listings whose closing date has passed', () => {
    assert.equal(isPortalListingActive({ closingDateStr: '10-Dec-2026' }, fixedNow), false);
    assert.equal(isPortalListingActive({ closingDateStr: '11-12-2026' }, fixedNow), false);
  });

  it('falls back to 14-day posted window when no closing date exists', () => {
    assert.equal(isPortalListingActive({ postedDateStr: 'December 5, 2026' }, fixedNow), true);
    assert.equal(isPortalListingActive({ postedDateStr: 'November 20, 2026' }, fixedNow), false);
  });
});


const { buildTelegramMessages } = require('../telegramHelper');

describe('buildTelegramMessages warning/error formatting', () => {
  it('renders a single clean alert line instead of [object Object] when error objects exist', () => {
    const messages = buildTelegramMessages({
      stateName: 'Bangalore',
      dateStr: '2026-12-12',
      newJobs: [],
      errors: [
        { type: 'ATS Fetch Warning', target: 'Bangalore ATS', message: 'SOTI (workday): HTTP 429' },
        { type: 'Groq API Error', target: 'Acme - QA', message: 'Timeout' }
      ],
      reportUrl: 'https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/BANGALORE_ROLES_2026-12-12.md'
    });

    assert.equal(messages.length, 1);
    assert.equal(messages[0].includes('[object Object]'), false);
    assert.equal(
      messages[0].includes(
        '⚠️ Alert: 2 warning(s)/error(s) occurred during this run. Check GitHub Actions logs for details.'
      ),
      true
    );
  });

  it('omits the alert line completely when there are 0 warnings/errors', () => {
    const messages = buildTelegramMessages({
      stateName: 'Kerala',
      dateStr: '2026-12-12',
      newJobs: [
        {
          companyName: 'Acme Corp',
          jobTitle: 'Quality Analyst',
          experienceRequired: '4-6 years',
          park: 'Infopark Kochi',
          matchScore: 85,
          directJobUrl: 'https://acme.example.com/careers/qa'
        }
      ],
      errors: [],
      reportUrl: 'https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/KERALA_ROLES_2026-12-12.md'
    });

    assert.equal(messages.length, 1);
    assert.equal(messages[0].includes('⚠️ Alert:'), false);
  });
});


const {
  splitBaseResumeTex,
  extractDocumentBody,
  countTextbfTags,
  preparePreambleForTectonic,
  buildResumeTailoringPrompt,
  MIN_TEXTBF_COUNT
} = require('../resumeHelper');

describe('resumeHelper preamble locking, Tectonic XeTeX fix, and bold count', () => {
  it('locks original preamble and discards any preamble emitted by Gemini', () => {
    const baseTex = [
      '\\documentclass[10pt, letterpaper]{article}',
      '\\usepackage[T1]{fontenc}',
      '\\usepackage{charter}',
      '\\begin{document}',
      'Original body',
      '\\end{document}'
    ].join('\n');

    const { originalPreamble } = splitBaseResumeTex(baseTex);
    assert.equal(originalPreamble.includes('\\usepackage{charter}'), true);
    assert.equal(originalPreamble.includes('\\begin{document}'), false);

    const geminiOutput = [
      '```latex',
      'Here is your updated resume:',
      '\\documentclass{article}',
      '\\usepackage{lmodern}',
      '\\begin{document}',
      'Tailored \\textbf{Quality Analyst} body',
      '\\end{document}',
      '```'
    ].join('\n');

    const bodyOnly = extractDocumentBody(geminiOutput);
    assert.equal(bodyOnly.startsWith('\\begin{document}'), true);
    assert.equal(bodyOnly.includes('\\usepackage{lmodern}'), false);
    assert.equal(bodyOnly.endsWith('\\end{document}'), true);
  });

  it('prepares legacy charter/fontenc/inputenc preambles cleanly for Tectonic XeTeX bold rendering', () => {
    const legacyPreamble = [
      '\\documentclass[10pt, letterpaper]{article}',
      '\\usepackage[utf8]{inputenc}',
      '\\usepackage[T1]{fontenc}',
      '\\usepackage{charter}',
      '\\usepackage{titlesec}'
    ].join('\n');

    const { preamble, detected, changes } = preparePreambleForTectonic(legacyPreamble);
    assert.equal(detected.includes('charter'), true);
    assert.equal(preamble.includes('inputenc'), false);
    assert.equal(preamble.includes('fontenc'), false);
    assert.equal(preamble.includes('\\usepackage{XCharter}'), true);
    assert.equal(preamble.includes('\\usepackage{titlesec}'), true);
    assert.equal(changes.length >= 2, true);
  });

  it('removes conflicting fontenc when fontspec is already active', () => {
    const mixedPreamble = [
      '\\documentclass{article}',
      '\\usepackage{fontspec}',
      '\\usepackage[T1]{fontenc}',
      '\\setmainfont{Liberation Serif}'
    ].join('\n');

    const { preamble } = preparePreambleForTectonic(mixedPreamble);
    assert.equal(preamble.includes('fontspec'), true);
    assert.equal(preamble.includes('fontenc'), false);
    assert.equal(preamble.includes('\\setmainfont{Liberation Serif}'), true);
  });

  it('counts \\textbf{ tags accurately and includes concrete bold examples in prompt', () => {
    assert.equal(MIN_TEXTBF_COUNT, 12);
    assert.equal(countTextbfTags('\\textbf{A} plain \\textbf{B}'), 2);

    const prompt = buildResumeTailoringPrompt(
      { companyName: 'Acme', jobTitle: 'Quality Analyst', matchingSkills: ['Selenium', 'SQL'] },
      '\\begin{document}\\end{document}',
      { previousBoldCount: 5 }
    );
    assert.equal(prompt.includes('CRITICAL RETRY CORRECTION'), true);
    assert.equal(prompt.includes('\\textbf{Quality Analyst}'), true);
    assert.equal(prompt.includes('Automated Testing'), true);
  });
});


const { isChennaiOrIndiaRemote } = require('../filterHelpers');

describe('isChennaiOrIndiaRemote location filter', () => {
  it('accepts Chennai, Tamil Nadu, OMR/Siruseri hubs, and India Remote', () => {
    assert.equal(isChennaiOrIndiaRemote('Chennai, Tamil Nadu, India'), true);
    assert.equal(isChennaiOrIndiaRemote('Tamil Nadu, India'), true);
    assert.equal(isChennaiOrIndiaRemote('OMR, Sholinganallur'), true);
    assert.equal(isChennaiOrIndiaRemote('Siruseri IT Park'), true);
    assert.equal(isChennaiOrIndiaRemote('Guindy / Taramani / Perungudi'), true);
    assert.equal(isChennaiOrIndiaRemote('Remote - India'), true);
    assert.equal(isChennaiOrIndiaRemote('India Remote'), true);
    assert.equal(isChennaiOrIndiaRemote('Remote', { country: 'India', isRemote: true }), true);
  });

  it('rejects non-Chennai Indian cities and foreign remote locations', () => {
    assert.equal(isChennaiOrIndiaRemote('Mumbai, Maharashtra'), false);
    assert.equal(isChennaiOrIndiaRemote('Pune, India'), false);
    assert.equal(isChennaiOrIndiaRemote('Bengaluru, Karnataka'), false);
    assert.equal(isChennaiOrIndiaRemote('Hyderabad, Telangana'), false);
    assert.equal(isChennaiOrIndiaRemote('Remote - United States'), false);
    assert.equal(isChennaiOrIndiaRemote('London, UK (Remote)'), false);
  });
});


const {
  isWorkdayMultiLocationText,
  matchesWorkdayLocation,
  detectAtsTokenFromUrl,
  fetchJsonWithTimeout
} = require('../atsHelper');

describe('Workday multi-location blind spot, 429 retry, and ATS auto-harvest', () => {
  it('detects Workday multi-location labels and inspects location + additionalLocations', () => {
    assert.equal(isWorkdayMultiLocationText('2 Locations'), true);
    assert.equal(isWorkdayMultiLocationText('3 Locations'), true);
    assert.equal(isWorkdayMultiLocationText('Multiple Locations'), true);
    assert.equal(isWorkdayMultiLocationText('Mumbai, India'), false);

    const matchInfo = {
      location: 'Bengaluru, India',
      additionalLocations: ['Chennai, Tamil Nadu, India']
    };
    assert.equal(matchesWorkdayLocation(matchInfo, '2 Locations', isChennaiOrIndiaRemote), true);

    const noMatchInfo = {
      location: 'Pune, India',
      additionalLocations: ['Hyderabad, India']
    };
    assert.equal(matchesWorkdayLocation(noMatchInfo, '2 Locations', isChennaiOrIndiaRemote), false);
  });

  it('retries automatically on HTTP 429 and recovers when a subsequent attempt returns 200', async () => {
    const originalFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ jobPostings: [{ title: 'SDET' }] }) };
    };

    try {
      const res = await fetchJsonWithTimeout('https://example.test/jobs', 5000, {}, [10, 10]);
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(calls, 2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('detects ATS platform and board token from JobSpy job_url_direct URLs', () => {
    assert.deepEqual(
      detectAtsTokenFromUrl('https://boards.greenhouse.io/freshworks/jobs/12345'),
      { ats: 'greenhouse', boardToken: 'freshworks' }
    );
    assert.deepEqual(
      detectAtsTokenFromUrl('https://jobs.lever.co/chargebee/abc-123'),
      { ats: 'lever', boardToken: 'chargebee' }
    );
    assert.deepEqual(
      detectAtsTokenFromUrl('https://jobs.ashbyhq.com/thoughtworks/role-1'),
      { ats: 'ashby', boardToken: 'thoughtworks' }
    );
    assert.deepEqual(
      detectAtsTokenFromUrl('https://comcast.wd115.myworkdayjobs.com/en-US/Comcast_Careers/job/Chennai/QA_R123'),
      { ats: 'workday', workdayHost: 'comcast.wd115.myworkdayjobs.com', tenant: 'comcast', board: 'Comcast_Careers' }
    );
    assert.equal(detectAtsTokenFromUrl('https://company.com/careers/qa-engineer'), null);
  });
});
