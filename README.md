# Black Hole

Black Hole is a personal search engine for everything you've ever saved — Google Drive documents, Evernote notebooks, iCloud files. It reads, parses, and embeds all of it so you can search across a decade of notes in one place, ranked by semantic similarity.

**One URL that searches everything** — across providers, across formats, without any of it leaving your infrastructure.

Part of a five-app personal suite: [maestro](https://github.com/nathan0colestock-code/maestro) · [gloss](https://github.com/nathan0colestock-code/gloss) · [comms](https://github.com/nathan0colestock-code/comms) · [scribe](https://github.com/nathan0colestock-code/scribe)

![Black Hole search — vector search across Drive, Evernote, and iCloud with ranked results and document preview](docs/screenshots/search.png)

---

## What it indexes

- **Google Drive** — Docs, Sheets, PDFs, plain text
- **Evernote** exports — `.enex` archives
- **iCloud** text/markdown exports
- Anything dropped in the ingest directory

Each file is extracted to text, chunked, and embedded with Gemini's `gemini-embedding-001` (768 dimensions, stored in `sqlite-vec`). A FTS5 full-text index runs in parallel so keyword and semantic results are merged and ranked together.

---

## Stack

- Node 20 + Express
- SQLite (`better-sqlite3`) + [`sqlite-vec`](https://github.com/asg017/sqlite-vec) for vector search + FTS5 for full-text
- Google Gemini embeddings (`@google/genai`)
- `pdf-parse` for PDF extraction
- Deployed to [Fly.io](https://fly.io)
- SQLite replicated to Cloudflare R2 via [Litestream](https://litestream.io)

---

## Quick start

```bash
npm install
cp .env.example .env        # API_KEY, GEMINI_API_KEY, Google OAuth creds
npm run dev                  # server on :3749
npm test
```

---

## Ingest

Two-phase pipeline:

1. **Crawl** (`POST /api/ingest/crawl`) — discovers Drive files and builds the work queue
2. **Process** (`POST /api/ingest/process`) — extracts text, embeds each chunk, classifies into destinations

Check `GET /api/ingest/estimate` before starting for a predicted crawl/embed time. Poll `GET /api/ingest/status` for real-time progress. Stop mid-crawl with `POST /api/ingest/cancel`.

Configure sources and ingest targets via `GET/PUT /api/ingest/config`. `GET /api/google/folders` lists discoverable Drive folders.

**Embedding model migration:** chunks carry an `embedding_model` tag. When the model changes, `POST /api/files/reembed-stale` re-embeds only stale rows — no cold re-ingest of 100K+ files. Body: `{ limit?: 100, dry_run?: false }`. Returns `{ scanned, stale, reembedded, remaining }`.

---

## API

All routes require `Authorization: Bearer <API_KEY>` or `Bearer <SUITE_API_KEY>`.

### Search
- `GET /api/health` — liveness, no auth
- `GET /api/status` — suite-standard envelope (`last_ingest_at` included)
- `GET /api/search?q=...` — combined vector + full-text search with ranked results

### Ingest
- `POST /api/ingest/crawl` — crawl phase
- `POST /api/ingest/process` — extract + embed + classify
- `POST /api/ingest/cancel` — stop mid-crawl
- `GET /api/ingest/status` — real-time progress
- `GET /api/ingest/estimate` — predicted crawl and embed time
- `GET/PUT /api/ingest/config` — source and target configuration
- `GET /api/google/folders` — list discoverable Drive folders
- `GET /api/google/connect` — initiate Google OAuth

### Files
- `POST /api/files/reembed-stale` — re-embed outdated chunks
- `POST /api/files/:id/open-in-scribe` — create a Scribe doc seeded with this file's content (≤8k chars)

### Recommendations
Surfaces archived material worth revisiting. De-duplicated with a 90-day cooldown per item.

- `GET /api/recommendations?limit=5`
- `POST /api/recommendations/:id/action` — `opened` or `dismissed`
- `POST /api/suggestions/:id/refine` — re-rank via Gemini with additional context
- `POST /api/suggestions/:id/snooze` — defer
- `GET /api/suggestions/:id/similar` — find related archived items

---

## Deploy

```bash
fly deploy
```

Fly secrets: `API_KEY`, `SUITE_API_KEY`, `COMMS_API_KEY`, `GLOSS_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_OAUTH_CLIENT_JSON`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`.

---

## Suite siblings

Black Hole is the **search + index** node of a five-app personal suite. Independent processes, all on [Fly.io](https://fly.io), backed up to R2 via Litestream.

| App | What it does | How it connects to Black Hole |
|---|---|---|
| **[gloss](https://github.com/nathan0colestock-code/gloss)** | Personal knowledge graph | Search results deep-link to matching gloss pages; research briefings query Black Hole in parallel |
| **[comms](https://github.com/nathan0colestock-code/comms)** | iMessage + Gmail + contacts hub | Black Hole can enrich search hits with contact context |
| **[scribe](https://github.com/nathan0colestock-code/scribe)** | Collaborative document editor | Archive suggestions in the reference panel; "Open in Scribe" seeds a doc from any result |
| **[maestro](https://github.com/nathan0colestock-code/maestro)** | Overnight code orchestration | Polls `/api/status`; dispatches feature sets |

All five apps expose `GET /api/status` → `{ app, version, ok, uptime_seconds, metrics }`, Bearer-authed.

Integration contracts live in `docs/INTEGRATIONS/` in the primary repo for each contract.

---

## License

Private.

---

## Have Claude help you set this up

Paste this into [Claude](https://claude.ai) to get guided setup assistance:

> I want to set up Black Hole from https://github.com/nathan0colestock-code/black. It indexes my Google Drive, Evernote exports, and iCloud files for full-text and semantic search. I need help setting up Node.js, Google OAuth, and running the two-phase ingest pipeline for the first time. I'll share my `.env.example` and any errors as we go.
