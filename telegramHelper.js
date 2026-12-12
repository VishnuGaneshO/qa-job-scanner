const fs = require('fs');
const path = require('path');

const TELEGRAM_MAX_LENGTH = 4096;
const TELEGRAM_CAPTION_MAX_LENGTH = 1024;

function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(text) {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

function resolveJobApplyUrl(job) {
  return job?.directJobUrl || job?.directJobLink || job?.atsJobUrl || job?.careerUrl || '';
}

function formatJobBlock(job, index) {
  const company = escapeHtml(job.companyName || 'Unknown Company');
  const title = escapeHtml(job.jobTitle || 'QA Role');
  const exp = escapeHtml(job.experienceRequired || 'Not explicitly stated');
  const park = escapeHtml(job.park || job.locationText || 'N/A');
  const url = resolveJobApplyUrl(job);
  const scoreStr =
    typeof job.matchScore === 'number' && !Number.isNaN(job.matchScore)
      ? ` (${job.matchScore}% match)`
      : '';
  const skillsLine = job.matchingSkills ? `\n   Skills: ${escapeHtml(job.matchingSkills)}` : '';
  const emailLine = job.hrEmail ? `\n   HR Email: <code>${escapeHtml(job.hrEmail)}</code>` : '';
  const applyLine = url
    ? `\n   <a href="${escapeHtmlAttr(url)}">Apply Link</a>`
    : '\n   Apply Link: N/A';

  return (
    `${index + 1}. <b>${company}</b> - ${title}${escapeHtml(scoreStr)}\n` +
    `   Exp: ${exp} | Loc: ${park}` +
    skillsLine +
    emailLine +
    applyLine
  );
}

function buildTelegramMessages({ stateName, dateStr, newJobs, errors, reportUrl }) {
  const safeState = escapeHtml(stateName || 'QA');
  const safeDate = escapeHtml(dateStr || '');
  const count = newJobs.length;

  let header = '';
  if (count > 0) {
    header = `<b>${safeState} QA Scanner - ${safeDate}</b>\n<b>${count} New Opening${count === 1 ? '' : 's'} Found</b>\n\n`;
  } else {
    header = `<b>${safeState} QA Scanner - ${safeDate}</b>\nNo new QA openings found, but warnings/errors occurred.\n\n`;
  }

  let footer = '';
  if (reportUrl) {
    footer += `\n\n<a href="${escapeHtmlAttr(reportUrl)}">View Full Markdown Report on GitHub</a>`;
  }
  if (errors && errors.length > 0) {
    footer += `\n\n<b>Warnings/Errors (${errors.length}):</b> ${escapeHtml(errors.slice(0, 3).join('; '))}`;
    if (errors.length > 3) {
      footer += ` (+${errors.length - 3} more in report)`;
    }
  }

  if (count === 0) {
    return [(header.trim() + footer).slice(0, TELEGRAM_MAX_LENGTH)];
  }

  const jobBlocks = newJobs.map((job, idx) => formatJobBlock(job, idx));
  const messages = [];
  let currentMsg = header;

  for (let i = 0; i < jobBlocks.length; i++) {
    const block = jobBlocks[i];
    const separator = currentMsg === header || currentMsg === '' ? '' : '\n\n';
    const isLast = i === jobBlocks.length - 1;
    const tentative = currentMsg + separator + block + (isLast ? footer : '');

    if (tentative.length <= TELEGRAM_MAX_LENGTH) {
      currentMsg += separator + block;
    } else {
      if (currentMsg.trim().length > 0) {
        messages.push(currentMsg.trim());
      }
      const contHeader = `<b>${safeState} QA Scanner - ${safeDate} (cont.)</b>\n\n`;
      currentMsg = contHeader + block;
    }
  }

  if (currentMsg.trim().length > 0) {
    if ((currentMsg + footer).length <= TELEGRAM_MAX_LENGTH) {
      messages.push((currentMsg + footer).trim());
    } else {
      messages.push(currentMsg.trim());
      if (footer.trim().length > 0) {
        messages.push(footer.trim().slice(0, TELEGRAM_MAX_LENGTH));
      }
    }
  }

  return messages;
}

async function sendTelegramAlert({ stateName, dateStr, newJobs = [], errors = [], reportUrl = '' }) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!token || !chatId) {
    console.warn('[Telegram] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set. Skipping Telegram alert.');
    return false;
  }

  if (newJobs.length === 0 && errors.length === 0) {
    console.log('[Telegram] No new jobs and no errors. Skipping alert.');
    return true;
  }

  const messages = buildTelegramMessages({ stateName, dateStr, newJobs, errors, reportUrl });
  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;

  for (let i = 0; i < messages.length; i++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: messages[i],
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        })
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn(`[Telegram] Warning: HTTP ${res.status} on message part ${i + 1}: ${errBody}`);
        return false;
      }

      if (i < messages.length - 1) {
        await new Promise(r => setTimeout(r, 400));
      }
    } catch (err) {
      console.warn(`[Telegram] Warning: failed to send alert: ${err.message}`);
      return false;
    }
  }

  console.log(`[Telegram] Sent ${messages.length} alert message(s) successfully.`);
  return true;
}

/**
 * Sends individual Telegram messages with clickable "Apply Direct" inline keyboard buttons
 * for top high-match openings (matchScore >= 75, max 5 per run).
 */
async function sendHighMatchAlerts(newJobs = [], stateName = '') {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!token || !chatId) {
    return 0;
  }

  const highMatch = newJobs
    .filter(j => typeof j.matchScore === 'number' && j.matchScore >= 75)
    .sort((a, b) => (b.matchScore || 0) - (a.matchScore || 0))
    .slice(0, 5);

  if (highMatch.length === 0) {
    return 0;
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  let sentCount = 0;

  for (let i = 0; i < highMatch.length; i++) {
    const job = highMatch[i];
    const applyUrl = resolveJobApplyUrl(job);
    const regionTag = stateName ? `[${escapeHtml(stateName)}] ` : '';
    const lines = [
      `<b>${regionTag}High-Match Role (${job.matchScore}%)</b>`,
      `<b>${escapeHtml(job.companyName || 'Company')}</b> - ${escapeHtml(job.jobTitle || 'QA Role')}`,
      `Exp: ${escapeHtml(job.experienceRequired || 'Not stated')} | Loc: ${escapeHtml(job.park || job.locationText || 'N/A')}`
    ];

    if (job.matchingSkills) {
      lines.push(`Skills: ${escapeHtml(job.matchingSkills)}`);
    }
    if (job.hrEmail) {
      lines.push(`HR Email: <code>${escapeHtml(job.hrEmail)}</code>`);
    }

    const payload = {
      chat_id: chatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    };

    if (/^https?:\/\//i.test(applyUrl)) {
      payload.reply_markup = {
        inline_keyboard: [[{ text: 'Apply Direct', url: applyUrl }]]
      };
    }

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn(`[Telegram] Warning: HTTP ${res.status} on high-match alert for ${job.companyName}: ${errBody}`);
      } else {
        sentCount++;
      }

      if (i < highMatch.length - 1) {
        await new Promise(r => setTimeout(r, 400));
      }
    } catch (err) {
      console.warn(`[Telegram] Warning: failed to send high-match alert for ${job.companyName}: ${err.message}`);
    }
  }

  return sentCount;
}

/**
 * Sends a document (e.g., tailored PDF resume) to Telegram with optional inline "Apply Direct" button.
 */
async function sendTelegramDocument({ filePath, caption = '', applyUrl = '' }) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!token || !chatId) {
    console.warn('[Telegram] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set. Skipping Telegram document upload.');
    return false;
  }

  if (!filePath || !fs.existsSync(filePath)) {
    console.warn(`[Telegram] Warning: file not found for sendDocument: ${filePath}`);
    return false;
  }

  try {
    const buffer = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('document', new Blob([buffer], { type: 'application/pdf' }), fileName);

    if (caption) {
      form.append('caption', String(caption).slice(0, TELEGRAM_CAPTION_MAX_LENGTH));
      form.append('parse_mode', 'HTML');
    }

    if (applyUrl && /^https?:\/\//i.test(applyUrl)) {
      form.append(
        'reply_markup',
        JSON.stringify({
          inline_keyboard: [[{ text: 'Apply Direct', url: applyUrl }]]
        })
      );
    }

    const endpoint = `https://api.telegram.org/bot${token}/sendDocument`;
    const res = await fetch(endpoint, {
      method: 'POST',
      body: form
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.warn(`[Telegram] Warning: sendDocument HTTP ${res.status} for ${fileName}: ${errBody}`);
      return false;
    }

    console.log(`[Telegram] Sent document ${fileName} successfully.`);
    return true;
  } catch (err) {
    console.warn(`[Telegram] Warning: failed to send document ${filePath}: ${err.message}`);
    return false;
  }
}

module.exports = {
  sendTelegramAlert,
  sendHighMatchAlerts,
  sendTelegramDocument,
  buildTelegramMessages,
  formatJobBlock,
  escapeHtml,
  escapeHtmlAttr,
  TELEGRAM_MAX_LENGTH,
  TELEGRAM_CAPTION_MAX_LENGTH
};
