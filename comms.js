// Push approved items to Comms (people profiles and meeting notes).

const COMMS_URL = () => (process.env.COMMS_URL || 'http://localhost:3748').replace(/\/$/, '');
const COMMS_API_KEY = () => process.env.COMMS_API_KEY || '';

function headers() {
  // Suite convention: Authorization: Bearer <key>. Comms still accepts
  // X-API-Key as a fallback for backwards compatibility.
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${COMMS_API_KEY()}`,
  };
}

async function pushPerson(suggestion) {
  const { name, web_view_link, summary, metadata } = suggestion;
  const people = metadata?.people || [];
  // Use the first named person if the AI extracted one, else use the file name as contact name.
  const contactName = people[0] || name;

  const body = {
    contacts: [{
      contact: contactName,
      aliases: people.slice(1),
      gloss_id: null,
      gloss_url: web_view_link || null,
      mention_count: 1,
      last_mentioned_at: null,
      priority: 0,
      growth_note: summary || null,
      recent_context: summary || null,
      linked_collections: [],
    }],
  };
  const resp = await fetch(`${COMMS_URL()}/api/gloss/contacts`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Comms person push failed ${resp.status}: ${text}`);
  }
  return await resp.json();
}

async function pushMeeting(suggestion) {
  const { name, web_view_link, summary, metadata } = suggestion;
  const people = metadata?.people || [];
  const dateHint = metadata?.date_hint || null;

  const body = {
    notes: [{
      id: `bh-${Date.now()}`,
      contact: people[0] || 'Unknown',
      date: dateHint || new Date().toISOString().split('T')[0],
      note: summary || name,
      collection: null,
      gloss_url: web_view_link || null,
    }],
  };
  const resp = await fetch(`${COMMS_URL()}/api/gloss/notes`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Comms meeting push failed ${resp.status}: ${text}`);
  }
  return await resp.json();
}

async function push(suggestion) {
  const { destination } = suggestion;
  if (destination === 'comms_person') return pushPerson(suggestion);
  if (destination === 'comms_meeting') return pushMeeting(suggestion);
  throw new Error(`comms.push called with non-Comms destination: ${destination}`);
}

module.exports = { push };
