const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { sendTelegramDocument, escapeHtml, escapeHtmlAttr } = require('./telegramHelper.js');

const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const GEMINI_TIMEOUT_MS = 90000;
const GEMINI_INTER_CALL_DELAY_MS = 12000;
const HIGH_MATCH_THRESHOLD = 75;
const MAX_RESUMES_PER_RUN = 5;
const MIN_TEXTBF_COUNT = 12;

const KNOWN_FONT_PACKAGES = new Set([
  'fontspec',
  'fontenc',
  'inputenc',
  'charter',
  'xcharter',
  'lmodern',
  'helvet',
  'lato',
  'roboto',
  'sourcesanspro',
  'ebgaramond',
  'palatino',
  'mathpazo',
  'mathptmx',
  'times',
  'tgpagella',
  'tgtermes',
  'tgheros',
  'liberation',
  'fontawesome',
  'fontawesome5',
  'raleway',
  'inter',
  'carlito',
  'caladea'
]);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Sanitizes a company name or label for safe use in a filename.
 */
function sanitizeFilePart(value, fallback = 'Company') {
  const cleaned = String(value || '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
  return cleaned || fallback;
}

/**
 * Strips markdown code fences (e.g. ```latex ... ```) and extra text around LaTeX document.
 */
function stripLatexCodeFences(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText.trim();

  text = text.replace(/^```(?:latex|tex)?\s*\r?\n?/i, '').replace(/\r?\n?```\s*$/i, '').trim();

  const docStart = text.indexOf('\\documentclass');
  const docEnd = text.lastIndexOf('\\end{document}');
  if (docStart !== -1 && docEnd !== -1 && docEnd > docStart) {
    text = text.slice(docStart, endIndexOfEndDocument(text, docEnd)).trim();
  }

  return text;
}

function endIndexOfEndDocument(text, docEndIdx) {
  return docEndIdx + '\\end{document}'.length;
}

/**
 * Splits a LaTeX resume template at \begin{document} into originalPreamble and originalBody.
 */
function splitBaseResumeTex(baseResumeTex) {
  const raw = String(baseResumeTex || '');
  const beginIdx = raw.indexOf('\\begin{document}');
  if (beginIdx === -1) {
    return { originalPreamble: '', originalBody: raw };
  }
  return {
    originalPreamble: raw.slice(0, beginIdx),
    originalBody: raw.slice(beginIdx)
  };
}

/**
 * Extracts strictly the document body (\begin{document} ... \end{document}) from Gemini output,
 * discarding any preamble Gemini may have emitted so the original preamble stays locked.
 */
function extractDocumentBody(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText.trim();
  text = text.replace(/^```(?:latex|tex)?\s*\r?\n?/i, '').replace(/\r?\n?```\s*$/i, '').trim();

  const startIdx = text.indexOf('\\begin{document}');
  const endIdx = text.lastIndexOf('\\end{document}');
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return '';
  }
  return text.slice(startIdx, endIdx + '\\end{document}'.length).trim();
}

/**
 * Counts how many \textbf{ tags exist in a LaTeX fragment.
 */
function countTextbfTags(latexFragment) {
  const matches = String(latexFragment || '').match(/\\textbf\{/g);
  return matches ? matches.length : 0;
}

/**
 * Detects font and encoding packages used in the LaTeX preamble.
 */
function detectFontPackages(preamble) {
  const detected = [];
  const seen = new Set();
  const usepkgRegex = /\\usepackage(?:\[([^\]]*)\])?\{([^}]+)\}/g;
  let match;

  while ((match = usepkgRegex.exec(String(preamble || ''))) !== null) {
    const opts = match[1] ? `[${match[1].trim()}]` : '';
    const pkgNames = match[2].split(',').map(s => s.trim()).filter(Boolean);
    for (const pkg of pkgNames) {
      if (KNOWN_FONT_PACKAGES.has(pkg.toLowerCase())) {
        const label = opts ? `${pkg}${opts}` : pkg;
        if (!seen.has(label)) {
          seen.add(label);
          detected.push(label);
        }
      }
    }
  }

  const mainFontMatch = String(preamble || '').match(/\\setmainfont(?:\[[^\]]*\])?\{([^}]+)\}/);
  if (mainFontMatch) {
    detected.push(`setmainfont(${mainFontMatch[1].trim()})`);
  }

  return detected;
}

/**
 * Prepares the locked original preamble for Tectonic (XeTeX) so \textbf{} / \bfseries renders reliably:
 * - Removes inputenc (unsupported / unnecessary under XeTeX UTF-8).
 * - Resolves charter + T1 fontenc / fontspec bold issues by switching legacy Type1 charter -> XCharter
 *   (which natively provides OpenType Regular/Bold weights under XeTeX) and stripping conflicting fontenc.
 */
function preparePreambleForTectonic(originalPreamble) {
  let preamble = String(originalPreamble || '');
  const detected = detectFontPackages(preamble);
  const changes = [];

  if (/\\usepackage(?:\[[^\]]*\])?\{inputenc\}/.test(preamble)) {
    preamble = preamble.replace(/^[ \t]*\\usepackage(?:\[[^\]]*\])?\{inputenc\}[ \t]*\r?\n?/gm, '');
    changes.push('removed inputenc');
  }

  const hasFontspec = /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bfontspec\b[^}]*\}/.test(preamble);
  const hasCharter = /\\usepackage(?:\[[^\]]*\])?\{charter\}/.test(preamble);
  const hasFontenc = /\\usepackage(?:\[[^\]]*\])?\{fontenc\}/.test(preamble);
  const hasSetmainfont = /\\setmainfont(?:\[[^\]]*\])?\{[^}]+\}/.test(preamble);

  if (hasCharter) {
    if (hasFontenc) {
      preamble = preamble.replace(/^[ \t]*\\usepackage(?:\[[^\]]*\])?\{fontenc\}[ \t]*\r?\n?/gm, '');
      changes.push('removed fontenc');
    }

    if (hasFontspec && hasSetmainfont) {
      preamble = preamble.replace(/^[ \t]*\\usepackage(?:\[[^\]]*\])?\{charter\}[ \t]*\r?\n?/gm, '');
      changes.push('removed charter (fontspec setmainfont already active)');
    } else {
      preamble = preamble.replace(/\\usepackage(?:\[[^\]]*\])?\{charter\}/g, '\\usepackage{XCharter}');
      changes.push('replaced charter with XCharter for XeTeX bold support');
    }
  } else if (hasFontspec && hasFontenc) {
    preamble = preamble.replace(/^[ \t]*\\usepackage(?:\[[^\]]*\])?\{fontenc\}[ \t]*\r?\n?/gm, '');
    changes.push('removed fontenc alongside fontspec');
  }

  return { preamble, detected, changes };
}

/**
 * Calls Gemini generateContent API with automatic fallback from gemini-3.8-flash to gemini-3.5-flash-lite
 * on HTTP 429 or 5xx responses (or network failures).
 */
async function callGeminiWithFallback(prompt, apiKey) {
  let lastError = null;

  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.3
          }
        })
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const shouldFallback = (response.status === 429 || response.status >= 500) && i < GEMINI_MODELS.length - 1;
        lastError = new Error(`HTTP ${response.status} on ${model}: ${errText.slice(0, 200)}`);

        if (shouldFallback) {
          console.warn(`⚠️ [Resume Helper] Gemini ${model} returned ${response.status}. Falling back to ${GEMINI_MODELS[i + 1]}...`);
          continue;
        }
        throw lastError;
      }

      const data = await response.json();
      const text = data?.candidates?.[0]?.content?.parts
        ?.map(p => (typeof p?.text === 'string' ? p.text : ''))
        .join('')
        .trim();

      if (!text) {
        throw new Error(`Empty content returned by ${model}`);
      }

      return { texContent: text, modelUsed: model };
    } catch (err) {
      lastError = err;
      const isNetworkOrAbort = !err.message || !err.message.startsWith('HTTP ');
      if (isNetworkOrAbort && i < GEMINI_MODELS.length - 1) {
        console.warn(`⚠️ [Resume Helper] Gemini ${model} failed (${err.message}). Falling back to ${GEMINI_MODELS[i + 1]}...`);
        continue;
      }
      if (i === GEMINI_MODELS.length - 1) {
        throw lastError;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('Gemini request failed across all fallback models.');
}

/**
 * Builds the strict LaTeX resume tailoring prompt for Gemini with concrete \textbf{} examples.
 */
function buildResumeTailoringPrompt(job, baseResumeTex, options = {}) {
  const skillsList = Array.isArray(job.matchingSkills) && job.matchingSkills.length > 0
    ? job.matchingSkills.join(', ')
    : (typeof job.matchingSkills === 'string' && job.matchingSkills.trim() ? job.matchingSkills.trim() : 'Not specified');
  const jdSnippet = String(job.jdSnippet || job.jdText || '').slice(0, 2500) || 'Not provided';

  const retryNotice = options.previousBoldCount !== undefined
    ? `\nCRITICAL RETRY CORRECTION: Your previous output only contained ${options.previousBoldCount} \\textbf{} tags, which is far too low! You MUST include AT LEAST 15+ \\textbf{...} tags across the Profile Summary, EVERY Technical Skills category label, and EVERY experience bullet (2 to 4 highlighted phrases per bullet). Do NOT drop bold formatting.\n`
    : '';

  return `You are an expert technical resume editor. Tailor the following LaTeX resume for a specific Software QA opening while strictly preserving its structure, formatting, and factual accuracy.
${retryNotice}
Target Job Details:
- Company Name: ${job.companyName || 'Target Company'}
- Job Title: ${job.jobTitle || 'Quality Analyst'}
- Experience Stated: ${job.experience || 'Not specified'}
- Matching Skills: ${skillsList}
- Job Description Snippet:
${jdSnippet}

STRICT RULES:
1. PRESERVE STRUCTURE & ENVIRONMENTS: Keep all custom LaTeX environments (onecolentry, highlights, etc.), packages, macros, section order, spacing, and single-page layout from the base resume intact. Do NOT alter the preamble before \\begin{document}.
2. TAILORING & ACCURACY:
   - Tailor the professional summary, technical skills section, and experience bullet points to align naturally with the job description without inventing fake experience, tools, or projects.
   - Keep the candidate's role title strictly as "Quality Analyst".
   - Always state total experience as "4 years and 5 months" (never use decimals like 4.5).
   - Keep Pole To Win experience strictly limited to Android and iOS game testing.
3. MANDATORY LATEX BOLD KEYWORD HIGHLIGHTING (\\textbf{}) WITH EXACT EXAMPLES:
   - Profile Summary Example:
     \\textbf{Quality Analyst} with \\textbf{4 years and 5 months} of experience in manual and automated software testing across web, API, and retail PoS/ERP systems, building scalable suites using \\textbf{Selenium (Java)} and \\textbf{Playwright (JavaScript)}, alongside \\textbf{Postman}, \\textbf{SQL}, and \\textbf{Apache JMeter}.
   - Technical Skills Example (EVERY bullet MUST start with a bold category label and prioritize JD-matching tools first):
     \\item \\textbf{Automated Testing \\& Programming:} Selenium WebDriver (Java), Playwright (JavaScript/TypeScript), TestNG, Maven, Page Object Model (POM)
   - Experience Bullets (highlights): EVERY experience bullet MUST bold 2 to 4 high-priority tools, frameworks, or concepts matching the JD using \\textbf{...}. Never bold full sentences, and never leave bullets unbolded.
     Example:
     \\item Engineered modular UI regression suites with \\textbf{Selenium WebDriver (Java)} and \\textbf{Page Object Model (POM)}, executing cross-browser runs via \\textbf{TestNG} in \\textbf{Azure DevOps} CI/CD pipelines.
4. TONE & OUTPUT:
   - Write in a natural, human tone. Avoid AI buzzwords and symbols like em-dashes.
   - Return ONLY raw, compilable LaTeX code starting at \\documentclass (or \\begin{document}) and ending at \\end{document}, with no markdown code fences and no commentary.

Base Resume LaTeX:
${baseResumeTex}`;
}

/**
 * Extracts and logs LaTeX/Tectonic error details (! / error lines and last 15 lines) from stdout/stderr.
 */
function logLatexCompileErrorDetails(compileErr, companyName) {
  const stdoutStr = compileErr?.stdout ? compileErr.stdout.toString('utf8').trim() : '';
  const stderrStr = compileErr?.stderr ? compileErr.stderr.toString('utf8').trim() : '';
  const combined = [stdoutStr, stderrStr].filter(Boolean).join('\n') || compileErr?.message || 'Unknown tectonic error';
  const lines = combined.split(/\r?\n/);

  const errorLines = lines.filter(l => {
    const trimmed = l.trim();
    return trimmed.startsWith('!') || /^error:/i.test(trimmed);
  });
  const tailLines = lines.slice(-15).filter(Boolean);

  console.warn(`⚠️ [Resume Helper] tectonic failed for ${companyName || 'Unknown'}.`);
  if (errorLines.length > 0) {
    console.warn(`   LaTeX / Tectonic Error Lines:\n   ${errorLines.join('\n   ')}`);
  }
  if (tailLines.length > 0) {
    console.warn(`   Last ${tailLines.length} lines of tectonic output:\n   ${tailLines.join('\n   ')}`);
  }
}

/**
 * Tailors the base LaTeX resume for a single job via Gemini and compiles it to PDF using tectonic.
 * Locks original preamble, fixes Tectonic/XeTeX bold font compatibility, and guards \textbf{} density.
 * Returns { pdfPath, texPath } on success, or null if skipped/failed. Never throws.
 */
async function tailorAndCompileResume(job, tempDir = '/tmp/resumes') {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const baseResumeTex = process.env.BASE_RESUME_TEX || '';

  if (!apiKey || !baseResumeTex.trim()) {
    console.warn('⚠️ [Resume Helper] GEMINI_API_KEY or BASE_RESUME_TEX not set. Skipping resume tailoring.');
    return null;
  }

  try {
    const { originalPreamble } = splitBaseResumeTex(baseResumeTex);
    if (!originalPreamble.trim()) {
      console.warn('⚠️ [Resume Helper] BASE_RESUME_TEX is missing \\begin{document}; cannot lock preamble. Skipping.');
      return null;
    }

    fs.mkdirSync(tempDir, { recursive: true });

    const safeCompany = sanitizeFilePart(job?.companyName, 'Company');
    let baseName = `Vishnu_Ganesh_${safeCompany}`;
    let texPath = path.join(tempDir, `${baseName}.tex`);
    if (fs.existsSync(texPath)) {
      const safeTitle = sanitizeFilePart(job?.jobTitle, 'Role').slice(0, 25);
      baseName = `Vishnu_Ganesh_${safeCompany}_${safeTitle}`;
      texPath = path.join(tempDir, `${baseName}.tex`);
      let counter = 2;
      while (fs.existsSync(texPath)) {
        texPath = path.join(tempDir, `${baseName}_${counter}.tex`);
        counter++;
      }
    }
    const pdfPath = texPath.replace(/\.tex$/i, '.pdf');

    // Call Gemini and extract ONLY \begin{document} ... \end{document}
    const prompt = buildResumeTailoringPrompt(job || {}, baseResumeTex);
    let { texContent: rawTex, modelUsed } = await callGeminiWithFallback(prompt, apiKey);
    let tailoredBody = extractDocumentBody(rawTex);

    if (!tailoredBody) {
      console.warn(`⚠️ [Resume Helper] Gemini ${modelUsed} did not return \\begin{document}...\\end{document} for ${job?.companyName || 'Unknown'}. Skipping.`);
      return null;
    }

    // \textbf{} density guard: retry Gemini once if fewer than 12 bold keywords exist
    let boldCount = countTextbfTags(tailoredBody);
    if (boldCount < MIN_TEXTBF_COUNT) {
      console.warn(
        `⚠️ [Resume Helper] Only ${boldCount} \\textbf{} tag(s) in tailored body for ${job?.companyName || 'Unknown'} (< ${MIN_TEXTBF_COUNT}). Retrying Gemini once...`
      );
      await sleep(3000);
      try {
        const retryPrompt = buildResumeTailoringPrompt(job || {}, baseResumeTex, { previousBoldCount: boldCount });
        const retryRes = await callGeminiWithFallback(retryPrompt, apiKey);
        const retryBody = extractDocumentBody(retryRes.texContent);
        if (retryBody) {
          tailoredBody = retryBody;
          modelUsed = retryRes.modelUsed;
          boldCount = countTextbfTags(tailoredBody);
          console.log(`🔁 [Resume Helper] Retry produced ${boldCount} \\textbf{} tag(s) (${modelUsed}).`);
        }
      } catch (retryErr) {
        console.warn(`⚠️ [Resume Helper] Bold retry failed (${retryErr.message}); continuing with initial draft.`);
      }
    } else {
      console.log(`✨ [Resume Helper] Validated ${boldCount} \\textbf{} keyword highlight(s) in tailored body.`);
    }

    // Prepare locked original preamble for Tectonic/XeTeX bold font compatibility
    const { preamble: tectonicPreamble, detected, changes } = preparePreambleForTectonic(originalPreamble);
    console.log(
      `🔤 [Resume Helper] Detected preamble font packages: ${detected.length > 0 ? detected.join(', ') : 'none'}`
    );
    if (changes.length > 0) {
      console.log(`🔧 [Resume Helper] Tectonic XeTeX adjustments: ${changes.join('; ')}`);
    }

    const finalTex = `${tectonicPreamble.trimEnd()}\n\n${tailoredBody}\n`;
    fs.writeFileSync(texPath, finalTex, 'utf8');

    const compileCmd = `tectonic -o "${tempDir}" "${texPath}"`;
    try {
      execSync(compileCmd, { encoding: 'utf8', stdio: 'pipe', timeout: 120000 });
    } catch (compileErr) {
      const hasValidPdf = fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 0;
      if (hasValidPdf) {
        console.warn(`⚠️ [Resume Helper] tectonic exited with minor warnings for ${job?.companyName || 'Unknown'}; PDF was generated.`);
      } else {
        logLatexCompileErrorDetails(compileErr, job?.companyName);
        return null;
      }
    }

    if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 0) {
      console.log(`📄 [Resume Helper] Compiled tailored resume (${modelUsed}): ${pdfPath}`);
      return { pdfPath, texPath };
    }

    console.warn(`⚠️ [Resume Helper] PDF not generated for ${job?.companyName || 'Unknown'}.`);
    return null;
  } catch (err) {
    const msg = err && err.message ? err.message.split('\n')[0] : String(err);
    console.warn(`⚠️ [Resume Helper] Tailoring failed for ${job?.companyName || 'Unknown'} (non-fatal): ${msg}`);
    return null;
  }
}

/**
 * Tailors, compiles, and sends Telegram PDFs for the top 5 high-match openings (matchScore >= 75).
 * Respects a 12-second delay between Gemini calls.
 */
async function processHighMatchResumes(newJobs, tempDir = '/tmp/resumes') {
  if (!Array.isArray(newJobs) || newJobs.length === 0) {
    return [];
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const baseResumeTex = (process.env.BASE_RESUME_TEX || '').trim();
  if (!apiKey || !baseResumeTex) {
    console.warn('⚠️ [Resume Helper] GEMINI_API_KEY or BASE_RESUME_TEX not set. Skipping tailored resume PDFs.');
    return [];
  }

  const eligibleJobs = newJobs
    .filter(j => typeof j.matchScore === 'number' && j.matchScore >= HIGH_MATCH_THRESHOLD)
    .sort((a, b) => (b.matchScore || 0) - (a.matchScore || 0))
    .slice(0, MAX_RESUMES_PER_RUN);

  if (eligibleJobs.length === 0) {
    console.log(`ℹ️ [Resume Helper] No new openings met matchScore >= ${HIGH_MATCH_THRESHOLD}. Skipping resume generation.`);
    return [];
  }

  console.log(`\n📝 [Resume Helper] Generating tailored PDFs for top ${eligibleJobs.length} high-match opening(s)...`);
  const generated = [];

  for (let i = 0; i < eligibleJobs.length; i++) {
    const job = eligibleJobs[i];
    if (i > 0) {
      console.log(`⏳ [Resume Helper] Waiting ${GEMINI_INTER_CALL_DELAY_MS / 1000}s before next Gemini call...`);
      await sleep(GEMINI_INTER_CALL_DELAY_MS);
    }

    const result = await tailorAndCompileResume(job, tempDir);
    if (result && result.pdfPath) {
      generated.push({ job, ...result });

      const rawUrl = String(job.directJobLink || job.directJobUrl || '').trim();
      const applyLine = /^https?:\/\//i.test(rawUrl)
        ? `<a href="${escapeHtmlAttr(rawUrl)}">Apply Link</a>`
        : escapeHtml(rawUrl || 'Apply link unavailable');

      const caption = [
        `📄 <b>Tailored Resume</b>`,
        `<b>Company:</b> ${escapeHtml(job.companyName || 'Unknown')}`,
        `<b>Role:</b> ${escapeHtml(job.jobTitle || 'QA Role')}`,
        `<b>Match Score:</b> ${job.matchScore}/100`,
        applyLine
      ].join('\n');

      await sendTelegramDocument({
        filePath: result.pdfPath,
        caption,
        applyUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl : ''
      });
    }
  }

  return generated;
}

module.exports = {
  tailorAndCompileResume,
  processHighMatchResumes,
  buildResumeTailoringPrompt,
  stripLatexCodeFences,
  splitBaseResumeTex,
  extractDocumentBody,
  countTextbfTags,
  detectFontPackages,
  preparePreambleForTectonic,
  sanitizeFilePart,
  callGeminiWithFallback,
  GEMINI_MODELS,
  GEMINI_INTER_CALL_DELAY_MS,
  HIGH_MATCH_THRESHOLD,
  MAX_RESUMES_PER_RUN,
  MIN_TEXTBF_COUNT
};
