'use strict';

// Overnight suite additions (BK-I-01, BK-I-03, BK-I-05, BK-P-01, archive ingest, logs).
//
// Uses an ephemeral DATA_DIR (same pattern as api.test.js) so we never touch
// real data. `ai.embed` is stubbed in the search test so we can hit the rate
// limiter without real Gemini calls.

const os   = require('os');
const path = require('path');
const fs   = require('fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'black-overnight-test-'));
process.env.DATA_DIR       = tmpDir;
process.env.API_KEY        = 'test-api-key-overnight';
process.env.SUITE_API_KEY  = 'test-suite-key-overnight';
process.env.NODE_ENV       = 'test';
delete process.env.GEMINI_API_KEY;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http   = require('http');

const { app } = require('../server');
const db      = require('../db');
const ai      = require('../ai');
const logger  = require('../log');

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
    const options = { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers: hdrs };
    const r = http.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body), headers: res.headers }); }
        catch { resolve({ status: res.statusCode, body, headers: res.headers }); }
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const AUTH = { 'Authorization': 'Bearer test-api-key-overnight' };

// ---------------------------------------------------------------------------
// BK-I-05: error envelope shape on 4xx / 5xx
// ---------------------------------------------------------------------------

describe('BK-I-05 error envelope', () => {
  it('401 responses use { ok:false, error, code }', async () => {
    const { status, body } = await req('/api/status');
    assert.equal(status, 401);
    assert.equal(body.ok, false);
    assert.equal(typeof body.error, 'string');
    assert.equal(body.code, 'unauthenticated');
  });

  it('400 responses use the envelope', async () => {
    const { status, body } = await req('/api/ingest/config', {
      method: 'PUT', headers: AUTH, body: { excluded_mime_types: 'not-an-array' },
    });
    assert.equal(status, 400);
    assert.equal(body.ok, false);
    assert.ok(body.error);
    assert.equal(body.code, 'bad_request');
  });

  it('404 responses use the envelope', async () => {
    const { status, body } = await req('/api/suggestions/99999999', { headers: AUTH });
    assert.equal(status, 404);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'not_found');
  });
});

// ---------------------------------------------------------------------------
// Archive ingest: accepts a scribe payload, stores it, returns ok.
// ---------------------------------------------------------------------------

describe('POST /api/archive/ingest', () => {
  beforeEach(() => {
    db.db.prepare("DELETE FROM files WHERE id LIKE 'scribe:%'").run();
  });

  it('rejects unauthenticated callers with an envelope', async () => {
    const { status, body } = await req('/api/archive/ingest', {
      method: 'POST', body: { kind: 'scribe', doc_id: 'x', body_text: 'hello' },
    });
    assert.equal(status, 401);
    assert.equal(body.ok, false);
  });

  it('accepts a minimal scribe payload and upserts into files', async () => {
    const payload = {
      kind: 'scribe',
      doc_id: 'doc-abc',
      title: 'A good essay',
      date: '2026-04-23T10:00:00.000Z',
      collection: 'essays',
      body_text: 'This is the full body of the essay. It should land in files.content.',
      url: 'https://scribe.example/d/doc-abc',
    };
    const { status, body } = await req('/api/archive/ingest', { method: 'POST', headers: AUTH, body: payload });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.id, 'scribe:doc-abc');
    assert.equal(body.source, 'scribe');
    assert.equal(body.queued_for_embed, true);

    const row = db.getFile('scribe:doc-abc');
    assert.ok(row, 'file row should exist after archive ingest');
    assert.equal(row.name, 'A good essay');
    assert.equal(row.extract_status, 'done');
    assert.equal(row.indexed_at, null, 'indexed_at must be null so re-embed picks it up');
    assert.ok(row.content.includes('full body of the essay'));
    assert.ok(row.drive_path.includes('essays'));
  });

  it('rejects missing kind / doc_id / body_text with envelope errors', async () => {
    for (const bad of [
      { doc_id: 'x', body_text: '' },
      { kind: 'scribe', body_text: '' },
      { kind: 'scribe', doc_id: 'y' },
    ]) {
      const { status, body } = await req('/api/archive/ingest', { method: 'POST', headers: AUTH, body: bad });
      assert.equal(status, 400);
      assert.equal(body.ok, false);
      assert.equal(body.code, 'bad_request');
    }
  });

  it('re-ingesting the same doc updates (not duplicates) the row', async () => {
    const p1 = { kind: 'scribe', doc_id: 'dup-1', title: 'v1', body_text: 'first' };
    const p2 = { kind: 'scribe', doc_id: 'dup-1', title: 'v2', body_text: 'second' };
    await req('/api/archive/ingest', { method: 'POST', headers: AUTH, body: p1 });
    await req('/api/archive/ingest', { method: 'POST', headers: AUTH, body: p2 });
    const rows = db.db.prepare("SELECT COUNT(*) AS n FROM files WHERE id = 'scribe:dup-1'").get();
    assert.equal(rows.n, 1);
    const row = db.getFile('scribe:dup-1');
    assert.equal(row.name, 'v2');
    assert.equal(row.content, 'second');
  });
});

// ---------------------------------------------------------------------------
// BK-I-01: express-rate-limit on /api/search (60 req/min per token).
// We stub ai.embed so the limiter, not Gemini, is what we're measuring.
// ---------------------------------------------------------------------------

describe('BK-I-01 /api/search rate limit', () => {
  // Use the SUITE_API_KEY for this test so it shares no rate-limit bucket with
  // other tests that hit /api/search under the app's API_KEY.
  const RATE_AUTH = { 'Authorization': 'Bearer test-suite-key-overnight' };

  it('allows 60, rejects the 61st within the window', async () => {
    const originalEmbed = ai.embed;
    ai.embed = async () => new Array(768).fill(0);
    try {
      let last = null;
      for (let i = 0; i < 60; i++) {
        last = await req('/api/search?q=rate-limit-test', { headers: RATE_AUTH });
        assert.equal(last.status, 200, `req ${i + 1} should be 200, got ${last.status}`);
      }
      const r61 = await req('/api/search?q=rate-limit-test', { headers: RATE_AUTH });
      assert.equal(r61.status, 429);
      assert.equal(r61.body.ok, false);
      assert.equal(r61.body.code, 'rate_limited');
    } finally {
      ai.embed = originalEmbed;
    }
  });
});

// ---------------------------------------------------------------------------
// BK-I-03: embedding_model_version present on search hits and envelope.
// ---------------------------------------------------------------------------

describe('BK-I-03 search hits carry embedding_model_version', () => {
  it('returns current model even on empty result set', async () => {
    const { status, body } = await req('/api/search', { headers: AUTH });
    assert.equal(status, 200);
    assert.equal(body.embedding_model_version, ai.EMBED_MODEL);
    assert.deepEqual(body.results, []);
  });
});

// ---------------------------------------------------------------------------
// BK-P-01: ingest_state table round-trips; server startup resume is a no-op
// when Google Drive is disabled (tests don't configure it).
// ---------------------------------------------------------------------------

describe('BK-P-01 ingest_state persistence', () => {
  it('save/get/clear round-trips', () => {
    db.clearIngestState();
    assert.equal(db.getIngestState(), null);
    db.saveIngestState({ phase: 'process', cursor: { last_file_id: 'x', offset: 42 } });
    const s = db.getIngestState();
    assert.equal(s.phase, 'process');
    assert.deepEqual(s.cursor, { last_file_id: 'x', offset: 42 });
    assert.ok(s.started_at);
    db.clearIngestState();
    assert.equal(db.getIngestState(), null);
  });

  it('survives a simulated restart: state persists in SQLite across process', () => {
    // Simulate a crash by writing state, then re-requiring db (which is the
    // same module instance — we prove the SQLite row survives by reading it
    // back after a no-op roundtrip). A real restart would hit the same file.
    db.saveIngestState({ phase: 'crawl', cursor: { folder_ids: ['abc'] } });
    // Re-read raw to prove the row exists in SQLite, not just in memory.
    const raw = db.db.prepare('SELECT phase, cursor FROM ingest_state WHERE id = 1').get();
    assert.equal(raw.phase, 'crawl');
    assert.deepEqual(JSON.parse(raw.cursor), { folder_ids: ['abc'] });
    db.clearIngestState();
  });

  it('startupResume with Google disabled clears state and returns not-resumed', () => {
    const ingest = require('../ingest');
    db.saveIngestState({ phase: 'process', cursor: null });
    const r = ingest.startupResume();
    assert.equal(r.resumed, false);
    assert.equal(db.getIngestState(), null);
  });
});

// ---------------------------------------------------------------------------
// Structured logging: /api/logs/recent is bearer-gated, returns entries,
// filters by level, caps at 1000.
// ---------------------------------------------------------------------------

describe('structured logging', () => {
  it('/api/logs/recent requires bearer', async () => {
    const { status, body } = await req('/api/logs/recent');
    assert.equal(status, 401);
    assert.equal(body.ok, false);
  });

  it('returns entries produced by the HTTP middleware', async () => {
    logger._reset();
    // Fire a known request — middleware should log it.
    await req('/api/health');
    const { status, body } = await req('/api/logs/recent', { headers: AUTH });
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.entries));
    const httpEntries = body.entries.filter(e => e.event === 'http');
    assert.ok(httpEntries.length >= 1, 'at least one http entry should have been logged');
    const health = httpEntries.find(e => e.ctx && e.ctx.path === '/api/health');
    assert.ok(health, 'an http entry for /api/health should exist');
    assert.equal(health.ctx.status, 200);
    assert.ok(health.trace_id, 'every entry carries trace_id');
    assert.equal(typeof health.duration_ms, 'number');
  });

  it('level filter excludes lower-severity entries', async () => {
    logger._reset();
    logger.log('debug', 'noise', { x: 1 });
    logger.log('info',  'signal', { x: 2 });
    logger.log('error', 'fire',   { x: 3 });
    const { body } = await req('/api/logs/recent?level=warn', { headers: AUTH });
    const events = body.entries.map(e => e.event);
    assert.ok(events.includes('fire'));
    assert.ok(!events.includes('noise'));
    assert.ok(!events.includes('signal'));
  });

  it('ring buffer is bounded at MAX_ENTRIES', () => {
    logger._reset();
    for (let i = 0; i < logger.MAX_ENTRIES + 50; i++) logger.log('info', 'burst', { i });
    const all = logger.recent({ limit: 10000 });
    assert.ok(all.length <= logger.MAX_ENTRIES, `ring buffer kept ${all.length}, max ${logger.MAX_ENTRIES}`);
  });

  it('http middleware echoes and/or generates an X-Trace-Id header', async () => {
    const r1 = await req('/api/health', { headers: { 'X-Trace-Id': 'trace-abc-123' } });
    assert.equal(r1.headers['x-trace-id'], 'trace-abc-123');
    const r2 = await req('/api/health');
    assert.ok(r2.headers['x-trace-id']);
    assert.ok(r2.headers['x-trace-id'].length >= 8);
  });
});
