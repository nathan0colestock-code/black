'use strict';

// Regression guard for the text-embedding-004 → gemini-embedding-001 upgrade.
// Verifies:
//  1. ai.EMBED_MODEL is the new Gemini Developer API embedding model.
//  2. ai.EMBED_DIM is 768 (matches the existing vec_chunks float[768] schema).
//  3. chunks.embedding_model column exists + defaults to 'text-embedding-004'
//     so pre-existing rows look stale vs. the new model.

const os = require('os');
const path = require('path');
const fs = require('fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'black-embed-test-'));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
delete process.env.GEMINI_API_KEY;

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const ai = require('../ai');
const db = require('../db');
// Access the raw better-sqlite3 handle via the module's internal — we need
// to write directly to `chunks` without going through vec_chunks (which
// requires the sqlite-vec native extension). Exported from db.js below.
const Database = require('better-sqlite3');
const rawDb = new Database(path.join(tmpDir, 'black.db'));

after(() => {
  try { rawDb.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('EMBED_MODEL upgrade', () => {
  it('exports the new model name (not the retired text-embedding-004)', () => {
    assert.notEqual(ai.EMBED_MODEL, 'text-embedding-004', 'retired model must be replaced');
    assert.equal(ai.EMBED_MODEL, 'gemini-embedding-001');
  });

  it('pins the output dimensionality to 768 so vec_chunks(float[768]) keeps working', () => {
    assert.equal(ai.EMBED_DIM, 768);
  });
});

describe('chunks.embedding_model column', () => {
  it('exists on the chunks table with text-embedding-004 as the default', () => {
    // db.js ran schema creation + the idempotent ALTER at require-time.
    const cols = rawDb.pragma("table_info(chunks)");
    const col = cols.find(c => c.name === 'embedding_model');
    assert.ok(col, 'embedding_model column must exist on chunks');
    // SQLite reports defaults as quoted strings in pragma output.
    assert.ok(
      String(col.dflt_value).includes('text-embedding-004'),
      `default should be text-embedding-004 so old rows are flagged stale, got: ${col.dflt_value}`
    );
  });

  it('getFilesWithStaleEmbeddings flags rows whose model != current', () => {
    // Insert a file + chunk row manually (no vec_chunks, so no native ext).
    rawDb.prepare(`INSERT INTO files (id, name, extract_status) VALUES ('f1', 't.txt', 'done')`).run();
    rawDb.prepare(`INSERT INTO chunks (file_id, chunk_index, content, embedding_model)
                   VALUES ('f1', 0, 'hi', 'text-embedding-004')`).run();

    const stale = db.getFilesWithStaleEmbeddings('gemini-embedding-001');
    assert.ok(stale.find(r => r.id === 'f1'), 'old-model row should be flagged as stale');

    const notStale = db.getFilesWithStaleEmbeddings('text-embedding-004');
    assert.ok(!notStale.find(r => r.id === 'f1'), 'same-model row should NOT be flagged stale');
  });
});
