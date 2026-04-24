require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const db = require('./db');
const google = require('./google');
const ai = require('./ai');
const ingest = require('./ingest');
const gloss = require('./gloss');
const comms = require('./comms');
const recommendations = require('./recommendations');
const scribe = require('./scribe');
const logger = require('./log');

// BK-I-05: standard error envelope `{ ok: false, error, code }`. Every API
// handler that replies with a 4xx/5xx should go through this helper so the
// caller (Maestro, UI, etc.) gets a consistent shape.
function errorEnvelope(res, status, error, code) {
  return res.status(status).json({ ok: false, error, code: code || null });
}

let packageVersion = '0.0.0';
try {
  packageVersion = require('./package.json').version || '0.0.0';
} catch {}

const app = express();
const PORT = parseInt(process.env.PORT || '3749', 10);
const IS_PROD = process.env.NODE_ENV === 'production';
// Bind localhost-only outside prod. Black holds Google Drive OAuth
// credentials; a 0.0.0.0 bind on a laptop with auth disabled was a LAN-
// reachable open door. Fly needs 0.0.0.0 for its proxy.
const BIND_HOST = IS_PROD ? '0.0.0.0' : (process.env.BIND_HOST || '127.0.0.1');

app.use(helmet({ contentSecurityPolicy: false }));
if (IS_PROD) app.set('trust proxy', 1);
// Structured logging contract — assigns trace_id, logs every request.
// Mounted before body-parsers so we capture every request regardless of
// how it terminates.
app.use(logger.httpMiddleware);
app.use(express.json());
// Without this, browser form-POSTs to /api/login arrive with an empty req.body
// and every login silently fails. The /login HTML form submits as
// application/x-www-form-urlencoded, not JSON.
app.use(express.urlencoded({ extended: false }));

// ── Auth ─────────────────────────────────────────────────────────────────────

let AUTH_PASSWORD = process.env.AUTH_PASSWORD;
let SESSION_SECRET = process.env.SESSION_SECRET;
// Auth is enforced whenever any credential (cookie password or API key) is
// configured — so tests that only set API_KEY still get 401 without a token.
const AUTH_ENABLED = IS_PROD || !!AUTH_PASSWORD || !!process.env.API_KEY || !!process.env.SUITE_API_KEY;

if (IS_PROD) {
  if (!AUTH_PASSWORD || !SESSION_SECRET) {
    console.error('[auth] AUTH_PASSWORD and SESSION_SECRET must be set in production.');
    process.exit(1);
  }
} else {
  if (!SESSION_SECRET) { SESSION_SECRET = 'dev'; console.warn('\x1b[33m[auth] SESSION_SECRET unset — using dev fallback\x1b[0m'); }
  if (!AUTH_ENABLED) {
    console.warn('\x1b[33m[auth] AUTH_PASSWORD unset — auth disabled (bound to ' + BIND_HOST + ' only)\x1b[0m');
  }
}

const AUTH_BYPASS = new Set([
  '/login', '/api/login', '/api/logout', '/api/health', '/api/google/oauth-callback',
  // PWA + offline assets need to load without a session so the app is
  // installable from the login screen and the offline page can render.
  '/manifest.json', '/sw.js', '/offline.html',
  '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon.ico', '/favicon.svg',
]);

const COOKIE_NAME = 'bh_session';

function sign(val) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(val).digest('hex');
}
function makeToken() {
  const val = crypto.randomBytes(24).toString('hex');
  return `${val}.${sign(val)}`;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const dot = token.lastIndexOf('.');
  if (dot < 0) return false;
  const val = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(val);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function parseCookie(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE_NAME) return decodeURIComponent(v.join('='));
  }
  return null;
}

function requireApiKey(req) {
  // Accept either the app's own API_KEY or the shared SUITE_API_KEY so the
  // suite-wide orchestrator can poll with a single credential.
  const appKey   = process.env.API_KEY || null;
  const suiteKey = process.env.SUITE_API_KEY || null;
  if (!appKey && !suiteKey) return false;
  const auth = req.headers['authorization'];
  const provided = (auth?.startsWith('Bearer ') ? auth.slice(7) : null) ?? req.headers['x-api-key'];
  if (!provided) return false;
  const a = Buffer.from(String(provided));
  for (const k of [appKey, suiteKey]) {
    if (!k) continue;
    const b = Buffer.from(k);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

// Express middleware wrapper: requires bearer/x-api-key auth.
function requireApiKeyMw(req, res, next) {
  if (requireApiKey(req)) return next();
  return errorEnvelope(res, 401, 'auth required', 'unauthenticated');
}

function requireAuth(req, res, next) {
  if (!AUTH_ENABLED) return next();
  if (AUTH_BYPASS.has(req.path)) return next();
  if (req.path.startsWith('/api/') && requireApiKey(req)) return next();
  if (verifyToken(parseCookie(req))) return next();
  if (req.path.startsWith('/api/')) return errorEnvelope(res, 401, 'auth required', 'unauthenticated');
  return res.redirect('/login');
}

app.use(requireAuth);

// ── Static + login page ───────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, 'public')));

// ── Login rate limit ──────────────────────────────────────────────────────────
// In-memory sliding window; 5 attempts / 15 minutes per IP. No persistence —
// a machine restart wipes the counter, which is acceptable for a single-user
// app. Matches the pattern in comms/server.js.
const LOGIN_RATE = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 5;
function loginRateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const rec = LOGIN_RATE.get(key);
  if (rec && now - rec.firstAttemptAt > LOGIN_WINDOW_MS) LOGIN_RATE.delete(key);
  const cur = LOGIN_RATE.get(key);
  if (cur && cur.count >= LOGIN_MAX) {
    const retry = Math.ceil((cur.firstAttemptAt + LOGIN_WINDOW_MS - now) / 1000);
    res.set('Retry-After', String(Math.max(retry, 1)));
    return errorEnvelope(res, 429, 'too many attempts', 'rate_limited');
  }
  if (LOGIN_RATE.size > 1000) {
    for (const [k, v] of LOGIN_RATE) {
      if (now - v.firstAttemptAt > LOGIN_WINDOW_MS) LOGIN_RATE.delete(k);
    }
  }
  next();
}
function recordLoginAttempt(req) {
  const key = req.ip || 'unknown';
  const cur = LOGIN_RATE.get(key);
  if (cur) cur.count++;
  else LOGIN_RATE.set(key, { count: 1, firstAttemptAt: Date.now() });
}

app.get('/login', (req, res) => {
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Black Hole — Login</title>
<style>*{box-sizing:border-box;margin:0;padding:0}
body{background:#0a0a0a;color:#e0e0e0;font-family:system-ui,sans-serif;
  display:flex;align-items:center;justify-content:center;min-height:100vh}
form{display:flex;flex-direction:column;gap:12px;width:280px}
h1{font-size:1.4rem;letter-spacing:.05em;color:#9b7fe8;text-align:center;margin-bottom:8px}
input{background:#1a1a1a;border:1px solid #333;color:#e0e0e0;padding:10px 14px;
  border-radius:6px;font-size:1rem;outline:none}
input:focus{border-color:#9b7fe8}
button{background:#9b7fe8;color:#0a0a0a;border:none;padding:10px;border-radius:6px;
  font-size:1rem;font-weight:600;cursor:pointer}
.err{color:#ff6b6b;font-size:.875rem;text-align:center}
</style></head><body>
<form method="POST" action="/api/login">
  <h1>⚫ black hole</h1>
  <input type="password" name="password" placeholder="password" autocomplete="current-password" autofocus>
  <button type="submit">Enter</button>
  ${req.query.err ? '<p class="err">Incorrect password</p>' : ''}
</form>
</body></html>`);
});

app.post('/api/login', loginRateLimit, (req, res) => {
  const pw = typeof req.body?.password === 'string' ? req.body.password : '';
  const a = Buffer.from(pw);
  const b = Buffer.from(AUTH_PASSWORD || '');
  const ok = AUTH_ENABLED && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    recordLoginAttempt(req);
    return res.redirect('/login?err=1');
  }
  const token = makeToken();
  const secure = IS_PROD ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly${secure}; SameSite=Lax; Path=/`);
  return res.redirect('/');
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

// ── Health + status ───────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => res.json({ ok: true, now: Date.now() }));

function safeNum(fn) {
  try { const v = fn(); return typeof v === 'number' ? v : 0; } catch { return 0; }
}
function safeVal(fn, fallback = null) {
  try { const v = fn(); return v == null ? fallback : v; } catch { return fallback; }
}

app.get('/api/status', (req, res) => {
  const stats = safeVal(() => db.getSyncStats(), {}) || {};
  const total_files    = safeNum(() => stats.files_total || 0);
  const total_indexed  = safeNum(() => stats.files_classified || 0);
  const ingest_running = !!(safeVal(() => ingest.isRunning(), false));
  const last_ingest_at = safeVal(() => {
    const v = db.getSyncState('last_ingest_at');
    return v ? Number(v) || v : null;
  }, null);

  res.json({
    app: 'black',
    version: packageVersion,
    ok: true,
    uptime_seconds: Math.floor(process.uptime()),
    metrics: {
      total_files,
      total_indexed,
      ingest_running,
      last_ingest_at,
      suggestions_pending:  safeNum(() => stats.suggestions_pending  || 0),
      suggestions_approved: safeNum(() => stats.suggestions_approved || 0),
      suggestions_rejected: safeNum(() => stats.suggestions_rejected || 0),
      recommendations_surfaced_7d: safeNum(() => recommendations.getMetrics().recommendations_surfaced_7d),
      recommendations_open:        safeNum(() => recommendations.getMetrics().recommendations_open),
    },
    // Legacy fields kept for the browser UI.
    google: safeVal(() => google.status(), {}),
    ingest: { running: ingest_running },
    ...stats,
  });
});

// Richer signal surface for Maestro's nightly improvement agent. Bearer-gated.
app.get('/api/telemetry/nightly', requireApiKeyMw, (req, res) => {
  const stats = safeVal(() => db.getSyncStats(), {}) || {};
  const lastIngestAt = safeVal(() => {
    const v = db.getSyncState('last_ingest_at');
    return v ? (Number(v) || v) : null;
  }, null);
  const lastIngestIso = (() => {
    if (!lastIngestAt) return null;
    const n = Number(lastIngestAt);
    if (!Number.isFinite(n)) return String(lastIngestAt);
    try { return new Date(n).toISOString(); } catch { return null; }
  })();
  const lastIngestAgeHours = (() => {
    if (!lastIngestAt) return null;
    const n = Number(lastIngestAt);
    if (!Number.isFinite(n)) return null;
    return Math.floor((Date.now() - n) / 3600000);
  })();
  const metrics = {
    total_files:          safeNum(() => stats.files_total || 0),
    total_indexed:        safeNum(() => stats.files_classified || 0),
    suggestions_pending:  safeNum(() => stats.suggestions_pending  || 0),
    suggestions_approved: safeNum(() => stats.suggestions_approved || 0),
    suggestions_rejected: safeNum(() => stats.suggestions_rejected || 0),
    recommendations_surfaced_7d: safeNum(() => recommendations.getMetrics().recommendations_surfaced_7d),
    recommendations_open:        safeNum(() => recommendations.getMetrics().recommendations_open),
    last_ingest_at:        lastIngestIso,
    last_ingest_age_hours: lastIngestAgeHours,
    ingest_running:        !!(safeVal(() => ingest.isRunning(), false)),
  };
  const health = {
    ingest_stale:       lastIngestAgeHours != null && lastIngestAgeHours > 72,
    no_last_ingest:     lastIngestAt == null,
    suggestion_backlog: metrics.suggestions_pending > 50,
    classifier_gap:     metrics.total_files > 0 && metrics.total_indexed < metrics.total_files * 0.9,
  };
  res.json({
    app: 'black', version: packageVersion,
    date: new Date().toISOString().slice(0, 10),
    uptime_seconds: Math.floor(process.uptime()),
    metrics, health,
  });
});

// ── Google OAuth ──────────────────────────────────────────────────────────────

app.get('/api/google/status', (req, res) => res.json(google.status()));

app.get('/api/google/connect', (req, res) => {
  const url = google.buildAuthUrl(req);
  if (url && typeof url === 'object' && url.enabled === false) {
    return res.status(400).json(url);
  }
  res.redirect(url);
});

app.get('/api/google/oauth-callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.redirect(`/?error=${encodeURIComponent(error)}`);
  if (!code) return res.redirect('/?error=no_code');
  try {
    await google.exchangeCode(code, req);
    res.redirect('/?connected=1');
  } catch (e) {
    res.redirect(`/?error=${encodeURIComponent(e.message)}`);
  }
});

app.delete('/api/google/disconnect', (req, res) => {
  db.clearGoogleTokens();
  res.json({ ok: true });
});

// ── Ingest ────────────────────────────────────────────────────────────────────

app.post('/api/ingest/crawl', async (req, res) => {
  const folderIds = Array.isArray(req.body?.folder_ids) ? req.body.folder_ids : null;
  const result = await ingest.runCrawl(folderIds);
  res.json(result);
});

app.post('/api/ingest/process', async (req, res) => {
  const result = await ingest.runProcess();
  res.json(result);
});

app.post('/api/ingest/cancel', (req, res) => {
  res.json({ cancelled: ingest.cancel() });
});

app.get('/api/ingest/estimate', (req, res) => {
  res.json(ingest.estimate());
});

app.get('/api/ingest/config', (req, res) => {
  res.json(db.getIngestConfig());
});

app.put('/api/ingest/config', (req, res) => {
  const { excluded_mime_types, excluded_extensions } = req.body || {};
  if (!Array.isArray(excluded_mime_types) || !Array.isArray(excluded_extensions)) {
    return errorEnvelope(res, 400, 'excluded_mime_types and excluded_extensions must be arrays', 'bad_request');
  }
  if (excluded_mime_types.some(v => typeof v !== 'string' || !v.trim())) {
    return errorEnvelope(res, 400, 'excluded_mime_types must be non-empty strings', 'bad_request');
  }
  if (excluded_extensions.some(v => typeof v !== 'string' || !v.trim())) {
    return errorEnvelope(res, 400, 'excluded_extensions must be non-empty strings', 'bad_request');
  }
  const config = {
    excluded_mime_types: excluded_mime_types.map(v => v.trim()),
    excluded_extensions: excluded_extensions.map(v => v.trim().replace(/^\./, '')),
  };
  db.setIngestConfig(config);
  res.json({ ok: true, config });
});

app.get('/api/google/folders', async (req, res) => {
  try {
    const folders = await google.listTopLevelFolders();
    res.json({ folders });
  } catch (e) {
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

// SSE stream of ingest progress events
app.get('/api/ingest/status', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write(`event: init\ndata: ${JSON.stringify(db.getSyncStats())}\n\n`);
  ingest.addListener(res);
});

// ── Suggestions ───────────────────────────────────────────────────────────────

app.get('/api/suggestions', (req, res) => {
  const { status = 'pending', limit = 50, offset = 0 } = req.query;
  const rows = db.getSuggestions({ status, limit: parseInt(limit), offset: parseInt(offset) });
  const counts = db.getSuggestionCounts();
  res.json({ suggestions: rows, counts });
});

app.get('/api/suggestions/next', (req, res) => {
  const next = db.getNextPending();
  if (!next) return res.json({ suggestion: null });
  // Include excerpt from content
  const file = db.getFile(next.file_id);
  next.excerpt = file?.content?.slice(0, 800) || null;
  res.json({ suggestion: next });
});

app.get('/api/suggestions/:id', (req, res) => {
  const s = db.getSuggestionWithFile(parseInt(req.params.id));
  if (!s) return errorEnvelope(res, 404, 'not found', 'not_found');
  res.json({ suggestion: s });
});

app.post('/api/suggestions/:id/approve', async (req, res) => {
  const s = db.getSuggestionWithFile(parseInt(req.params.id));
  if (!s) return errorEnvelope(res, 404, 'not found', 'not_found');
  if (s.status !== 'pending' && s.status !== 'snoozed') {
    return errorEnvelope(res, 400, `suggestion is already ${s.status}`, 'bad_state');
  }
  try {
    let result;
    if (s.destination.startsWith('gloss_')) {
      result = await gloss.push(s);
    } else if (s.destination.startsWith('comms_')) {
      result = await comms.push(s);
    } else {
      return errorEnvelope(res, 400, `unknown destination: ${s.destination}`, 'bad_request');
    }
    db.updateSuggestion(s.id, {
      status: 'approved',
      pushed_at: Math.floor(Date.now() / 1000),
      push_result: JSON.stringify(result),
    });
    res.json({ ok: true, result });
  } catch (e) {
    errorEnvelope(res, 502, e.message, 'upstream_error');
  }
});

app.post('/api/suggestions/:id/reject', (req, res) => {
  const id = parseInt(req.params.id);
  db.updateSuggestion(id, { status: 'rejected' });
  res.json({ ok: true });
});

app.post('/api/suggestions/:id/snooze', (req, res) => {
  const id = parseInt(req.params.id);
  db.updateSuggestion(id, { status: 'snoozed' });
  res.json({ ok: true });
});

app.post('/api/suggestions/:id/refine', async (req, res) => {
  const id = parseInt(req.params.id);
  const { notes } = req.body;
  if (!notes) return errorEnvelope(res, 400, 'notes required', 'bad_request');
  const s = db.getSuggestionWithFile(id);
  if (!s) return errorEnvelope(res, 404, 'not found', 'not_found');
  try {
    const result = await ai.reclassify(s, notes);
    db.updateSuggestion(id, {
      destination: result.destination,
      confidence: result.confidence,
      summary: result.summary,
      metadata: JSON.stringify(result.metadata || {}),
      refinement_notes: notes,
      status: 'pending',
    });
    res.json({ ok: true, suggestion: db.getSuggestionWithFile(id) });
  } catch (e) {
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

// ── Open in Scribe ────────────────────────────────────────────────────────────
//
// Creates a new Scribe document seeded with this file's extracted content
// and returns the scribe_url so the caller can open it in a new tab.
// Body: ignored. Auth: inherits the normal /api/* gate (cookie OR API key).

const SCRIBE_SEED_MAX_CHARS = 8000;

app.post('/api/files/:id/open-in-scribe', async (req, res) => {
  const file = db.getFile(req.params.id);
  if (!file) return errorEnvelope(res, 404, 'file not found', 'not_found');
  if (!process.env.SCRIBE_URL || !process.env.SCRIBE_API_KEY) {
    return errorEnvelope(res, 503, 'scribe integration not configured', 'not_configured');
  }

  // Prefer the AI-generated summary (if this file has been classified) as
  // the description — it's a human-readable one-liner. Fall back to empty
  // string so scribe's server uses its own default.
  const suggestion = safeVal(() => db.getSuggestionByFileId(file.id), null);
  const description = suggestion?.summary || '';
  const main_point  = '';

  // Seed body is the extracted plaintext, trimmed to SCRIBE_SEED_MAX_CHARS.
  // Files that haven't been through extract yet get an empty seed — scribe
  // still creates the document, just without pre-filled text.
  const seed = (file.content || '').slice(0, SCRIBE_SEED_MAX_CHARS);

  const source = {
    kind: 'black',
    file_id: file.id,
    drive_path: file.drive_path || null,
    web_view_link: file.web_view_link || null,
    mime_type: file.mime_type || null,
  };

  try {
    const r = await scribe.createDocument({
      title: file.name || 'Untitled',
      description,
      main_point,
      seed_body: seed,
      source,
    });
    const docId = r?.document?.id;
    if (!docId) throw new Error('scribe returned no document id');
    res.json({
      ok: true,
      scribe_url: scribe.documentUrl(docId),
      document_id: docId,
    });
  } catch (e) {
    errorEnvelope(res, 502, e.message, 'upstream_error');
  }
});

// ── Semantic search ───────────────────────────────────────────────────────────

// BK-I-01: 60 req/min per token. `keyGenerator` reads the bearer/x-api-key so
// the window is per-credential, not per-IP — a single laptop can legitimately
// run multiple probes, but a rogue token gets throttled.
const searchRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const auth = req.headers['authorization'];
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    const key = bearer || req.headers['x-api-key'] || req.ip || 'anon';
    return String(key);
  },
  handler: (_req, res) => errorEnvelope(res, 429, 'too many requests', 'rate_limited'),
});

app.get('/api/search', searchRateLimit, async (req, res) => {
  const { q, k = 20 } = req.query;
  // Always surface the current model version so clients can detect mixed-
  // generation hits and degrade gracefully (BK-I-03).
  if (!q) return res.json({ results: [], embedding_model_version: ai.EMBED_MODEL });
  try {
    const embedding = await ai.embed(q);
    const rows = db.semanticSearch(embedding, parseInt(k));
    // Deduplicate by file_id, keeping best (lowest distance) match per file
    const seen = new Map();
    for (const row of rows) {
      if (!seen.has(row.file_id) || seen.get(row.file_id).distance > row.distance) {
        seen.set(row.file_id, row);
      }
    }
    const results = Array.from(seen.values()).map(r => ({
      ...r,
      // Default to the current model when the column was NULL (legacy rows).
      embedding_model_version: r.embedding_model_version || ai.EMBED_MODEL,
    }));
    res.json({ results, embedding_model_version: ai.EMBED_MODEL });
  } catch (e) {
    logger.log('error', 'search_failed', { trace_id: req.trace_id, error: e.message });
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

// Similar files to a given suggestion (for the sidebar)
app.get('/api/suggestions/:id/similar', async (req, res) => {
  const s = db.getSuggestionWithFile(parseInt(req.params.id));
  if (!s) return errorEnvelope(res, 404, 'not found', 'not_found');
  if (!s.content) return res.json({ similar: [] });
  try {
    const embedding = await ai.embed(s.content.slice(0, 2000));
    const similar = db.similarFiles(embedding, s.file_id, 3);
    res.json({ similar });
  } catch {
    res.json({ similar: [] });
  }
});

// ── Recommendations ───────────────────────────────────────────────────────────
// Periodic pull: surface archived artifacts worth revisiting (reference
// material, not Nathan's own authored work). Caller (maestro, cron, a UI)
// GETs whenever it wants — deduplicated via recommendation_log cooldown.

app.get('/api/recommendations', (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 5;
  const cooldownDays = req.query.cooldown_days != null
    ? parseInt(req.query.cooldown_days, 10)
    : 90;
  try {
    const result = recommendations.pickRecommendations({ limit, cooldownDays });
    res.json(result);
  } catch (e) {
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

app.post('/api/recommendations/:file_id/action', (req, res) => {
  const { file_id } = req.params;
  const action = req.body?.action;
  if (!['opened', 'dismissed'].includes(action)) {
    return errorEnvelope(res, 400, "action must be 'opened' or 'dismissed'", 'bad_request');
  }
  try {
    const updated = recommendations.recordAction(file_id, action);
    if (!updated) return errorEnvelope(res, 404, 'no recommendation log entry for file', 'not_found');
    res.json({ ok: true });
  } catch (e) {
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

// ── Re-embed stale chunks ─────────────────────────────────────────────────────
// When ai.EMBED_MODEL changes, existing chunk vectors become incomparable to
// new query vectors. Manual trigger (never auto-runs) so the user controls
// API spend. Body: { limit?: 100, dry_run?: false }.
app.post('/api/files/reembed-stale', async (req, res) => {
  const limit = Math.max(1, Math.min(parseInt(req.body?.limit, 10) || 100, 1000));
  const dryRun = !!req.body?.dry_run;
  const currentModel = ai.EMBED_MODEL;
  try {
    const scanned = db.countStaleChunks(currentModel);
    if (dryRun) {
      return res.json({ scanned, stale: scanned, reembedded: 0, remaining: scanned, dry_run: true, current_model: currentModel });
    }
    const batch = db.listStaleChunks(currentModel, limit);
    let reembedded = 0;
    const errors = [];
    for (const chunk of batch) {
      try { await ai.reembedChunk(db, chunk); reembedded++; }
      catch (e) { errors.push({ id: chunk.id, error: e.message }); }
    }
    const remaining = db.countStaleChunks(currentModel);
    res.json({
      scanned, stale: scanned, reembedded,
      remaining, current_model: currentModel,
      errors: errors.slice(0, 10),
    });
  } catch (e) {
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

// ── Archive ingest (from Scribe, etc.) ───────────────────────────────────────
//
// Scribe POSTs here on export or on a stage→Review transition so finished
// writing lands in black's search index. The payload is deliberately small —
// just what's needed to display a hit and re-embed the body.
//
// Body: { kind, doc_id, title, date?, collection?, body_text, url? }
//   - kind:       caller app ('scribe', 'gloss', etc.). Persisted as source.
//   - doc_id:     caller's primary key — composed with kind into files.id.
//   - title:      plain-text document title.
//   - date:       ISO timestamp (or any Date.parse()-able string).
//   - collection: free-form group label (shown as drive_path).
//   - body_text:  the full plaintext to index.
//   - url:        optional permalink back to the source app.
//
// Auth: bearer token (SUITE_API_KEY or Black's own API_KEY). The upsert
// writes body_text to files.content and sets indexed_at = NULL; the next
// /api/files/reembed-stale or ingest pass embeds + classifies it like any
// other Drive file.
app.post('/api/archive/ingest', requireApiKeyMw, (req, res) => {
  const b = req.body || {};
  const kind = typeof b.kind === 'string' ? b.kind.trim() : '';
  const doc_id = b.doc_id != null ? String(b.doc_id).trim() : '';
  if (!kind)   return errorEnvelope(res, 400, 'kind required', 'bad_request');
  if (!doc_id) return errorEnvelope(res, 400, 'doc_id required', 'bad_request');
  if (typeof b.body_text !== 'string') {
    return errorEnvelope(res, 400, 'body_text must be a string', 'bad_request');
  }
  try {
    const row = db.upsertArchiveDoc({
      kind,
      doc_id,
      title: typeof b.title === 'string' ? b.title : null,
      date: typeof b.date === 'string' ? b.date : null,
      collection: typeof b.collection === 'string' ? b.collection : null,
      body_text: b.body_text,
      url: typeof b.url === 'string' ? b.url : null,
    });
    logger.log('info', 'archive_ingest', {
      trace_id: req.trace_id,
      kind, doc_id, id: row.id,
      body_chars: b.body_text.length,
    });
    res.json({ ok: true, id: row.id, source: row.source, queued_for_embed: true });
  } catch (e) {
    logger.log('error', 'archive_ingest_failed', {
      trace_id: req.trace_id, kind, doc_id, error: e.message,
    });
    errorEnvelope(res, 500, e.message, 'internal_error');
  }
});

// ── Structured logs (ring-buffer pull endpoint) ─────────────────────────────
//
// GET /api/logs/recent?since=<ISO>&level=<min>&limit=<N>  (bearer-gated)
// Maestro's log-collector hits this hourly. Returns up to the last 1000
// entries from the 24h ring buffer.
app.get('/api/logs/recent', requireApiKeyMw, (req, res) => {
  const entries = logger.recent({
    since: req.query.since,
    level: req.query.level,
    limit: req.query.limit,
  });
  res.json({ entries, count: entries.length });
});

// ── Start ─────────────────────────────────────────────────────────────────────

if (require.main === module) {
  app.listen(PORT, BIND_HOST, () => {
    // Clear any stale ingest_running flag left by a previous crashed/killed process.
    if (db.getSyncState('ingest_running') === '1') {
      db.setSyncState('ingest_running', '0');
      console.warn('\x1b[33m[warn] Cleared stale ingest_running flag from previous run\x1b[0m');
    }
    // BK-P-01: if ingest_state has a row, resume the interrupted run.
    try {
      const r = ingest.startupResume();
      if (r && r.resumed) {
        logger.log('info', 'ingest_resumed', { phase: r.phase });
        console.log(`\x1b[36m[ingest] resumed ${r.phase} from previous run\x1b[0m`);
      }
    } catch (e) {
      logger.log('warn', 'ingest_resume_failed', { error: e.message });
    }
    logger.log('info', 'server_start', { port: PORT, host: BIND_HOST, version: packageVersion });
    console.log(`\x1b[35m⚫ black hole\x1b[0m running at http://localhost:${PORT}`);
    if (!process.env.GEMINI_API_KEY) console.warn('\x1b[33m[warn] GEMINI_API_KEY not set\x1b[0m');
    if (google.isDisabled()) console.warn(`\x1b[33m[warn] Google Drive disabled: ${google.isDisabled()}\x1b[0m`);
  });
}

module.exports = { app };
