// Gemini API pricing — USD per 1M tokens.
// Rates are point-in-time estimates; see https://ai.google.dev/gemini-api/docs/pricing
// If pricing changes, edit PRICING and restart.
const PRICING = {
  'text-embedding-004':  { input: 0.025, output: 0 },
  'gemini-2.5-flash':    { input: 0.30,  output: 0.40 }, // output assumes thinking disabled
};

// Rough conversion: English text averages ~4 characters per token.
const CHARS_PER_TOKEN = 4;

// Must match ai.js. Re-declared here to avoid a circular import.
const CHUNK_SIZE = 1600;
const CHUNK_OVERLAP = 200;
const CHUNK_STEP = CHUNK_SIZE - CHUNK_OVERLAP;
const CHUNK_MIN = 20;                       // chunkText() drops chunks shorter than this
const EMBED_MAX_CHARS = 6000;               // embed() truncates each chunk to this
const CLASSIFY_INPUT_OVERHEAD_TOKENS = 350; // system + prompt scaffolding (measured)
const CLASSIFY_INPUT_CONTENT_CHARS = 3000;  // ai.js truncates content to 3000 chars
const CLASSIFY_OUTPUT_TOKENS_EST = 250;     // typical response size; maxOutputTokens is 1024

// Count chunks the same way chunkText() does: sliding window of CHUNK_SIZE
// advancing by CHUNK_STEP, keeping any final fragment ≥ CHUNK_MIN.
function countChunks(chars) {
  if (!chars || chars <= CHUNK_MIN) return 0;
  if (chars <= CHUNK_SIZE) return 1;
  // Full windows end at positions CHUNK_SIZE, 2*STEP+OVERLAP, ... etc.
  // Simplified: number of steps of size CHUNK_STEP to cover the text.
  const windows = Math.ceil((chars - CHUNK_OVERLAP) / CHUNK_STEP);
  // If the final sliver is < CHUNK_MIN, chunkText() drops it.
  const lastStart = (windows - 1) * CHUNK_STEP;
  const lastLen = Math.min(chars - lastStart, CHUNK_SIZE);
  return lastLen >= CHUNK_MIN ? windows : windows - 1;
}

// Total chars actually sent to the embedding API for this file:
//   (n-1) full-size chunks + 1 final chunk, each truncated at EMBED_MAX_CHARS.
// With CHUNK_SIZE (1600) < EMBED_MAX_CHARS (6000), no truncation in practice —
// so total ≈ chars + (n-1) × CHUNK_OVERLAP.
function embedCharsFor(chars) {
  const n = countChunks(chars);
  if (n === 0) return 0;
  if (n === 1) return Math.min(chars, EMBED_MAX_CHARS);
  const lastStart = (n - 1) * CHUNK_STEP;
  const lastLen = Math.min(chars - lastStart, CHUNK_SIZE, EMBED_MAX_CHARS);
  const fullChunkLen = Math.min(CHUNK_SIZE, EMBED_MAX_CHARS);
  return (n - 1) * fullChunkLen + lastLen;
}

// Estimate token usage + cost for one file of given extracted content length.
function estimateFileCost(textChars) {
  const chars = Math.max(textChars | 0, 0);

  const numChunks = countChunks(chars);
  const embedChars = embedCharsFor(chars);
  const embedTokens = embedChars / CHARS_PER_TOKEN;

  // Classification: overhead + truncated content (chars capped), one call per file.
  const classifyContentChars = Math.min(chars, CLASSIFY_INPUT_CONTENT_CHARS);
  const classifyInputTokens  = CLASSIFY_INPUT_OVERHEAD_TOKENS + classifyContentChars / CHARS_PER_TOKEN;
  const classifyOutputTokens = CLASSIFY_OUTPUT_TOKENS_EST;

  const embedCost   = (embedTokens         / 1_000_000) * PRICING['text-embedding-004'].input;
  const classifyIn  = (classifyInputTokens / 1_000_000) * PRICING['gemini-2.5-flash'].input;
  const classifyOut = (classifyOutputTokens/ 1_000_000) * PRICING['gemini-2.5-flash'].output;

  return {
    numChunks, embedChars, embedTokens, classifyInputTokens, classifyOutputTokens,
    embedCost, classifyInputCost: classifyIn, classifyOutputCost: classifyOut,
    totalCost: embedCost + classifyIn + classifyOut,
  };
}

// Calculate actual cost from measured usage. Prefer real token counts from
// Gemini's usageMetadata; fall back to char-based estimates when absent.
function actualFileCost({ embeddedChars = 0, classifyInputTokens, classifyOutputTokens,
                          classifyInputChars }) {
  const embedTokens = embeddedChars / CHARS_PER_TOKEN;
  const inTokens  = classifyInputTokens
    ?? (CLASSIFY_INPUT_OVERHEAD_TOKENS + (classifyInputChars || 0) / CHARS_PER_TOKEN);
  const outTokens = classifyOutputTokens ?? CLASSIFY_OUTPUT_TOKENS_EST;

  const embedCost   = (embedTokens / 1_000_000) * PRICING['text-embedding-004'].input;
  const classifyIn  = (inTokens    / 1_000_000) * PRICING['gemini-2.5-flash'].input;
  const classifyOut = (outTokens   / 1_000_000) * PRICING['gemini-2.5-flash'].output;
  return {
    embedTokens, classifyInputTokens: inTokens, classifyOutputTokens: outTokens,
    cost: embedCost + classifyIn + classifyOut,
  };
}

// Format USD — shows more precision for tiny amounts.
function formatUsd(n) {
  if (n == null || isNaN(n)) return '$0.00';
  if (n < 0.01)   return `$${n.toFixed(4)}`;
  if (n < 1)      return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

module.exports = {
  PRICING, CHARS_PER_TOKEN,
  CHUNK_SIZE, CHUNK_OVERLAP, EMBED_MAX_CHARS, CLASSIFY_INPUT_CONTENT_CHARS,
  countChunks, embedCharsFor,
  estimateFileCost, actualFileCost, formatUsd,
};
