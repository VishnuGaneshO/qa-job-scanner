const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { sendTelegramDocument, escapeHtml, escapeHtmlAttr } = require('./telegramHelper.js');

const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const GEMINI_TIMEOUT_MS = 90000;
const GEMINI_INTER_CALL_DELAY_MS = 12000;
const HIGH_MATCH_THRESHOLD = 75;
const MAX_RESUMES_PER_RUN = 5;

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

  // Remove opening/closing markdown code fences if present
  text = text.replace(/^```(?:latex|tex)?\s*\r?\n?/i, '').replace(/\r?\n?```\s*$/i, '').trim();

  // If explanatory prose wrapped the LaTeX document, extract from \documentclass to \end{document}
  const docStart = text.indexOf('\\documentclass');
  const docEnd = text.lastIndexOf('\\end{document}');
  if (docStart !== -1 && docEnd !== -1 && docEnd > docStart) {
    text = text.slice(docStart, docEnd + '\\end{document}'.length).trim();
  }

  return text;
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

      return { texContent: stripLatexCodeFences(text), modelUsed: model };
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
 * Builds the strict LaTeX resume tailoring prompt for Gemini.
 */
function buildResumeTailoringPrompt(job, baseResumeTex) {
  const skillsList = Array.isArray(job.matchingSkills) && job.matchingSkills.length > 0
    ? job.matchingSkills.join(', ')
    : 'Not specified';
  const jdSnippet = String(job.jdSnippet || job.jdText || '').slice(0, 2500) || 'Not provided';

  return `You are an expert technical resume editor. Tailor the following LaTeX resume for a specific Software QA opening while strictly preserving its structure and factual accuracy.

Target Job Details:
- Company Name: ${job.companyName || 'Target Company'}
- Job Title: ${job.jobTitle || 'Quality Analyst'}
- Experience Stated: ${job.experience || 'Not specified'}
- Matching Skills: ${skillsList}
- Job Description Snippet:
${jdSnippet}

STRICT RULES:
1. PRESERVE STRUCTURE & ENVIRONMENTS: Keep all custom LaTeX environments (onecolentry, highlights, etc.), packages, macros, section order, spacing, and single-page layout from the base resume intact.
2. TAILORING & ACCURACY:
   - Tailor the professional summary, skills section, and bullet points to align naturally with the job description without inventing fake experience, tools, or projects.
   - Keep the candidate's role title strictly as "Quality Analyst".
   - Always state total experience as "4 years and 5 months" (never use decimals like 4.5).
   - Keep Pole To Win experience strictly limited to Android and iOS game testing.
3. LATEX BOLD KEYWORD HIGHLIGHTING (\\textbf{}):
   - Professional Summary: Bold (\\textbf{...}) the core role, total experience (\\textbf{4 years and 5 months}), and the 3 to 5 highest-priority tools or domains from the target JD (e.g., \\textbf{Selenium WebDriver (Java)}, \\textbf{Playwright}, \\textbf{REST API Testing}, \\textbf{SQL}).
   - Technical Skills: Keep skills grouped into clear, scannable categories with bold category labels (e.g., \\textbf{Automation Testing:}) and reorder each category so JD-matching tools appear first.
   - Experience Bullets (highlights): Inside every experience bullet point, use \\textbf{...} to highlight the key technical skills, tools, methodologies, and measurable impact that match the JD (e.g., \\textbf{Page Object Model (POM)}, \\textbf{TestNG}, \\textbf{Postman}, \\textbf{Azure DevOps}, \\textbf{SQL}, \\textbf{PoS/Retail ERP}).
   - Balance: Bold 2 to 4 key phrases per bullet. Never bold entire sentences, and never leave experience bullets completely unbolded.
4. TONE & OUTPUT:
   - Write in a natural, human tone. Avoid AI buzzwords and symbols like em-dashes.
   - Return ONLY raw, compilable LaTeX code starting at \\documentclass and ending at \\end{document}, with no markdown code fences and no commentary.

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
 * Returns { pdfPath, texPath } on success, or null if skipped/failed. Never throws.
 *
 * @param {Object} job
 * @param {string} [tempDir='/tmp/resumes']
 * @returns {Promise<{ pdfPath: string, texPath: string } | null>}
 */
async function tailorAndCompileResume(job, tempDir = '/tmp/resumes') {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const baseResumeTex = process.env.BASE_RESUME_TEX || '';

  if (!apiKey || !baseResumeTex.trim()) {
    console.warn('⚠️ [Resume Helper] GEMINI_API_KEY or BASE_RESUME_TEX not set. Skipping resume tailoring.');
    return null;
  }

  try {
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

    const prompt = buildResumeTailoringPrompt(job || {}, baseResumeTex);
    const { texContent: rawTex, modelUsed } = await callGeminiWithFallback(prompt, apiKey);
    const texContent = stripLatexCodeFences(rawTex);

    if (!texContent || !texContent.includes('\\documentclass') || !texContent.includes('\\end{document}')) {
      console.warn(`⚠️ [Resume Helper] Invalid LaTeX output from ${modelUsed} for ${job?.companyName || 'Unknown'}. Skipping.`);
      return null;
    }

    fs.writeFileSync(texPath, texContent, 'utf8');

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
  sanitizeFilePart,
  callGeminiWithFallback,
  GEMINI_MODELS,
  GEMINI_INTER_CALL_DELAY_MS,
  HIGH_MATCH_THRESHOLD,
  MAX_RESUMES_PER_RUN
};
