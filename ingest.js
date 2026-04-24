// Ingestion pipeline: crawl Google Drive → extract text → embed → classify.
//
// Flow is split into two phases so the user can see a cost estimate
// before committing to the paid AI calls:
//
//   1) POST /api/ingest/crawl   — fast, free (just Drive metadata)
//   2) (UI shows cost estimate)
//   3) POST /api/ingest/process — extract + embed + classify (incurs cost)

const db = require('./db');
const google = require('./google');
const ai = require('./ai');
const pricing = require('./pricing');

let pdfParse = null;
function getPdfParse() {
  if (!pdfParse) pdfParse = require('pdf-parse');
  return pdfParse;
}

let running = false;
let runningPhase = null; // 'crawl' | 'process' | null
let cancelRequested = false;
const listeners = new Set();

function cancel() {
  if (!running) return false;
  cancelRequested = true;
  broadcast('phase', { phase: runningPhase, message: 'Cancelling…' });
  return true;
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of listeners) { try { res.write(msg); } catch {} }
}

function addListener(res) {
  listeners.add(res);
  res.on('close', () => listeners.delete(res));
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Mime types we can extract text from — matches extractOne() below.
const GOOGLE_NATIVE_MIMES = new Set(Object.keys(google.EXPORT_MAP));

// Writing-focused MIME allowlist. Excludes all code/binary types.
const WRITING_MIMES = new Set([
  'text/plain', 'text/markdown', 'text/html', 'text/texmacs', 'text/csv', 'text/rtf',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
  'application/x-iwork-pages-sffpages',
  'application/x-iwork-keynote-sffkey',
  'application/x-iwork-numbers-sffnumbers',
  'application/epub+zip',
  'application/rtf',
]);

// Extension blocklist — catches code files that sneak through as text/plain.
const CODE_EXTENSIONS = new Set([
  'js','mjs','cjs','jsx','ts','tsx','map',
  'py','pyc','pyo','pyd',
  'rb','php','go','rs','java','class','jar','kt','swift',
  'c','h','cpp','cc','cxx','hpp','hxx','cs','vb','fs',
  'scala','clj','hs','ml','ex','exs','lua','pl','pm','r','jl',
  'sh','bash','zsh','fish','ps1','bat','cmd',
  'css','scss','sass','less',
  'json','yaml','yml','toml','ini','cfg','conf',
  'xml','xsl','dtd','xsd',
  'sql','lock','sum','log',
  'wasm','so','dll','dylib','o','a',
]);

// Compound extension patterns (checked before the single-ext blocklist).
const CODE_COMPOUND_SUFFIXES = [
  '.d.ts','.d.ts.map','.d.cts','.d.mts','.d.mts.map',
  '.js.map','.cjs.map','.mjs.map','.ts.map',
  '.test.ts','.test.js','.spec.ts','.spec.js',
  '.min.js','.min.css',
];

function getExt(name) {
  if (!name) return '';
  const lower = name.toLowerCase();
  for (const suffix of CODE_COMPOUND_SUFFIXES) {
    if (lower.endsWith(suffix)) return suffix.slice(1); // skip leading dot
  }
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot + 1) : '';
}

function isProcessable(mime, name, excludeConfig = null) {
  if (!mime) return false;
  // User-configured exclusions take priority over the hardcoded allowlists.
  if (excludeConfig) {
    if (excludeConfig.excluded_mime_types?.includes(mime)) return false;
    const ext = getExt(name);
    if (ext && excludeConfig.excluded_extensions?.includes(ext)) return false;
  }
  if (GOOGLE_NATIVE_MIMES.has(mime)) return true;
  if (!WRITING_MIMES.has(mime)) return false;
  // Even allowed MIME types get blocked if the extension is clearly code.
  if (CODE_EXTENSIONS.has(getExt(name))) return false;
  return true;
}

// ── Estimate ─────────────────────────────────────────────────────────────────

// Char-count assumption for Google-native docs (no size field in Drive API).
const ASSUMED_CHARS = {
  'application/vnd.google-apps.document':     8000,
  'application/vnd.google-apps.spreadsheet':  4000,
  'application/vnd.google-apps.presentation': 3000,
};
// For non-Google files, bytes roughly correspond to chars for text/PDF.
// Caps are defensive ceilings for pathologically large files, not typical ones.
function charsFromSize(sizeBytes, mime) {
  if (mime === 'application/pdf')      return Math.min(sizeBytes * 0.4, 2_000_000); // ~40% extractable
  if (mime.startsWith('text/'))        return Math.min(sizeBytes,       5_000_000);
  return 4000;
}

function estimate() {
  const rows = db.getUnindexedByMime();
  const excludeConfig = db.getIngestConfig();
  let processable = 0, skipped = 0;
  let totalEmbedCost = 0, totalClassifyIn = 0, totalClassifyOut = 0;
  const breakdown = [];

  for (const row of rows) {
    if (!isProcessable(row.mime_type, null, excludeConfig)) {
      skipped += row.count;
      continue;
    }
    let charsPerFile;
    if (ASSUMED_CHARS[row.mime_type]) {
      charsPerFile = ASSUMED_CHARS[row.mime_type];
    } else if (row.total_size && row.count) {
      charsPerFile = charsFromSize(row.total_size / row.count, row.mime_type);
    } else {
      charsPerFile = 4000;
    }

    const c = pricing.estimateFileCost(charsPerFile);
    totalEmbedCost    += c.embedCost          * row.count;
    totalClassifyIn   += c.classifyInputCost  * row.count;
    totalClassifyOut  += c.classifyOutputCost * row.count;
    processable += row.count;
    breakdown.push({
      mime_type: row.mime_type,
      count: row.count,
      avg_chars: Math.round(charsPerFile),
      est_cost: c.totalCost * row.count,
    });
  }

  breakdown.sort((a, b) => b.est_cost - a.est_cost);

  return {
    files_processable: processable,
    files_skipped: skipped,
    files_total: processable + skipped,
    embed_cost: totalEmbedCost,
    classify_input_cost: totalClassifyIn,
    classify_output_cost: totalClassifyOut,
    total_cost: totalEmbedCost + totalClassifyIn + totalClassifyOut,
    breakdown,
  };
}

// ── Actual cost tracking ──────────────────────────────────────────────────────

function getActualCost() {
  const v = db.getSyncState('actual_cost_usd');
  return v ? parseFloat(v) : 0;
}
function addActualCost(delta) {
  const curr = getActualCost();
  db.setSyncState('actual_cost_usd', String(curr + delta));
}
function resetActualCost() {
  db.setSyncState('actual_cost_usd', '0');
}

// ── Phase 1: crawl ────────────────────────────────────────────────────────────

async function crawl(folderIds = null) {
  broadcast('phase', { phase: 'crawl', message: 'Mapping Drive folders…' });

  const folderMap = await google.buildFolderMap();
  const pathCache = new Map();

  // If folderIds is provided, compute the descendant set to filter against.
  const allowed = folderIds && folderIds.length
    ? google.computeDescendantSet(folderIds, folderMap)
    : null;

  broadcast('phase', {
    phase: 'crawl',
    message: allowed
      ? `Scanning ${allowed.size.toLocaleString()} folders…`
      : 'Listing Google Drive files…',
  });

  let total = 0, kept = 0;
  await google.listAllFiles(async (batch) => {
    if (cancelRequested) return;
    let filtered = batch;
    if (allowed) {
      filtered = batch.filter(f => (f.parents || []).some(p => allowed.has(p)));
    }
    const rows = filtered.map(f => ({
      id: f.id,
      name: f.name,
      mime_type: f.mimeType,
      modified_at: f.modifiedTime ? Math.floor(new Date(f.modifiedTime).getTime() / 1000) : null,
      size: f.size ? parseInt(f.size, 10) : null,
      drive_path: google.resolveFolderPath(f.parents || [], folderMap, pathCache),
      web_view_link: f.webViewLink || null,
    }));
    if (rows.length > 0) db.upsertFilesBatch(rows);
    total += batch.length;
    kept += rows.length;
    broadcast('progress', { phase: 'crawl', files_crawled: total, files_kept: kept });
  }, () => cancelRequested);

  if (cancelRequested) {
    broadcast('phase', {
      phase: 'crawl',
      message: `Crawl cancelled — ${kept.toLocaleString()} files saved`,
      done: true,
      cancelled: true,
    });
    return;
  }

  if (folderIds && folderIds.length) {
    db.setSyncState('crawl_folder_ids', JSON.stringify(folderIds));
  } else {
    db.setSyncState('crawl_folder_ids', '');
  }
  db.setSyncState('crawl_complete', '1');
  broadcast('phase', {
    phase: 'crawl',
    message: `Crawl complete — ${kept.toLocaleString()} files indexed`,
    done: true,
    estimate: estimate(),
  });
}

// ── Phase 2: process (extract + embed + classify) ─────────────────────────────

async function extractOne(file, excludeConfig = null) {
  const { id, mime_type, name } = file;

  // Skip non-writing files early — don't even hit the Drive API.
  if (!isProcessable(mime_type, name, excludeConfig)) {
    db.setFileContent(id, null, 'skipped');
    return 'skipped';
  }

  let content = null, status = 'skipped';

  if (GOOGLE_NATIVE_MIMES.has(mime_type)) {
    const text = await google.exportFileText(id, mime_type);
    if (text && text.trim()) { content = text.trim(); status = 'done'; } else status = 'skipped';
  } else if (mime_type === 'application/pdf') {
    try {
      const buf = await google.exportFileText(id, mime_type);
      if (buf) {
        const result = await getPdfParse()(buf);
        content = result.text?.trim() || null;
        status = content ? 'done' : 'skipped';
      }
    } catch { status = 'failed'; }
  } else {
    // text/* and other writing MIME types
    const text = await google.exportFileText(id, mime_type);
    if (text && text.trim()) { content = text.trim(); status = 'done'; } else status = 'skipped';
  }

  db.setFileContent(id, content, status);
  return status;
}

async function extract() {
  broadcast('phase', { phase: 'extract', message: 'Extracting text from files…' });
  const excludeConfig = db.getIngestConfig();
  let done = 0;
  while (true) {
    if (cancelRequested) break;
    const batch = db.getPendingFiles(20);
    if (batch.length === 0) break;
    for (const file of batch) {
      if (cancelRequested) break;
      try { await extractOne(file, excludeConfig); }
      catch { db.setFileContent(file.id, null, 'failed'); }
      done++;
      if (done % 10 === 0) {
        broadcast('progress', { phase: 'extract', files_extracted: done });
        await sleep(150);
      }
    }
  }
  broadcast('phase', {
    phase: 'extract',
    message: cancelRequested ? `Extraction cancelled — ${done} processed` : `Extraction complete — ${done} files processed`,
    done: true,
    cancelled: cancelRequested,
  });
}

async function embedAndClassify() {
  broadcast('phase', { phase: 'classify', message: 'Embedding and classifying…' });
  let done = 0;

  while (true) {
    if (cancelRequested) break;
    const batch = db.getUnindexedFiles(10);
    if (batch.length === 0) break;

    for (const { id } of batch) {
      if (cancelRequested) break;
      const file = db.getFile(id);
      if (!file || !file.content) { db.setFileIndexed(id); done++; continue; }

      try {
        // Embed chunks
        const chunks = ai.chunkText(file.content);
        let embeddedChars = 0;
        if (chunks.length > 0) {
          const embeddings = await ai.embedChunks(chunks, 150);
          db.clearChunks(id);
          db.insertChunksBatch(
            id,
            chunks.map((c, i) => ({ content: c, embedding: embeddings[i] })),
            ai.EMBED_MODEL,
          );
          embeddedChars = chunks.reduce((s, c) => s + c.length, 0);
        }
        await sleep(150);

        // Classify
        const result = await ai.classify(file);
        db.upsertSuggestion(id, result);
        db.setFileIndexed(id);

        // Track actual cost — use Gemini's usageMetadata when available.
        const usage = result._usage || {};
        const ac = pricing.actualFileCost({
          embeddedChars,
          classifyInputTokens:  usage.promptTokenCount,
          classifyOutputTokens: usage.candidatesTokenCount,
          classifyInputChars:   Math.min(file.content.length, pricing.CLASSIFY_INPUT_CONTENT_CHARS),
        });
        addActualCost(ac.cost);

        done++;
        if (done % 5 === 0) {
          broadcast('progress', {
            phase: 'classify',
            files_classified: done,
            actual_cost: getActualCost(),
          });
        }
        await sleep(250);
      } catch (e) {
        const msg = e?.message || '';
        if (msg.includes('429') || msg.includes('rate') || msg.includes('quota')) {
          // Rate-limited — pause and retry this file next iteration (don't mark indexed).
          broadcast('phase', { phase: 'classify', message: 'Rate limited — waiting 30s…' });
          await sleep(30_000);
        } else {
          // Permanent failure — mark indexed so we don't loop forever, but log it.
          console.error(`[classify] permanent failure for ${id}:`, msg);
          db.setFileIndexed(id);
          done++;
        }
      }
    }
  }

  broadcast('phase', {
    phase: 'classify',
    message: cancelRequested
      ? `Classification cancelled — ${done} processed`
      : `Classification complete — ${done} files classified`,
    done: true,
    cancelled: cancelRequested,
    actual_cost: getActualCost(),
  });
}

// ── Entry points ──────────────────────────────────────────────────────────────

async function runCrawl(folderIds = null) {
  if (running) return { started: false, reason: 'already running' };
  if (google.isDisabled()) return { started: false, reason: 'Google Drive not configured' };
  running = true; runningPhase = 'crawl'; cancelRequested = false;
  db.setSyncState('ingest_running', '1');
  // BK-P-01: persist that a crawl is in flight so a crash can resume.
  db.saveIngestState({ phase: 'crawl', cursor: { folder_ids: folderIds || null } });
  (async () => {
    let ok = false;
    try { await crawl(folderIds); ok = true; broadcast('done', { phase: 'crawl', stats: db.getSyncStats(), estimate: estimate(), cancelled: cancelRequested }); }
    catch (e) { broadcast('error', { message: e.message }); }
    finally {
      running = false; runningPhase = null; cancelRequested = false;
      db.setSyncState('ingest_running', '0');
      db.clearIngestState();
      // last_ingest_at feeds /api/status, polled by maestro. Without this
      // it was always null — the suite-wide status metric was unusable.
      if (ok) db.setSyncState('last_ingest_at', String(Date.now()));
    }
  })();
  return { started: true };
}

async function runProcess() {
  if (running) return { started: false, reason: 'already running' };
  if (google.isDisabled()) return { started: false, reason: 'Google Drive not configured' };
  running = true; runningPhase = 'process'; cancelRequested = false;
  db.setSyncState('ingest_running', '1');
  db.saveIngestState({ phase: 'process', cursor: null });
  resetActualCost();
  (async () => {
    let ok = false;
    try {
      await extract();
      await embedAndClassify();
      ok = true;
      broadcast('done', { phase: 'process', stats: db.getSyncStats(), actual_cost: getActualCost() });
    } catch (e) { broadcast('error', { message: e.message }); }
    finally {
      running = false; runningPhase = null;
      db.setSyncState('ingest_running', '0');
      db.clearIngestState();
      if (ok) db.setSyncState('last_ingest_at', String(Date.now()));
    }
  })();
  return { started: true };
}

// BK-P-01: called on server startup. If a persisted ingest_state row is
// present, it means the previous process crashed mid-run. Queue the same
// phase again so processing resumes from the remaining pending/unindexed
// rows. Never runs unless Google Drive is configured — otherwise the
// cron-style caller (startupResume) just returns false.
function startupResume() {
  const state = db.getIngestState();
  if (!state || !state.phase) return { resumed: false };
  if (google.isDisabled()) {
    db.clearIngestState();
    return { resumed: false, reason: 'google-drive-disabled' };
  }
  try {
    if (state.phase === 'crawl') {
      runCrawl(state.cursor?.folder_ids || null);
    } else if (state.phase === 'process') {
      runProcess();
    } else {
      db.clearIngestState();
      return { resumed: false, reason: `unknown-phase:${state.phase}` };
    }
    return { resumed: true, phase: state.phase };
  } catch (e) {
    return { resumed: false, reason: e.message };
  }
}

function isRunning() { return running; }
function getPhase() { return runningPhase; }

module.exports = {
  runCrawl, runProcess, cancel, isRunning, getPhase, addListener,
  estimate, getActualCost, isProcessable, startupResume,
};
