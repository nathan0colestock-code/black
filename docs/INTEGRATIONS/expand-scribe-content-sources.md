# Integration: expand-scribe-content-sources (Black side)

Black's role in this feature is **provider-only** — no new endpoints were added.

## What Scribe uses from Black

| Endpoint | Purpose |
|----------|---------|
| `GET /api/search?q=&k=` | Powers Scribe's Archive tab in the reference panel. Scribe proxies this server-side so `BLACK_API_KEY` never reaches the browser. |
| `POST /api/files/:id/open-in-scribe` | Black UI → create a Scribe doc seeded with the file's content (Direction B hand-off). Already implemented. |

## Contract reference

See `scribe/docs/INTEGRATIONS/expand-scribe-content-sources.md` for the full API contract,
response shapes, and UI layout.

## No code changes required in Black

The `/api/search` endpoint already returns the shape Scribe expects:
```json
{
  "results": [
    { "file_id": "...", "name": "...", "drive_path": "...",
      "web_view_link": "...", "content": "...", "distance": 0.12 }
  ]
}
```
