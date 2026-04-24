// Scribe HTTP client.
//
// Companion to gloss.js / comms.js. Pushes document-create requests into
// Scribe (the longform editor) so a black-hole file can be "opened" as a
// new scribe document with its extracted content seeded into the draft.
//
// Dev: http://localhost:3748. Prod: https://your-scribe-app.fly.dev.
// Auth: Bearer `SCRIBE_API_KEY` (SUITE_API_KEY accepted as a fallback by
// scribe's own /api/status path; we stick to SCRIBE_API_KEY for
// interactive endpoints so a bad suite key doesn't leak side-effects).

'use strict';

const SCRIBE_URL     = () => (process.env.SCRIBE_URL || 'http://localhost:3748').replace(/\/$/, '');
const SCRIBE_API_KEY = () => process.env.SCRIBE_API_KEY || '';

function headers() {
  return {
    'Content-Type': 'application/json',
    'Accept':       'application/json',
    'Authorization': `Bearer ${SCRIBE_API_KEY()}`,
  };
}

// Create a new Scribe document.
//
// Returns the parsed JSON payload from scribe (shape: { document, seed_body? }).
// Throws on non-2xx so callers can surface the error to the user.
//
// Fields:
//   title       - document title (required; falls back to 'Untitled' server-side)
//   description - one-liner shown on the dashboard + used as topic signal
//   main_point  - optional reader-takeaway line, also fed into topic signal
//   seed_body   - plain text inserted into the initial draft editor on first
//                 open (via scribe's pending_seed read-once flow)
//   source      - origin pointer, persisted as raw JSON on the doc row.
//                 Scribe's POST /api/documents accepts `{ kind, ... }` and
//                 returns the same object back on GET. Use kind='black' for
//                 hand-offs from this service.
async function createDocument({ title, description, main_point, seed_body, source }) {
  const body = {};
  if (title != null)       body.title = String(title);
  if (description != null) body.description = String(description);
  if (main_point != null)  body.main_point = String(main_point);
  if (seed_body != null)   body.seed_body = String(seed_body);
  if (source && typeof source === 'object') body.source = source;

  const resp = await fetch(`${SCRIBE_URL()}/api/documents`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Scribe createDocument failed ${resp.status}: ${text.slice(0, 200)}`);
  }
  return await resp.json();
}

// Build the user-facing URL for a scribe document id. Public base derives
// from SCRIBE_PUBLIC_URL when set (for "open in a new tab" flows where we
// want to hand the browser the prod URL even from a dev server), else
// falls back to SCRIBE_URL.
function documentUrl(id) {
  const base = (process.env.SCRIBE_PUBLIC_URL || SCRIBE_URL()).replace(/\/$/, '');
  return `${base}/d/${encodeURIComponent(id)}`;
}

module.exports = { createDocument, documentUrl };
