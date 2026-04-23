'use strict';

// Point the app at an ephemeral DB before loading it, so tests never
// touch the real /data volume.
const os   = require('os');
const path = require('path');
const fs   = require('fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'black-api-test-'));
process.env.DATA_DIR  = tmpDir;
process.env.API_KEY   = 'test-api-key-black-xyz';
process.env.NODE_ENV  = 'test';
// Make sure we never accidentally hit the real Google/AI APIs.
delete process.env.GEMINI_API_KEY;

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http   = require('http');

const { app } = require('../server');

let server;
let baseUrl;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function req(urlPath, { headers = {}, method = 'GET', body: reqBody } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = reqBody != null ? JSON.stringify(reqBody) : null;
    const hdrs = { ...headers };
    if (payload) {
      hdrs['Content-Type']   = 'application/json';
      hdrs['Content-Length'] = Buffer.byteLength(payload);
    }
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: hdrs,
    };
    const r = http.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
        catch { resolve({ status: res.statusCode, body }); }
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const AUTH = { 'Authorization': 'Bearer test-api-key-black-xyz' };

// ---------------------------------------------------------------------------

describe('GET /api/health', () => {
  it('returns 200 and {ok:true, now:<number>} without auth', async () => {
    const { status, body } = await req('/api/health');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(typeof body.now, 'number');
  });
});

describe('auth on /api/status', () => {
  it('returns 401 with no credentials', async () => {
    const { status } = await req('/api/status');
    assert.equal(status, 401);
  });

  it('returns 401 with a wrong bearer token', async () => {
    const { status } = await req('/api/status', {
      headers: { 'Authorization': 'Bearer not-the-key' },
    });
    assert.equal(status, 401);
  });

  it('accepts the correct bearer token', async () => {
    const { status } = await req('/api/status', { headers: AUTH });
    assert.equal(status, 200);
  });

  it('accepts X-API-Key as a fallback', async () => {
    const { status } = await req('/api/status', {
      headers: { 'X-API-Key': 'test-api-key-black-xyz' },
    });
    assert.equal(status, 200);
  });
});

describe('GET /api/status shape', () => {
  it('returns the suite-status envelope', async () => {
    const { status, body } = await req('/api/status', { headers: AUTH });
    assert.equal(status, 200);
    assert.equal(body.app, 'black');
    assert.equal(body.ok, true);
    assert.equal(typeof body.version, 'string');
    assert.equal(typeof body.uptime_seconds, 'number');
    assert.ok(body.uptime_seconds >= 0);
    assert.ok(body.metrics && typeof body.metrics === 'object');
    for (const k of ['total_files', 'total_indexed']) {
      assert.equal(typeof body.metrics[k], 'number', `metrics.${k} should be a number`);
    }
    assert.equal(typeof body.metrics.ingest_running, 'boolean');
    // last_ingest_at is either null or a number; never undefined.
    assert.ok(body.metrics.last_ingest_at === null || typeof body.metrics.last_ingest_at === 'number' || typeof body.metrics.last_ingest_at === 'string');
  });
});

describe('SUITE_API_KEY fallback', () => {
  it('accepts SUITE_API_KEY when set', async () => {
    process.env.SUITE_API_KEY = 'suite-test-key-zzz';
    try {
      const { status } = await req('/api/status', {
        headers: { 'Authorization': 'Bearer suite-test-key-zzz' },
      });
      assert.equal(status, 200);
    } finally {
      delete process.env.SUITE_API_KEY;
    }
  });
});

// ---------------------------------------------------------------------------
// POST /api/files/reembed-stale
// Seeds a stale chunk via the public insertChunk API (so we don't have to
// fuss with sqlite-vec's serialize_float32 export), stubs ai.embed, and
// asserts the route updates the chunk's embedding_model.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GET /api/ingest/config  and  PUT /api/ingest/config
// ---------------------------------------------------------------------------

describe('GET /api/ingest/config', () => {
  it('returns default empty config when nothing is set', async () => {
    const { status, body } = await req('/api/ingest/config', { headers: AUTH });
    assert.equal(status, 200);
    assert.deepEqual(body.excluded_mime_types, []);
    assert.deepEqual(body.excluded_extensions, []);
  });
});

describe('PUT /api/ingest/config', () => {
  it('rejects missing arrays with 400', async () => {
    const { status, body } = await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH, body: { excluded_mime_types: 'not-an-array' },
    });
    assert.equal(status, 400);
    assert.ok(body.error);
  });

  it('rejects empty-string entries with 400', async () => {
    const { status, body } = await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: [''], excluded_extensions: [] },
    });
    assert.equal(status, 400);
    assert.ok(body.error);
  });

  it('saves and returns the config', async () => {
    const { status, body } = await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: ['text/csv'], excluded_extensions: ['csv'] },
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.config.excluded_mime_types, ['text/csv']);
    assert.deepEqual(body.config.excluded_extensions, ['csv']);
  });

  it('persists so GET reflects the new config', async () => {
    await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: ['application/pdf'], excluded_extensions: ['pdf'] },
    });
    const { status, body } = await req('/api/ingest/config', { headers: AUTH });
    assert.equal(status, 200);
    assert.deepEqual(body.excluded_mime_types, ['application/pdf']);
    assert.deepEqual(body.excluded_extensions, ['pdf']);
  });

  it('strips leading dots from extensions', async () => {
    const { body } = await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: [], excluded_extensions: ['.txt'] },
    });
    assert.deepEqual(body.config.excluded_extensions, ['txt']);
  });

  it('requires auth', async () => {
    const { status } = await req('/api/ingest/config', { method: 'PUT', body: {} });
    assert.equal(status, 401);
  });
});

describe('isProcessable respects user exclusion config', () => {
  it('blocks a file whose MIME type is in the exclusion list', async () => {
    await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: ['text/plain'], excluded_extensions: [] },
    });
    const { isProcessable } = require('../ingest');
    const db = require('../db');
    const cfg = db.getIngestConfig();
    assert.equal(isProcessable('text/plain', 'note.txt', cfg), false);
    assert.equal(isProcessable('application/pdf', 'doc.pdf', cfg), true);
    // reset
    await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: [], excluded_extensions: [] },
    });
  });

  it('blocks a file whose extension is in the exclusion list', async () => {
    await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: [], excluded_extensions: ['md'] },
    });
    const { isProcessable } = require('../ingest');
    const db = require('../db');
    const cfg = db.getIngestConfig();
    assert.equal(isProcessable('text/markdown', 'readme.md', cfg), false);
    assert.equal(isProcessable('text/markdown', 'readme.txt', cfg), true);
    // reset
    await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH,
      body: { excluded_mime_types: [], excluded_extensions: [] },
    });
  });
});

describe('POST /api/files/reembed-stale', () => {
  it('dry_run reports stale count without re-embedding, then live run updates them', async () => {
    const db = require('../db');
    const ai = require('../ai');
    // Seed a file + a stale chunk row via raw SQL. We skip the vec_chunks
    // insert because sqlite-vec's serialize_float32 binding isn't part of
    // the installed build in this environment — the production ingest path
    // imports it from the compiled native module at runtime.
    db.upsertFile({
      id: 'reembed-file-1', name: 'stale.txt', mime_type: 'text/plain',
      modified_at: null, size: null, drive_path: null, web_view_link: null,
    });
    db.db.prepare(
      'INSERT INTO chunks(file_id, chunk_index, content, embedding_model) VALUES (?, 0, ?, ?)'
    ).run('reembed-file-1', 'hello world', 'text-embedding-ancient');

    // Dry run
    const dry = await req('/api/files/reembed-stale', {
      method: 'POST', headers: AUTH, body: { dry_run: true },
    });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.dry_run, true);
    assert.ok(dry.body.stale >= 1, `expected >= 1 stale, got ${dry.body.stale}`);
    assert.equal(dry.body.reembedded, 0);

    // Live run. Stub ai.embed AND db.updateChunkEmbedding so we don't hit
    // the missing vec serializer — we just verify the route's bookkeeping
    // (loop through stale rows, call the helper, flip embedding_model).
    const originalEmbed = ai.embed;
    const originalUpdate = db.updateChunkEmbedding;
    ai.embed = async () => new Array(768).fill(0.42);
    db.updateChunkEmbedding = (chunkId, _vec, model) => {
      db.db.prepare('UPDATE chunks SET embedding_model = ? WHERE id = ?').run(model, chunkId);
    };
    try {
      const { status, body } = await req('/api/files/reembed-stale', {
        method: 'POST', headers: AUTH, body: { limit: 100 },
      });
      assert.equal(status, 200);
      assert.ok(body.reembedded >= 1, `expected >= 1 reembed, got ${body.reembedded}`);
      const remaining = db.countStaleChunks(ai.EMBED_MODEL);
      assert.equal(remaining, 0, 'no chunks should remain stale after full re-embed');
    } finally {
      ai.embed = originalEmbed;
      db.updateChunkEmbedding = originalUpdate;
    }
  });
});
