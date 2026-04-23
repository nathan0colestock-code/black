'use strict';

// Unit tests for the recommendation picker + endpoints.
// Uses an ephemeral DATA_DIR (same pattern as api.test.js) so we never
// touch real data.

const os   = require('os');
const path = require('path');
const fs   = require('fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'black-rec-test-'));
process.env.DATA_DIR  = tmpDir;
process.env.API_KEY   = 'test-api-key-rec-xyz';
process.env.NODE_ENV  = 'test';
delete process.env.GEMINI_API_KEY;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http   = require('http');

const { app } = require('../server');
const db = require('../db');
const recommendations = require('../recommendations');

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
      hostname: url.hostname, port: url.port,
      path: url.pathname + url.search, method, headers: hdrs,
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

const AUTH = { 'Authorization': 'Bearer test-api-key-rec-xyz' };

// ---------------------------------------------------------------------------
// Helpers to seed the DB with files + suggestions.

function wipe() {
  db.db.prepare('DELETE FROM recommendation_log').run();
  db.db.prepare('DELETE FROM suggestions').run();
  db.db.prepare('DELETE FROM files').run();
}

function seedFile({ id, name, destination, modifiedAt = null, indexed = true, summary = null }) {
  db.upsertFile({
    id, name, mime_type: 'text/plain',
    modified_at: modifiedAt,
    size: 100, drive_path: `/test/${name}`,
    web_view_link: `https://example.com/${id}`,
  });
  if (indexed) db.db.prepare('UPDATE files SET indexed_at = unixepoch() WHERE id = ?').run(id);
  db.upsertSuggestion(id, {
    destination,
    confidence: 0.9,
    summary: summary ?? `summary for ${name}`,
    metadata: {},
  });
}

// ---------------------------------------------------------------------------

describe('recommendations: eligibility filter', () => {
  beforeEach(() => wipe());

  it('picks gloss_reference but not gloss_artifact_done/wip', () => {
    seedFile({ id: 'f-ref',  name: 'ref.txt',  destination: 'gloss_reference' });
    seedFile({ id: 'f-done', name: 'done.txt', destination: 'gloss_artifact_done' });
    seedFile({ id: 'f-wip',  name: 'wip.txt',  destination: 'gloss_artifact_wip' });
    seedFile({ id: 'f-skip', name: 'skip.txt', destination: 'skip' });

    const candidates = recommendations._listEligibleCandidates();
    const ids = candidates.map(c => c.file_id).sort();
    assert.deepEqual(ids, ['f-ref']);
  });

  it('excludes files that are not indexed', () => {
    seedFile({ id: 'f-ref-idx',   name: 'a.txt', destination: 'gloss_reference', indexed: true  });
    seedFile({ id: 'f-ref-noidx', name: 'b.txt', destination: 'gloss_reference', indexed: false });
    const candidates = recommendations._listEligibleCandidates();
    const ids = candidates.map(c => c.file_id).sort();
    assert.deepEqual(ids, ['f-ref-idx']);
  });
});

describe('recommendations: cooldown', () => {
  beforeEach(() => wipe());

  it('30 days ago excluded with cooldownDays=90; 100 days ago eligible', () => {
    seedFile({ id: 'recent-rec', name: 'recent.txt', destination: 'gloss_reference' });
    seedFile({ id: 'old-rec',    name: 'old.txt',    destination: 'gloss_reference' });

    // Insert rec_log rows with backdated surfaced_at.
    db.db.prepare(
      `INSERT INTO recommendation_log(file_id, surfaced_at, reason) VALUES (?, datetime('now', '-30 days'), 'test')`
    ).run('recent-rec');
    db.db.prepare(
      `INSERT INTO recommendation_log(file_id, surfaced_at, reason) VALUES (?, datetime('now', '-100 days'), 'test')`
    ).run('old-rec');

    const excludeSet = recommendations._getCooldownSet(90);
    assert.ok(excludeSet.has('recent-rec'), 'file surfaced 30d ago should be in cooldown');
    assert.ok(!excludeSet.has('old-rec'),   'file surfaced 100d ago should not be in cooldown');
  });
});

describe('pickRecommendations', () => {
  beforeEach(() => wipe());

  it('logs every pick into recommendation_log before returning', () => {
    for (let i = 0; i < 3; i++) {
      seedFile({
        id: `pick-${i}`, name: `pick-${i}.txt`,
        destination: 'gloss_reference',
        modifiedAt: 1600000000 + i * 86400,
      });
    }
    const before = db.db.prepare('SELECT COUNT(*) AS n FROM recommendation_log').get().n;
    const { items } = recommendations.pickRecommendations({ limit: 3, cooldownDays: 90 });
    assert.equal(items.length, 3);
    const after = db.db.prepare('SELECT COUNT(*) AS n FROM recommendation_log').get().n;
    assert.equal(after - before, 3, 'one log row per picked item');
    // Each item has expected shape
    for (const it of items) {
      assert.ok(it.file_id);
      assert.ok(it.title);
      assert.ok(it.reason);
      assert.ok(it.surfaced_at);
    }
  });

  it('respects cooldown — does not re-surface within the window', () => {
    seedFile({ id: 'cool-1', name: 'cool-1.txt', destination: 'gloss_reference', modifiedAt: 1600000000 });
    const first  = recommendations.pickRecommendations({ limit: 5, cooldownDays: 90 });
    assert.equal(first.items.length, 1);
    const second = recommendations.pickRecommendations({ limit: 5, cooldownDays: 90 });
    assert.equal(second.items.length, 0, 'cooldown should suppress the second call');
  });
});

describe('POST /api/recommendations/:file_id/action', () => {
  beforeEach(() => wipe());

  it('updates the last recommendation_log row with the action', async () => {
    seedFile({ id: 'act-1', name: 'act.txt', destination: 'gloss_reference', modifiedAt: 1600000000 });
    // surface it
    const pick = recommendations.pickRecommendations({ limit: 1, cooldownDays: 90 });
    assert.equal(pick.items.length, 1);

    const { status, body } = await req('/api/recommendations/act-1/action', {
      method: 'POST', headers: AUTH, body: { action: 'opened' },
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);

    const row = db.db.prepare(
      'SELECT action FROM recommendation_log WHERE file_id = ? ORDER BY id DESC LIMIT 1'
    ).get('act-1');
    assert.equal(row.action, 'opened');
  });

  it('rejects invalid actions', async () => {
    const { status } = await req('/api/recommendations/whatever/action', {
      method: 'POST', headers: AUTH, body: { action: 'exploded' },
    });
    assert.equal(status, 400);
  });

  it('returns 404 when no log row exists for the file', async () => {
    const { status } = await req('/api/recommendations/nonexistent-file/action', {
      method: 'POST', headers: AUTH, body: { action: 'opened' },
    });
    assert.equal(status, 404);
  });
});

describe('GET /api/recommendations', () => {
  beforeEach(() => wipe());

  it('returns items + picked_at and requires auth', async () => {
    seedFile({ id: 'end-1', name: 'end.txt', destination: 'gloss_reference', modifiedAt: 1600000000 });

    const unauth = await req('/api/recommendations?limit=1');
    assert.equal(unauth.status, 401);

    const { status, body } = await req('/api/recommendations?limit=1', { headers: AUTH });
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.items));
    assert.equal(body.items.length, 1);
    assert.ok(body.picked_at);
    assert.equal(body.items[0].file_id, 'end-1');
  });
});

describe('GET /api/status includes recommendation metrics', () => {
  beforeEach(() => wipe());

  it('exposes recommendations_surfaced_7d and recommendations_open', async () => {
    seedFile({ id: 'metric-1', name: 'metric.txt', destination: 'gloss_reference', modifiedAt: 1600000000 });
    recommendations.pickRecommendations({ limit: 1, cooldownDays: 90 });

    const { status, body } = await req('/api/status', { headers: AUTH });
    assert.equal(status, 200);
    assert.equal(typeof body.metrics.recommendations_surfaced_7d, 'number');
    assert.equal(typeof body.metrics.recommendations_open, 'number');
    assert.ok(body.metrics.recommendations_surfaced_7d >= 1);
    assert.ok(body.metrics.recommendations_open >= 1);
  });
});
