const fs = require('fs');
const path = require('path');

const TELEGRAM_MAX_LENGTH = 4096;
const TELEGRAM_CAPTION_MAX_LENGTH = 1024;
const SAFE_CHUNK_LIMIT = 4000;
const REQUEST_TIMEOUT_MS = 15000;
const DOCUMENT_TIMEOUT_MS = 25000;

/**
 * Escapes HTML special characters for Telegram HTML parse_mode.
 */
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escapes characters for use inside double-quoted HTML attribute values (e.g. href="...").
 */
function escapeHtmlAttr(value) {
  return escapeHtml(value)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Formats a single job opening into an HTML block for Telegram.
 */
function formatJobBlock(job, index) {
  const company = escapeHtml(job.companyName || 'Unknown Company');
  const title = escapeHtml(job.jobTitle || 'QA Role');
  const experience = escapeHtml(job.experience || job.experienceText || 'Not specified');
  const location = escapeHtml(job.location || 'Kerala');
  const rawUrl = String(job.directJobLink || job.directJobUrl || '').trim();

  const applyHtml = /^https?:\/\//i.test(rawUrl)
    ? `<a href="${escapeHtmlAttr(rawUrl)}">Apply Link</a>`
    : escapeHtml(rawUrl || 'Apply link unavailable');

  return [
    `<b>${index + 1}. ${company}</b> — <b>${title}</b>`,
    `Experience: ${experience} | Location: ${location}`,
    applyHtml
  ].join('\n');
}

/**
 * Builds one or more Telegram HTML messages respecting the 4,096-character limit.
 */
function buildTelegramMessages({
  stateName = 'Kerala',
  dateStr = '',
  newJobs = [],
  errors = [],
  reportUrl = ''
} = {}) {
  const jobsList = Array.isArray(newJobs) ? newJobs : [];
  const errorsList = Array.isArray(errors) ? errors : [];

  const safeState = escapeHtml(stateName || 'Kerala');
  const safeDate = escapeHtml(dateStr);
  const count = jobsList.length;

  const header = count > 0
    ? `<b>🔔 ${safeState} QA Job Scanner — ${safeDate}</b>\nFound <b>${count}</b> brand-new opening${count === 1 ? '' : 's'}:`
    : `<b>⚠️ ${safeState} QA Job Scanner — ${safeDate}</b>\n<b>0</b> brand-new openings found.`;

  const continuationHeader = `<b>🔔 ${safeState} QA Job Scanner — ${safeDate} (cont.)</b>`;

  const defaultReportUrl = dateStr
    ? `https://github.com/VishnuGaneshO/qa-job-scanner/blob/main/results/KERALA_ROLES_${dateStr}.md`
    : 'https://github.com/VishnuGaneshO/qa-job-scanner';
  const trimmedReportUrl = String(reportUrl || '').trim();
  const effectiveReportUrl = /^https?:\/\//i.test(trimmedReportUrl) ? trimmedReportUrl : defaultReportUrl;

  const footerParts = [];
  if (errorsList.length > 0) {
    footerParts.push(
      `⚠️ <i>${errorsList.length} error${errorsList.length === 1 ? '' : 's'} occurred during this run — check the report for details.</i>`
    );
  }
  footerParts.push(`📄 <a href="${escapeHtmlAttr(effectiveReportUrl)}">Full Daily Report on GitHub</a>`);
  const footer = footerParts.join('\n');

  if (jobsList.length === 0) {
    return [`${header}\n\n${footer}`];
  }

  const messages = [];
  let current = header;

  for (let i = 0; i < jobsList.length; i++) {
    let block = formatJobBlock(jobsList[i], i);

    // Defensive guard if a single entry is unexpectedly huge
    if (block.length > SAFE_CHUNK_LIMIT - continuationHeader.length - 4) {
      block = block.slice(0, SAFE_CHUNK_LIMIT - continuationHeader.length - 7) + '...';
    }

    const candidate = `${current}\n\n${block}`;
    if (candidate.length <= SAFE_CHUNK_LIMIT) {
      current = candidate;
    } else {
      messages.push(current);
      current = `${continuationHeader}\n\n${block}`;
    }
  }

  const withFooter = `${current}\n\n${footer}`;
  if (withFooter.length <= TELEGRAM_MAX_LENGTH) {
    messages.push(withFooter);
  } else {
    messages.push(current);
    messages.push(footer);
  }

  return messages;
}

/**
 * Sends instant Telegram alerts for newly discovered QA openings or run errors.
 * Never throws; logs warnings on missing configuration or network failures.
 *
 * @param {Object} params
 * @param {string} params.stateName - State or region name (e.g. "Kerala")
 * @param {string} params.dateStr - IST date string (YYYY-MM-DD)
 * @param {Array} params.newJobs - Newly discovered jobs from the run
 * @param {Array} params.errors - Errors encountered during the run
 * @param {string} params.reportUrl - Link to the full daily Markdown report
 */
async function sendTelegramAlert({
  stateName = 'Kerala',
  dateStr = '',
  newJobs = [],
  errors = [],
  reportUrl = ''
} = {}) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!token || !chatId) {
    console.warn('⚠️ TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set. Skipping Telegram alert.');
    return;
  }

  const jobsList = Array.isArray(newJobs) ? newJobs : [];
  const errorsList = Array.isArray(errors) ? errors : [];

  if (jobsList.length === 0 && errorsList.length === 0) {
    console.log('ℹ️ No new openings or errors found; skipping Telegram alert.');
    return;
  }

  const messages = buildTelegramMessages({
    stateName,
    dateStr,
    newJobs: jobsList,
    errors: errorsList,
    reportUrl
  });

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    for (let i = 0; i < messages.length; i++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            chat_id: chatId,
            text: messages[i],
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true }
          })
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.warn(
            `⚠️ Telegram alert failed (message ${i + 1}/${messages.length}): HTTP ${response.status} ${errText.slice(0, 200)}`
          );
          return;
        }
      } finally {
        clearTimeout(timer);
      }
    }

    console.log(`📨 Sent Telegram alert (${messages.length} message${messages.length === 1 ? '' : 's'}).`);
  } catch (err) {
    const errMsg = err && err.message ? err.message.split('\n')[0] : String(err);
    console.warn(`⚠️ Telegram alert failed (non-fatal): ${errMsg}`);
  }
}

/**
 * Sends a PDF/document file to Telegram via sendDocument using native fetch, FormData, and Blob.
 * Never throws; logs warnings on missing credentials, missing files, or upload errors.
 *
 * @param {Object} params
 * @param {string} params.filePath - Absolute or relative path to the file to send
 * @param {string} [params.caption=''] - Optional HTML caption (max 1,024 chars)
 */
async function sendTelegramDocument({ filePath, caption = '' } = {}) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!token || !chatId) {
    console.warn('⚠️ TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set. Skipping Telegram document upload.');
    return false;
  }

  if (!filePath || !fs.existsSync(filePath)) {
    console.warn(`⚠️ Telegram document not found at "${filePath}". Skipping upload.`);
    return false;
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendDocument`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOCUMENT_TIMEOUT_MS);

  try {
    const fileBuffer = fs.readFileSync(filePath);
    const fileBlob = new Blob([fileBuffer], { type: 'application/pdf' });
    const formData = new FormData();
    formData.append('chat_id', chatId);
    formData.append('document', fileBlob, path.basename(filePath));
    if (caption) {
      formData.append('caption', String(caption).slice(0, TELEGRAM_CAPTION_MAX_LENGTH));
      formData.append('parse_mode', 'HTML');
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      body: formData
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.warn(`⚠️ Telegram document upload failed (${path.basename(filePath)}): HTTP ${response.status} ${errText.slice(0, 200)}`);
      return false;
    }

    console.log(`📎 Sent Telegram document: ${path.basename(filePath)}`);
    return true;
  } catch (err) {
    const errMsg = err && err.message ? err.message.split('\n')[0] : String(err);
    console.warn(`⚠️ Telegram document upload failed (non-fatal): ${errMsg}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  sendTelegramAlert,
  sendTelegramDocument,
  buildTelegramMessages,
  escapeHtml,
  escapeHtmlAttr,
  TELEGRAM_MAX_LENGTH
};
