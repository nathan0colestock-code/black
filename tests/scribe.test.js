'use strict';

// Unit tests for the outbound scribe.js client. We stub global fetch so the
// tests assert the exact URL + headers + body the client sends — no real
// network. Mirrors the pattern used by gloss.js / comms.js callers.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const scribe = require('../scribe');

let originalFetch;
let calls;

function mockFetchOnce(resp) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok:     resp.ok ?? true,
      status: resp.status ?? 200,
      text:   async () => resp.text ?? '',
      json:   async () => resp.json ?? {},
    };
  };
}

describe('scribe.createDocument', () => {
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    process.env.SCRIBE_URL = 'https://scribe-test.example.com';
    process.env.SCRIBE_API_KEY = 'scribe-test-key-abc';
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.SCRIBE_URL;
    delete process.env.SCRIBE_API_KEY;
    delete process.env.SCRIBE_PUBLIC_URL;
  });

  it('POSTs to /api/documents with Bearer auth and the full body', async () => {
    mockFetchOnce({
      ok: true,
      json: { document: { id: 'scribe-doc-42' }, seed_body: 'hello' },
    });
    const source = { kind: 'black', file_id: 'f1', drive_path: '/x/y.md' };
    const out = await scribe.createDocument({
      title: 'My file',
      description: 'about a thing',
      main_point: 'the point',
      seed_body: 'hello',
      source,
    });
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, 'https://scribe-test.example.com/api/documents');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers['Authorization'], 'Bearer scribe-test-key-abc');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
    const body = JSON.parse(call.init.body);
    assert.equal(body.title, 'My file');
    assert.equal(body.description, 'about a thing');
    assert.equal(body.main_point, 'the point');
    assert.equal(body.seed_body, 'hello');
    assert.deepEqual(body.source, source);
    assert.equal(out.document.id, 'scribe-doc-42');
  });

  it('strips a trailing slash on SCRIBE_URL', async () => {
    process.env.SCRIBE_URL = 'https://scribe-test.example.com/';
    mockFetchOnce({ ok: true, json: { document: { id: 'x' } } });
    await scribe.createDocument({ title: 't' });
    assert.equal(calls[0].url, 'https://scribe-test.example.com/api/documents');
  });

  it('omits fields the caller did not provide', async () => {
    mockFetchOnce({ ok: true, json: { document: { id: 'x' } } });
    await scribe.createDocument({ title: 'only title' });
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.title, 'only title');
    assert.equal(body.description, undefined);
    assert.equal(body.main_point, undefined);
    assert.equal(body.seed_body, undefined);
    assert.equal(body.source, undefined);
  });

  it('throws a readable error on non-2xx responses', async () => {
    mockFetchOnce({ ok: false, status: 502, text: 'scribe is down' });
    await assert.rejects(
      () => scribe.createDocument({ title: 't' }),
      /Scribe createDocument failed 502:.*scribe is down/,
    );
  });

  it('drops a non-object source', async () => {
    mockFetchOnce({ ok: true, json: { document: { id: 'x' } } });
    await scribe.createDocument({ title: 't', source: 'not-an-object' });
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.source, undefined);
  });
});

describe('scribe.documentUrl', () => {
  it('uses SCRIBE_URL by default', () => {
    process.env.SCRIBE_URL = 'https://scribe-test.example.com';
    delete process.env.SCRIBE_PUBLIC_URL;
    assert.equal(scribe.documentUrl('abc'), 'https://scribe-test.example.com/d/abc');
  });
  it('prefers SCRIBE_PUBLIC_URL when set (prod hand-off from dev server)', () => {
    process.env.SCRIBE_URL = 'http://localhost:3748';
    process.env.SCRIBE_PUBLIC_URL = 'https://your-scribe-app.fly.dev';
    assert.equal(scribe.documentUrl('abc'), 'https://your-scribe-app.fly.dev/d/abc');
    delete process.env.SCRIBE_PUBLIC_URL;
  });
  it('URL-encodes document ids', () => {
    process.env.SCRIBE_URL = 'https://scribe-test.example.com';
    assert.equal(scribe.documentUrl('a/b c'), 'https://scribe-test.example.com/d/a%2Fb%20c');
  });
});
