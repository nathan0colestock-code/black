const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const os = require('os');
const sqliteVec = require('sqlite-vec');

// sqlite-vec@0.1.6 doesn't export serialize_float32 (only getLoadablePath + load).
// Every float32 vector we insert or query needs to be serialized as the raw
// little-endian bytes of a Float32Array so vec0's float[N] BLOB column accepts
// it. One helper, used by every insertChunk / updateChunkEmbedding / search call.
function serialize_float32(values) {
  const f32 = new Float32Array(values);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

const rawDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_DIR = rawDir.startsWith('~')
  ? path.join(os.homedir(), rawDir.slice(2))
  : rawDir;
const DB_PATH = path.join(DATA_DIR, 'black.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
sqliteVec.load(db);

db.exec(`
  CREATE TABLE IF NOT EXISTS google_tokens (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    access_token TEXT,
    refresh_token TEXT,
    expires_at TEXT,
    scope TEXT,
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime_type TEXT,
    modified_at INTEGER,
    size INTEGER,
    drive_path TEXT,
    web_view_link TEXT,
    content TEXT,
    extract_status TEXT DEFAULT 'pending',
    indexed_at INTEGER,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    -- Which embedding model produced vec_chunks.embedding for this chunk.
    -- Defaults to 'text-embedding-004' so pre-existing rows (from before
    -- the column existed) are correctly labeled as stale after the
    -- 2026-04 upgrade to gemini-embedding-001. See ai.js EMBED_MODEL.
    embedding_model TEXT DEFAULT 'text-embedding-004'
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);

  CREATE TABLE IF NOT EXISTS suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    status TEXT DEFAULT 'pending',
    destination TEXT,
    confidence REAL,
    summary TEXT,
    metadata TEXT,
    refinement_notes TEXT,
    pushed_at INTEGER,
    push_result TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_suggestions_status ON suggestions(status);
  CREATE INDEX IF NOT EXISTS idx_suggestions_file ON suggestions(file_id);

  CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  -- BK-P-01: persist ingest progress so a crash resumes instead of restarting.
  -- Singleton row (id = 1). Phase is 'crawl' | 'process' | null. cursor is
  -- opaque JSON the ingest pipeline writes whatever it needs to restart
  -- (last-seen page token, file offset, etc.).
  CREATE TABLE IF NOT EXISTS ingest_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    phase TEXT,
    cursor TEXT,
    started_at INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS recommendation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id TEXT NOT NULL REFERENCES files(id),
    surfaced_at TEXT NOT NULL DEFAULT (datetime('now')),
    reason TEXT,
    action TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_rec_log_file ON recommendation_log(file_id);
  CREATE INDEX IF NOT EXISTS idx_rec_log_surfaced ON recommendation_log(surfaced_at DESC);
`);

// vec0 virtual table can't use IF NOT EXISTS in all versions; guard with a query
try {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
    chunk_id INTEGER PRIMARY KEY,
    embedding float[768]
  )`);
} catch (e) {
  if (!e.message.includes('already exists')) throw e;
}

// Track which embedding model produced each chunk's vector. When the app's
// EMBED_MODEL changes, /api/files/reembed-stale finds rows needing refresh.
// Pre-existing rows default to 'text-embedding-004' — the only model in use
// before the 2026-04 upgrade to gemini-embedding-001.
try {
  const cols = db.prepare(`PRAGMA table_info(chunks)`).all().map(r => r.name);
  if (!cols.includes('embedding_model')) {
    db.exec(`ALTER TABLE chunks ADD COLUMN embedding_model TEXT DEFAULT 'text-embedding-004'`);
    db.exec(`UPDATE chunks SET embedding_model = 'text-embedding-004' WHERE embedding_model IS NULL`);
  }
} catch (e) {
  if (!/duplicate column/i.test(e.message)) console.warn('[db] embedding_model migration:', e.message);
}

// ── Google tokens ────────────────────────────────────────────────────────────

function getGoogleTokens() {
  return db.prepare('SELECT * FROM google_tokens WHERE id = 1').get();
}

function saveGoogleTokens({ access_token, refresh_token, expires_at, scope }) {
  db.prepare(`
    INSERT INTO google_tokens(id, access_token, refresh_token, expires_at, scope, updated_at)
    VALUES (1, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      access_token   = excluded.access_token,
      refresh_token  = COALESCE(excluded.refresh_token, google_tokens.refresh_token),
      expires_at     = excluded.expires_at,
      scope          = excluded.scope,
      updated_at     = excluded.updated_at
  `).run(access_token, refresh_token, expires_at, scope);
}

function clearGoogleTokens() {
  db.prepare('DELETE FROM google_tokens WHERE id = 1').run();
}

// ── Files ────────────────────────────────────────────────────────────────────

function upsertFile(file) {
  db.prepare(`
    INSERT INTO files(id, name, mime_type, modified_at, size, drive_path, web_view_link)
    VALUES (@id, @name, @mime_type, @modified_at, @size, @drive_path, @web_view_link)
    ON CONFLICT(id) DO UPDATE SET
      name          = excluded.name,
      mime_type     = excluded.mime_type,
      size          = excluded.size,
      drive_path    = excluded.drive_path,
      web_view_link = excluded.web_view_link,
      -- If Drive says the file changed, requeue it for reprocessing.
      modified_at    = excluded.modified_at,
      extract_status = CASE
        WHEN excluded.modified_at > files.modified_at THEN 'pending'
        ELSE files.extract_status
      END,
      indexed_at = CASE
        WHEN excluded.modified_at > files.modified_at THEN NULL
        ELSE files.indexed_at
      END
  `).run(file);
}

const upsertFilesBatch = db.transaction((files) => {
  for (const f of files) upsertFile(f);
});

function getFile(id) {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id);
}

function getPendingFiles(limit = 50) {
  return db.prepare(`
    SELECT id, name, mime_type, size
    FROM files WHERE extract_status = 'pending'
    ORDER BY created_at LIMIT ?
  `).all(limit);
}

function getUnindexedFiles(limit = 50) {
  return db.prepare(`
    SELECT id FROM files
    WHERE extract_status = 'done' AND indexed_at IS NULL
    LIMIT ?
  `).all(limit);
}

// Files whose chunks were embedded under a different model than the one
// currently in use. Feeds an eventual "re-embed everything on the new model"
// job — the caller resets indexed_at to null for these files so the normal
// embedAndClassify loop picks them up again.
function getFilesWithStaleEmbeddings(currentModel, limit = 50) {
  return db.prepare(`
    SELECT DISTINCT f.id
    FROM files f
    JOIN chunks c ON c.file_id = f.id
    WHERE f.extract_status = 'done'
      AND c.embedding_model != ?
    LIMIT ?
  `).all(currentModel, limit);
}

function setFileContent(id, content, status) {
  db.prepare('UPDATE files SET content = ?, extract_status = ? WHERE id = ?').run(content, status, id);
}

function setFileIndexed(id) {
  db.prepare('UPDATE files SET indexed_at = unixepoch() WHERE id = ?').run(id);
}

function getFileCounts() {
  return db.prepare(`
    SELECT
      COUNT(*) as total,
      COUNT(CASE WHEN extract_status IN ('done','skipped') THEN 1 END) as extracted,
      COUNT(CASE WHEN indexed_at IS NOT NULL THEN 1 END) as classified
    FROM files
  `).get();
}

// Group unindexed files by mime type with size sums — for cost estimation.
function getUnindexedByMime() {
  return db.prepare(`
    SELECT mime_type, COUNT(*) as count, COALESCE(SUM(size), 0) as total_size
    FROM files
    WHERE indexed_at IS NULL
    GROUP BY mime_type
  `).all();
}

// ── Chunks + vectors ──────────────────────────────────────────────────────────

function insertChunk(fileId, chunkIndex, content, embeddingValues, embeddingModel = null) {
  const info = db.prepare(
    'INSERT INTO chunks(file_id, chunk_index, content, embedding_model) VALUES (?, ?, ?, ?)'
  ).run(fileId, chunkIndex, content, embeddingModel);
  const chunkId = info.lastInsertRowid;
  const blob = serialize_float32(embeddingValues);
  db.prepare('INSERT INTO vec_chunks(chunk_id, embedding) VALUES (?, ?)').run(chunkId, blob);
  return chunkId;
}

const insertChunksBatch = db.transaction((fileId, chunks, embeddingModel = null) => {
  for (let i = 0; i < chunks.length; i++) {
    insertChunk(fileId, i, chunks[i].content, chunks[i].embedding, embeddingModel);
  }
});

// Stale-embedding support: find chunks whose embedding_model differs from
// the current model so re-embed can rebuild only what changed.
function listStaleChunks(currentModel, limit = 100) {
  return db.prepare(`
    SELECT id, file_id, chunk_index, content, embedding_model
    FROM chunks
    WHERE embedding_model IS NULL OR embedding_model != ?
    ORDER BY id
    LIMIT ?
  `).all(currentModel, limit);
}
function countStaleChunks(currentModel) {
  const r = db.prepare(`
    SELECT COUNT(*) AS n FROM chunks
    WHERE embedding_model IS NULL OR embedding_model != ?
  `).get(currentModel);
  return r?.n || 0;
}
// Replace one chunk's vector + model in place. Chunk_id stays stable so
// any external refs don't break.
function updateChunkEmbedding(chunkId, embeddingValues, embeddingModel) {
  const blob = serialize_float32(embeddingValues);
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(chunkId);
    db.prepare('INSERT INTO vec_chunks(chunk_id, embedding) VALUES (?, ?)').run(chunkId, blob);
    db.prepare('UPDATE chunks SET embedding_model = ? WHERE id = ?').run(embeddingModel, chunkId);
  });
  tx();
}

function clearChunks(fileId) {
  const ids = db.prepare('SELECT id FROM chunks WHERE file_id = ?').all(fileId).map(r => r.id);
  for (const id of ids) db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(id);
  db.prepare('DELETE FROM chunks WHERE file_id = ?').run(fileId);
}

function semanticSearch(queryEmbeddingValues, k = 20) {
  const blob = serialize_float32(queryEmbeddingValues);
  // vec0 KNN requires `k = ?` as an explicit WHERE-side constraint, NOT a
  // trailing LIMIT — the optimizer uses k to bound the nearest-neighbor
  // scan itself. ORDER BY / LIMIT alone returns the "A LIMIT or 'k = ?'
  // constraint is required" error.
  //
  // BK-I-03: include embedding_model_version so callers can tell when a hit
  // was produced under an older model (cosine comparability caveats).
  return db.prepare(`
    SELECT v.chunk_id, v.distance, c.content, c.file_id,
           c.embedding_model AS embedding_model_version,
           f.name, f.drive_path, f.web_view_link, f.mime_type
    FROM vec_chunks v
    JOIN chunks c ON c.id = v.chunk_id
    JOIN files f ON f.id = c.file_id
    WHERE v.embedding MATCH ? AND k = ?
    ORDER BY v.distance
  `).all(blob, k);
}

function similarFiles(queryEmbeddingValues, excludeFileId, k = 3) {
  const blob = serialize_float32(queryEmbeddingValues);
  // Over-fetch (k * 5) before filtering out the excluded file, then dedupe
  // client-side to return unique file_ids. vec0 needs k in the WHERE clause.
  const rows = db.prepare(`
    SELECT c.file_id, v.distance, f.name, f.drive_path
    FROM vec_chunks v
    JOIN chunks c ON c.id = v.chunk_id
    JOIN files f ON f.id = c.file_id
    WHERE v.embedding MATCH ? AND k = ?
      AND c.file_id != ?
    ORDER BY v.distance
  `).all(blob, k * 5, excludeFileId);
  const seen = new Set();
  const result = [];
  for (const row of rows) {
    if (!seen.has(row.file_id) && result.length < k) {
      seen.add(row.file_id);
      result.push(row);
    }
  }
  return result;
}

// ── Suggestions ───────────────────────────────────────────────────────────────

function upsertSuggestion(fileId, data) {
  const existing = db.prepare('SELECT id FROM suggestions WHERE file_id = ?').get(fileId);
  if (existing) {
    db.prepare(`
      UPDATE suggestions
      SET destination = ?, confidence = ?, summary = ?, metadata = ?, status = 'pending'
      WHERE file_id = ?
    `).run(data.destination, data.confidence, data.summary, JSON.stringify(data.metadata || {}), fileId);
    return existing.id;
  }
  const info = db.prepare(`
    INSERT INTO suggestions(file_id, destination, confidence, summary, metadata)
    VALUES (?, ?, ?, ?, ?)
  `).run(fileId, data.destination, data.confidence, data.summary, JSON.stringify(data.metadata || {}));
  return info.lastInsertRowid;
}

function getSuggestionByFileId(fileId) {
  const s = db.prepare(`
    SELECT * FROM suggestions WHERE file_id = ? ORDER BY id DESC LIMIT 1
  `).get(fileId);
  if (!s) return null;
  if (s.metadata) try { s.metadata = JSON.parse(s.metadata); } catch {}
  if (s.push_result) try { s.push_result = JSON.parse(s.push_result); } catch {}
  return s;
}

function getSuggestionWithFile(id) {
  const s = db.prepare(`
    SELECT s.*, f.name, f.drive_path, f.web_view_link, f.mime_type, f.content
    FROM suggestions s
    JOIN files f ON f.id = s.file_id
    WHERE s.id = ?
  `).get(id);
  if (!s) return null;
  if (s.metadata) try { s.metadata = JSON.parse(s.metadata); } catch {}
  if (s.push_result) try { s.push_result = JSON.parse(s.push_result); } catch {}
  return s;
}

function getNextPending() {
  const s = db.prepare(`
    SELECT s.id, s.file_id, s.destination, s.confidence, s.summary, s.metadata,
           s.refinement_notes, f.name, f.drive_path, f.web_view_link, f.mime_type
    FROM suggestions s
    JOIN files f ON f.id = s.file_id
    WHERE s.status = 'pending'
    ORDER BY s.id
    LIMIT 1
  `).get();
  if (!s) return null;
  if (s.metadata) try { s.metadata = JSON.parse(s.metadata); } catch {}
  return s;
}

function getSuggestions({ status = 'pending', limit = 50, offset = 0 } = {}) {
  return db.prepare(`
    SELECT s.id, s.file_id, s.status, s.destination, s.confidence, s.summary,
           f.name, f.drive_path, f.web_view_link
    FROM suggestions s
    JOIN files f ON f.id = s.file_id
    WHERE s.status = ?
    ORDER BY s.id
    LIMIT ? OFFSET ?
  `).all(status, limit, offset);
}

function getSuggestionCounts() {
  return db.prepare(`
    SELECT
      COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending,
      COUNT(CASE WHEN status = 'approved' THEN 1 END) as approved,
      COUNT(CASE WHEN status = 'rejected' THEN 1 END) as rejected,
      COUNT(CASE WHEN status = 'snoozed' THEN 1 END) as snoozed,
      COUNT(*) as total
    FROM suggestions
  `).get();
}

function updateSuggestion(id, updates) {
  const cols = Object.keys(updates);
  const vals = Object.values(updates);
  db.prepare(
    `UPDATE suggestions SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`
  ).run(...vals, id);
}

// ── Sync state ────────────────────────────────────────────────────────────────

function getSyncState(key) {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSyncState(key, value) {
  db.prepare('INSERT OR REPLACE INTO sync_state(key, value) VALUES (?, ?)').run(key, String(value));
}

function getSyncStats() {
  const files = getFileCounts();
  const suggestions = getSuggestionCounts();
  return {
    crawl_complete: getSyncState('crawl_complete') === '1',
    ingest_running: getSyncState('ingest_running') === '1',
    files_total: files.total,
    files_extracted: files.extracted,
    files_classified: files.classified,
    suggestions_pending: suggestions.pending,
    suggestions_approved: suggestions.approved,
    suggestions_rejected: suggestions.rejected,
    suggestions_snoozed: suggestions.snoozed,
  };
}

// ── Ingest state (BK-P-01) ───────────────────────────────────────────────────
//
// Singleton row at id = 1 tracks whatever the ingest pipeline needs to resume
// after a crash. On startup, loadIngestState() returns the last persisted
// cursor; the pipeline then seeks forward rather than restarting.

function getIngestState() {
  const row = db.prepare('SELECT * FROM ingest_state WHERE id = 1').get();
  if (!row) return null;
  let cursor = null;
  if (row.cursor) { try { cursor = JSON.parse(row.cursor); } catch { cursor = row.cursor; } }
  return { phase: row.phase, cursor, started_at: row.started_at, updated_at: row.updated_at };
}

function saveIngestState({ phase, cursor }) {
  const c = cursor == null ? null : JSON.stringify(cursor);
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO ingest_state (id, phase, cursor, started_at, updated_at)
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      phase = excluded.phase,
      cursor = excluded.cursor,
      updated_at = excluded.updated_at
  `).run(phase || null, c, now, now);
}

function clearIngestState() {
  db.prepare('DELETE FROM ingest_state WHERE id = 1').run();
}

// ── Archive ingest (Scribe → Black) ──────────────────────────────────────────
// Upsert a document from an external source (kind = 'scribe' etc.). We map
// onto the existing `files` table with a synthetic id `${kind}:${doc_id}` so
// scribe exports coexist with Drive files without a schema migration. The
// extracted text is stored verbatim on files.content and the row is marked
// indexed_at = NULL so the next ingest cycle re-embeds it.

function upsertArchiveDoc({ kind, doc_id, title, date, collection, body_text, url }) {
  const id = `${kind}:${doc_id}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const modifiedAt = date ? Math.floor(Date.parse(date) / 1000) || nowSec : nowSec;
  // drive_path = collection label so the existing UI can group by "folder".
  const drivePath = collection ? `/${kind}/${collection}` : `/${kind}`;
  db.prepare(`
    INSERT INTO files(id, name, mime_type, modified_at, size, drive_path, web_view_link, content, extract_status, indexed_at)
    VALUES (?, ?, 'text/plain', ?, ?, ?, ?, ?, 'done', NULL)
    ON CONFLICT(id) DO UPDATE SET
      name          = excluded.name,
      modified_at   = excluded.modified_at,
      size          = excluded.size,
      drive_path    = excluded.drive_path,
      web_view_link = excluded.web_view_link,
      content       = excluded.content,
      extract_status= 'done',
      -- Null indexed_at so the re-embed cycle picks it up again.
      indexed_at    = NULL
  `).run(
    id,
    title || doc_id,
    modifiedAt,
    body_text ? Buffer.byteLength(body_text, 'utf8') : 0,
    drivePath,
    url || null,
    body_text || '',
  );
  return { id, source: kind };
}

// ── Ingest exclusion config ───────────────────────────────────────────────────

function getIngestConfig() {
  const v = getSyncState('ingest_exclude_config');
  if (!v) return { excluded_mime_types: [], excluded_extensions: [] };
  try { return JSON.parse(v); } catch { return { excluded_mime_types: [], excluded_extensions: [] }; }
}

function setIngestConfig(config) {
  setSyncState('ingest_exclude_config', JSON.stringify(config));
}

module.exports = {
  getGoogleTokens, saveGoogleTokens, clearGoogleTokens,
  upsertFile, upsertFilesBatch, getFile, getPendingFiles, getUnindexedFiles,
  getFilesWithStaleEmbeddings,
  setFileContent, setFileIndexed, getFileCounts, getUnindexedByMime,
  insertChunk, insertChunksBatch, clearChunks, semanticSearch, similarFiles,
  listStaleChunks, countStaleChunks, updateChunkEmbedding, db,
  upsertSuggestion, getSuggestionWithFile, getSuggestionByFileId, getNextPending, getSuggestions,
  getSuggestionCounts, updateSuggestion,
  getSyncState, setSyncState, getSyncStats,
  getIngestConfig, setIngestConfig,
  getIngestState, saveIngestState, clearIngestState,
  upsertArchiveDoc,
};
