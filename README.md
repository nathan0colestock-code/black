# Black

A personal file search and index service. Black crawls your Google Drive, Evernote, and iCloud exports, parses each file, embeds it, and serves full-text + vector search over everything you've written or saved.

The point is to have **one URL that searches everything you've ever stored** — across providers, across formats, across a decade of notes, without any of them leaving your infrastructure.

---

## What it indexes

- **Google Drive** — Docs, Sheets, PDFs, plain text
- **Evernote** exports — `.enex` archives
- **iCloud** text/markdown exports
- Anything else you drop in the ingest directory

Each file is extracted to text, chunked, and embedded with Gemini's `gemini-embedding-001` (pinned to 768 dimensions so the existing `vec_chunks(float[768])` table keeps working). Chunks live in SQLite alongside a vector index (`sqlite-vec`).

> **Model note:** black migrated off the retired `text-embedding-004` in 2026-04. Pre-existing chunks carry an `embedding_model` tag so `POST /api/files/reembed-stale` can re-embed only the rows whose model differs from the current one — no cold re-ingest of 100K+ files required.

---

## Stack

- Node 20 + Express
- SQLite (`better-sqlite3`) with [`sqlite-vec`](https://github.com/asg017/sqlite-vec) for vector search
- Google Gemini for embeddings (`@google/genai`)
- `pdf-parse` for PDF extraction
- Deployed to [Fly.io](https://fly.io) as **`black-hole`** (the local dir is `black`; Fly app name is historical)
- SQLite replicated to Cloudflare R2 via [Litestream](https://litestream.io)

---

## Quick start

```bash
npm install
cp .env.example .env        # set API_KEY, GEMINI_API_KEY, Google OAuth creds
npm run dev                  # starts the server on :3749
npm test
```

---

## API

All `/api/*` routes require Bearer auth with either `API_KEY` or `SUITE_API_KEY`.

- `GET /api/health` — liveness, no auth
- `GET /api/status` — suite-standard status envelope (includes `last_ingest_at`)
- `GET /api/search?q=...` — vector search across everything indexed
- `POST /api/ingest/crawl` — crawl phase (discover Drive files)
- `POST /api/ingest/process` — extract + embed + classify phase
- `POST /api/files/reembed-stale` — re-embed chunks whose `embedding_model` differs from the current model. Body: `{ limit?: 100, dry_run?: false }`. Returns `{ scanned, stale, reembedded, remaining }`.
- `GET /api/recommendations?limit=5` — surface 1-5 archived artifacts worth revisiting. Only non-Nathan-authored reference material (classifier destination = `gloss_reference`), de-duplicated by a 90-day cooldown log. Intended for maestro or any other caller to pull on demand — **not** a push notification.
- `POST /api/recommendations/:file_id/action` — mark an earlier recommendation `opened` or `dismissed` so the stats are meaningful.
- `POST /api/files/:id/open-in-scribe` — create a new Scribe doc seeded with this file's extracted content (≤8k chars). Returns `{ ok, scribe_url, document_id }`. Wired to the "↗ Open in Scribe" button on every search result.

---

## Deploy

```bash
fly deploy -a black-hole
```

Fly secrets needed: `API_KEY`, `SUITE_API_KEY`, `COMMS_API_KEY`, `GLOSS_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_OAUTH_CLIENT_JSON`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`.

---

## Suite siblings

Black is the **search + index** node of a five-app personal suite. Independent processes, all on [Fly.io](https://fly.io), all backed up to R2 via Litestream.

| App | Role | How it integrates with Black |
|---|---|---|
| **[comms](https://github.com/nathan0colestock-code/comms)** | iMessage + Gmail + contacts | Black can enrich search hits with contact context from Comms |
| **[gloss](https://github.com/nathan0colestock-code/gloss)** | Personal knowledge graph | Black search results deep-link to matching gloss pages when content lines up with a scanned journal entry |
| **[scribe](https://github.com/nathan0colestock-code/scribe)** | Collaborative document editor | Black indexes scribe documents (via gloss collection surface) |
| **[maestro](https://github.com/nathan0colestock-code/maestro)** | Overnight orchestration | Polls `GET /api/status`; can dispatch feature sets that touch black |

All five apps expose a suite-standard `GET /api/status` → `{ app, version, ok, uptime_seconds, metrics }`, Bearer-authed.

Integration contracts between pairs of apps live in `docs/INTEGRATIONS/` in the primary repo for each contract.

---

## License

Private.
