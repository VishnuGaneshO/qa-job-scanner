const Groq = require('groq-sdk');

// Ordered list of free Groq models (each model has its own separate TPM bucket)
const FALLBACK_MODELS = [
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b'
];

const INTER_CALL_DELAY_MS = 4000; // 4-second pacing delay between companies/calls
const MAX_RETRY_CYCLES = 2;       // Retry up to 2 full cycles across all models if 429 occurs

let lastCallTimestamp = 0;
let callQueue = Promise.resolve();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Enforces a sequential queue ensuring at least INTER_CALL_DELAY_MS between calls.
 */
async function paceRequest() {
  const now = Date.now();
  const elapsed = now - lastCallTimestamp;
  if (lastCallTimestamp > 0 && elapsed < INTER_CALL_DELAY_MS) {
    const waitTime = INTER_CALL_DELAY_MS - elapsed;
    await sleep(waitTime);
  }
  lastCallTimestamp = Date.now();
}

/**
 * Parses wait time in milliseconds from a 429 error response or message.
 * e.g., "Please try again in 25.515s" or Retry-After header.
 */
function parseWaitTime(err) {
  // Check Retry-After header
  if (err.headers) {
    const retryHeader = err.headers['retry-after'] || err.headers['Retry-After'];
    if (retryHeader) {
      const parsed = parseFloat(retryHeader);
      if (!isNaN(parsed) && parsed > 0) {
        return Math.ceil(parsed * 1000) + 2000;
      }
    }
  }

  // Parse message like: "Please try again in 25.515s." or "retry after 12s"
  const msg = err.message || '';
  const match = msg.match(/(?:try again in|retry after|wait)\s*([0-9.]+)\s*s/i);
  if (match) {
    const sec = parseFloat(match[1]);
    if (!isNaN(sec) && sec > 0) {
      return Math.ceil(sec * 1000) + 2000;
    }
  }

  // Default fallback wait time
  return 20000;
}

/**
 * Executes a Groq API completion using multi-model fallback, max completion tokens: 1000,
 * reasoning_effort: "low" for OpenAI OSS models, JSON mode, and automatic 429 rate-limit wait & retry.
 *
 * @param {Array} messages - Chat completion messages
 * @param {Object} options - Optional overrides (e.g. temperature)
 * @returns {Promise<{ content: string, modelUsed: string }>}
 */
async function callGroqWithFallback(messages, options = {}) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('GROQ_API_KEY environment variable not set.');
  }

  // Serialized execution through queue
  return new Promise((resolve, reject) => {
    callQueue = callQueue.then(async () => {
      const groq = new Groq({ apiKey });

      let lastError = null;

      for (let cycle = 1; cycle <= MAX_RETRY_CYCLES; cycle++) {
        for (const model of FALLBACK_MODELS) {
          try {
            await paceRequest();

            const completionParams = {
              model,
              messages,
              response_format: { type: 'json_object' },
              max_tokens: 1000,
              max_completion_tokens: 1000,
              temperature: 0.1,
              ...options
            };

            // Include reasoning_effort: "low" for OpenAI OSS reasoning models
            // so they do not exhaust completion tokens on internal reasoning before producing JSON
            if (model.includes('openai/gpt-oss')) {
              completionParams.reasoning_effort = 'low';
            }

            const completion = await groq.chat.completions.create(completionParams);

            const content = completion.choices[0]?.message?.content || '{}';
            return resolve({ content, modelUsed: model });
          } catch (err) {
            lastError = err;
            const errMsg = err.message ? err.message.split('\n')[0] : String(err);
            const isRateLimit = err.status === 429 || /429|rate\s*limit|tpm/i.test(errMsg);

            if (isRateLimit) {
              console.warn(`  [Groq 429 TPM] Model ${model} rate-limited. Falling back to next model...`);
              continue; // Try next model in FALLBACK_MODELS
            } else {
              console.warn(`  [Groq Error] Model ${model} failed (${errMsg}). Trying next fallback model...`);
              continue;
            }
          }
        }

        // All models in this cycle failed
        if (cycle < MAX_RETRY_CYCLES) {
          const waitMs = parseWaitTime(lastError);
          console.warn(`  [Groq All Models 429] All models (${FALLBACK_MODELS.join(', ')}) rate-limited. Waiting ${(waitMs / 1000).toFixed(1)}s before retry cycle ${cycle + 1}/${MAX_RETRY_CYCLES}...`);
          await sleep(waitMs);
        }
      }

      // Exhausted all cycles and fallback models
      reject(lastError || new Error(`Groq request failed across all models (${FALLBACK_MODELS.join(', ')}) after ${MAX_RETRY_CYCLES} cycles.`));
    });
  });
}

module.exports = {
  callGroqWithFallback,
  FALLBACK_MODELS,
  INTER_CALL_DELAY_MS,
  parseWaitTime
};
