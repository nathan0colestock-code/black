# Black

Personal file search/index service. Ingests content from Google Drive, Evernote, and iCloud; indexes it for full-text + vector search across the user's personal knowledge base.

## Stack
- Node 20, Express, SQLite (`better-sqlite3`) with `sqlite-vec` for vector search
- Google Gemini embeddings (via `@google/genai`)
- PDF parsing via `pdf-parse`
- Deployed to Fly.io as **`black-hole`** (legacy app name kept; local dir is `black`)

## Key files
- `server.js` — Express app, auth, route handlers, search API
- `db.js` — SQLite schema + query helpers
- `ingest.js` — crawl/extract/embed pipeline
- `ai.js` — Gemini client wrapper
- `google.js` — Google Drive OAuth + file list/download
- `pricing.js` — cost estimation for embedding runs
- `comms.js`, `gloss.js` — outbound clients for sibling apps (Bearer auth)
- `tests/api.test.js` — API smoke tests

## API routes
- `GET /api/health` — liveness, no auth
- `GET /api/status` — suite-standard status envelope, Bearer auth
- `GET /api/search?q=...` — full-text + vector search
- `POST /api/ingest` — trigger an ingest run

## Integration points (env vars)
- `API_KEY` — inbound Bearer / X-API-Key
- `SUITE_API_KEY` — shared key maestro uses to poll `/api/status`
- `COMMS_URL`, `COMMS_API_KEY` — call comms from black
- `GLOSS_URL`, `GLOSS_API_KEY` — call gloss from black
- `GEMINI_API_KEY` — embeddings + generation
- Google Drive OAuth — `gdrive-oauth.keys.json` (gitignored)

## Auth model
Bearer token (preferred) or `X-API-Key` header on any `/api/*` route. `/api/health` is the only unauthenticated endpoint. `/api/status` accepts either the app's own `API_KEY` or the shared `SUITE_API_KEY`.

## Data
SQLite at `/data/index.db` on the Fly volume `black_hole_data` (20GB, sjc region). Ingested file content and vector embeddings live here.

## Test command
```
npm test
```

## Deploy command
```
fly deploy -a black-hole
```

## Backups
Litestream replicates `/data/index.db` continuously to R2 bucket `nathan-suite-backups/black/`. See `litestream.yml`.

## Suite siblings
- [comms](../comms/CLAUDE.md) — messaging/email hub; black can push search hits to comms
- [gloss](../gloss/CLAUDE.md) — personal knowledge graph; black search results link to gloss pages
- [scribe](../scribe/CLAUDE.md) — collaborative editor
- [maestro](../maestro/CLAUDE.md) — orchestration daemon; black surfaces in maestro's /api/status polls
