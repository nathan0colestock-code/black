# Overnight Report — black (2026-04-23)

## BLACK READY — deploy before scribe

Scribe's auto-archive flow posts to `BLACK_URL/api/archive/ingest`. That route
ships in this branch, so Black must merge + deploy first; otherwise every
Scribe export will log a handled 404/connection-refused.

---

## Shipped

- **`POST /api/archive/ingest`** — bearer-gated endpoint that accepts Scribe's
  export payload (`{ kind, doc_id, title, date, collection, body_text, url }`),
  upserts into `files` with `source=kind` and `indexed_at = NULL` so the next
  re-embed pass picks it up. Synthetic id `${kind}:${doc_id}` keeps Drive and
  Scribe rows in one table without a migration.
  ([server.js], [db.js upsertArchiveDoc])

- **BK-I-01** — `express-rate-limit` on `/api/search`, 60 req/min per token
  (`keyGenerator` reads the bearer/x-api-key so one laptop can safely run
  multiple probes but a rogue token gets throttled). 429s use the standard
  envelope with `code: 'rate_limited'`.

- **BK-I-03** — Search hits now include `embedding_model_version`, and the
  top-level envelope carries the current `embedding_model_version` so clients
  can detect cross-generation drift even on empty result sets.

- **BK-I-05** — Error envelope standardized to `{ ok: false, error, code }`
  across every 4xx/5xx in `server.js`. `errorEnvelope()` helper.

- **BK-P-01** — New `ingest_state` SQLite table + `getIngestState` /
  `saveIngestState` / `clearIngestState` helpers. `runCrawl` and `runProcess`
  write an in-flight row and clear it on exit. New `ingest.startupResume()`
  runs on server boot and re-queues an interrupted crawl/process.

- **Structured logging** (shared-rules contract):
  - `log.js` module with `log(level, event, ctx)`, a 1000-entry ring buffer
    (24 h), and JSON-line emission to stderr.
  - HTTP middleware mounted before body parsers. Every request is logged as
    `event:'http'` with `trace_id`, `method`, `path`, `status`, `duration_ms`.
  - X-Trace-Id header: echoed when present (max 200 chars), generated with
    `crypto.randomUUID()` otherwise; response also carries `X-Trace-Id`.
  - `GET /api/logs/recent?since=&level=&limit=` bearer-gated, returns up to
    1000 ring-buffer entries with level filtering.

## Tests

- Pre-existing: 39 passing.
- New: 17 across `tests/overnight.test.js`.
- Final count: **56 pass / 0 fail** (`npm test`).

Coverage:
- Error envelope on 401/400/404
- Archive ingest: auth, happy path, required-field validation, re-ingest
  updates existing row
- Search rate limit: 60 allowed, 61st gets 429 envelope
- Search carries `embedding_model_version` (even on empty results)
- Ingest state: round-trip, SQLite survival, `startupResume` no-ops when
  Google Drive is disabled
- Logs endpoint: bearer gate, HTTP middleware records entries, level filter,
  ring buffer bound, trace-id echo + generation

## Bugs fixed

- None in scope for this pass — all changes sit on top of existing behaviour.
  The only discovered-and-deferred items are in **Deferred** below.

## Deferred

- Full migration of the ingest pipeline to a resumable cursor (currently
  `saveIngestState` writes a coarse phase marker; chunk/file-level resume
  would need refactoring of the crawl + extract loops). **No recommendation
  filed** — covered by BK-P-01 as acceptable minimum (re-running crawl /
  process re-does only the pending work thanks to the existing
  `extract_status = 'pending'` / `indexed_at IS NULL` guards).

## Questions filed

- None.

## Gemini substitution

- No `@anthropic-ai/sdk` references in this repo (already Gemini throughout).

## Notes for orchestrator

- Branch: `maestro/overnight-black-20260423`
- One new dep: `express-rate-limit`.
- Tests expect `DATA_DIR` env override; they use ephemeral tmpdirs.
- HTTP middleware is mounted globally — if a downstream route relies on
  `req.trace_id`, it's available.
- `/api/archive/ingest` must be deployed before Scribe starts calling it.
