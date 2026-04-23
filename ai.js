const { GoogleGenAI } = require('@google/genai');
const { CHUNK_SIZE, CHUNK_OVERLAP, EMBED_MAX_CHARS } = require('./constants');

const genai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Google retired text-embedding-004 — /api/search started 500'ing in prod.
// gemini-embedding-001 is the supported successor on the Gemini Developer API.
// It defaults to 3072 dims but accepts outputDimensionality for downshifting;
// we pin 768 so the existing vec0 virtual table (float[768]) keeps working
// without a schema migration. Old chunks embedded under text-embedding-004 are
// NOT cosine-comparable with the new model — embedAndClassify now tags each
// chunk with its embedding_model so a future "re-embed all" job can target
// stale rows only.
const EMBED_MODEL = 'gemini-embedding-001';
const EMBED_DIM = 768;
const CLASSIFY_MODEL = 'gemini-2.5-flash';

// Split text into overlapping chunks.
function chunkText(text) {
  if (!text || text.length === 0) return [];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + CHUNK_SIZE, text.length);
    chunks.push(text.slice(start, end).trim());
    if (end === text.length) break;
    start += CHUNK_SIZE - CHUNK_OVERLAP;
  }
  return chunks.filter(c => c.length > 20);
}

// Embed a single text string. Returns a number[] at EMBED_DIM dimensions.
async function embed(text) {
  const truncated = text.slice(0, EMBED_MAX_CHARS);
  const response = await genai.models.embedContent({
    model: EMBED_MODEL,
    contents: truncated,
    // gemini-embedding-001 emits 3072-dim vectors by default. Pin to 768 so
    // the blobs continue to fit vec_chunks.embedding(float[768]).
    config: { outputDimensionality: EMBED_DIM },
  });
  // SDK v0.14.x returns { embedding: { values } } or { embeddings: [{ values }] }
  const values = response?.embedding?.values ?? response?.embeddings?.[0]?.values;
  if (!values) throw new Error('Gemini embedContent returned no values');
  return values;
}

// Embed multiple chunks with a delay between calls to respect rate limits.
async function embedChunks(chunks, delayMs = 100) {
  const results = [];
  for (const chunk of chunks) {
    results.push(await embed(chunk));
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
  }
  return results;
}

const CLASSIFY_SYSTEM = `You classify old personal notes from Google Drive into one of six categories.
Output only valid JSON — no markdown fences, no commentary.`;

const DESTINATIONS = ['gloss_artifact_done', 'gloss_artifact_wip', 'gloss_reference', 'comms_person', 'comms_meeting', 'skip'];

const CLASSIFY_PROMPT = (name, drivePath, content, priorResult = null, refinementNotes = null) => `
You are classifying a personal digital note to decide where it belongs in a personal knowledge system.

File name: ${name}
Drive path: ${drivePath || '(root)'}
Content (truncated to 3000 chars):
---
${content.slice(0, 3000)}
---
${priorResult ? `\nPrior classification: ${priorResult.destination} (confidence ${priorResult.confidence})\nUser feedback: ${refinementNotes}\n` : ''}
Classify this file into exactly one destination:
- gloss_artifact_done: a finished creative, professional, or intellectual work (essay, sermon, report, completed project, final letter)
- gloss_artifact_wip: a draft, outline, unfinished project, or work-in-progress worth completing someday
- gloss_reference: evergreen reference material you'd want to consult again (notes on a book, a reference sheet, a resource list, scripture study notes)
- comms_person: notes, profiles, or accumulated information about a specific person or relationship
- comms_meeting: meeting notes, conversation records, call logs, or session summaries
- skip: junk, spam, near-duplicate, administrative cruft, or content not worth archiving (receipts, form confirmations, auto-generated files)

Return JSON with this shape:
{
  "destination": "<one of the six values above>",
  "confidence": <0.0–1.0>,
  "summary": "<one paragraph, 2–4 sentences, describing what this document is and why you classified it this way>",
  "metadata": {
    "people": ["<names mentioned if any>"],
    "topics": ["<key topics>"],
    "date_hint": "<approximate date or date range if discernible, else null>"
  }
}`.trim();

async function classify(file) {
  const content = file.content || '';
  if (!content.trim()) {
    return { destination: 'skip', confidence: 1.0, summary: 'No extractable content.', metadata: {}, _usage: null };
  }
  const response = await genai.models.generateContent({
    model: CLASSIFY_MODEL,
    contents: [{ role: 'user', parts: [{ text: CLASSIFY_PROMPT(file.name, file.drive_path, content) }] }],
    config: {
      systemInstruction: CLASSIFY_SYSTEM,
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens: 1024,
    },
  });
  const raw = (response.text || '').trim();
  const parsed = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```$/, ''));
  if (!DESTINATIONS.includes(parsed.destination)) parsed.destination = 'skip';
  parsed._usage = response.usageMetadata || null;
  return parsed;
}

async function reclassify(file, refinementNotes) {
  const content = file.content || '';
  const priorResult = { destination: file.destination, confidence: file.confidence };
  const response = await genai.models.generateContent({
    model: CLASSIFY_MODEL,
    contents: [{ role: 'user', parts: [{ text: CLASSIFY_PROMPT(file.name, file.drive_path, content, priorResult, refinementNotes) }] }],
    config: {
      systemInstruction: CLASSIFY_SYSTEM,
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens: 1024,
    },
  });
  const raw = (response.text || '').trim();
  const parsed = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```$/, ''));
  if (!DESTINATIONS.includes(parsed.destination)) parsed.destination = 'skip';
  return parsed;
}

// reembedChunk: refresh a single chunk row's vector with the current model.
// Calls through module.exports.embed so tests can stub it.
async function reembedChunk(db, chunk) {
  const vec = await module.exports.embed(chunk.content || '');
  db.updateChunkEmbedding(chunk.id, vec, module.exports.EMBED_MODEL);
  return { id: chunk.id, previous_model: chunk.embedding_model, new_model: module.exports.EMBED_MODEL };
}

module.exports = {
  embed, embedChunks, chunkText, classify, reclassify,
  EMBED_MODEL, EMBED_DIM, reembedChunk,
};
