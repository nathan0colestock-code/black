// Push approved items to Gloss (artifacts and references).
// Gloss must have bearer token auth enabled — see README.

const GLOSS_URL = () => (process.env.GLOSS_URL || 'http://localhost:3747').replace(/\/$/, '');
const GLOSS_API_KEY = () => process.env.GLOSS_API_KEY || '';

function headers() {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${GLOSS_API_KEY()}`,
  };
}

async function pushArtifact({ name, web_view_link, summary, destination }) {
  const status = destination === 'gloss_artifact_done' ? 'done' : 'wip';
  const body = {
    title: name,
    external_url: web_view_link || null,
    status,
    notes: summary || null,
  };
  const resp = await fetch(`${GLOSS_URL()}/api/artifacts`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Gloss artifact push failed ${resp.status}: ${text}`);
  }
  return await resp.json();
}

async function pushReference({ name, web_view_link, summary }) {
  const body = {
    title: name,
    external_url: web_view_link || null,
    note: summary || null,
    source: 'Black Hole',
  };
  const resp = await fetch(`${GLOSS_URL()}/api/references`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Gloss reference push failed ${resp.status}: ${text}`);
  }
  return await resp.json();
}

async function push(suggestion) {
  const { destination } = suggestion;
  if (destination === 'gloss_artifact_done' || destination === 'gloss_artifact_wip') {
    return pushArtifact(suggestion);
  }
  if (destination === 'gloss_reference') {
    return pushReference(suggestion);
  }
  throw new Error(`gloss.push called with non-Gloss destination: ${destination}`);
}

module.exports = { push };
