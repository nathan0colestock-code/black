// Google OAuth 2.0 + Drive file listing/export for Black Hole.
// OAuth flow and token management adapted from foxed/google.js.

const fs = require('fs');
const path = require('path');
const db = require('./db');

// Load OAuth client JSON from either an inline JSON string or a file path.
// Set GOOGLE_OAUTH_CLIENT_JSON to the raw JSON content (preferred for production)
// or to a file path (for local dev).
function loadOAuthJson() {
  const val = process.env.GOOGLE_OAUTH_CLIENT_JSON;
  if (!val) return null;
  if (val.trim().startsWith('{')) return JSON.parse(val);
  return JSON.parse(fs.readFileSync(val, 'utf8'));
}

let DISABLED_REASON = null;
(function checkEnabled() {
  const val = process.env.GOOGLE_OAUTH_CLIENT_JSON;
  if (!val) { DISABLED_REASON = 'GOOGLE_OAUTH_CLIENT_JSON env var not set'; return; }
  try {
    const raw = loadOAuthJson();
    if (!raw || !(raw.installed || raw.web)) DISABLED_REASON = 'Google OAuth client JSON missing installed/web section';
  } catch (e) {
    DISABLED_REASON = `Google OAuth client JSON unreadable: ${e.message}`;
  }
})();

const isDisabled = () => DISABLED_REASON !== null;
const disabledShim = () => ({ enabled: false, reason: DISABLED_REASON });

function loadClient() {
  if (isDisabled()) return null;
  const raw = loadOAuthJson();
  const inst = raw.installed || raw.web;
  return {
    client_id: inst.client_id,
    client_secret: inst.client_secret,
    auth_uri: inst.auth_uri || 'https://accounts.google.com/o/oauth2/auth',
    token_uri: inst.token_uri || 'https://oauth2.googleapis.com/token',
  };
}

const SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/documents.readonly',
];

function getRedirectUri(req) {
  const proto = req?.protocol || 'http';
  const host = req?.get?.('host') || `localhost:${process.env.PORT || 3749}`;
  return `${proto}://${host}/api/google/oauth-callback`;
}

function buildAuthUrl(req) {
  if (isDisabled()) return disabledShim();
  const client = loadClient();
  const params = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: getRedirectUri(req),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  return `${client.auth_uri}?${params.toString()}`;
}

async function exchangeCode(code, req) {
  if (isDisabled()) return disabledShim();
  const client = loadClient();
  const body = new URLSearchParams({
    code,
    client_id: client.client_id,
    client_secret: client.client_secret,
    redirect_uri: getRedirectUri(req),
    grant_type: 'authorization_code',
  });
  const resp = await fetch(client.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`token exchange failed: ${data.error || resp.statusText} ${data.error_description || ''}`);
  if (!data.refresh_token) throw new Error('No refresh_token returned — try disconnecting and reconnecting.');
  const expires_at = data.expires_in
    ? new Date(Date.now() + (data.expires_in - 30) * 1000).toISOString()
    : null;
  db.saveGoogleTokens({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at,
    scope: data.scope,
  });
  return db.getGoogleTokens();
}

async function getAccessToken() {
  if (isDisabled()) return disabledShim();
  const row = db.getGoogleTokens();
  if (!row || !row.refresh_token) throw new Error('Google not connected — visit /api/google/connect first');
  if (row.access_token && row.expires_at && new Date(row.expires_at) > new Date()) {
    return row.access_token;
  }
  const client = loadClient();
  const body = new URLSearchParams({
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: row.refresh_token,
    grant_type: 'refresh_token',
  });
  const resp = await fetch(client.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`token refresh failed: ${data.error || resp.statusText}`);
  const expires_at = data.expires_in
    ? new Date(Date.now() + (data.expires_in - 30) * 1000).toISOString()
    : null;
  db.saveGoogleTokens({
    access_token: data.access_token,
    refresh_token: data.refresh_token || row.refresh_token,
    expires_at,
    scope: data.scope || row.scope,
  });
  return data.access_token;
}

// Fetch with a timeout (default 30s). Throws if the request hangs.
async function fetchWithTimeout(url, opts = {}, timeoutMs = 30_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// List all non-trashed Drive files. Calls onBatch(files) after each page.
// shouldCancel() is checked between pages — return true to stop.
async function listAllFiles(onBatch, shouldCancel) {
  if (isDisabled()) return;
  const token = await getAccessToken();
  if (token?.enabled === false) return;
  const headers = { Authorization: `Bearer ${token}` };

  let pageToken = null;
  do {
    if (shouldCancel && shouldCancel()) return;
    const params = new URLSearchParams({
      q: 'trashed=false',
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,webViewLink)',
      pageSize: '1000',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const resp = await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files?${params}`, { headers });
    if (!resp.ok) throw new Error(`Drive files.list failed: ${resp.status} ${await resp.text()}`);
    const data = await resp.json();
    const batch = data.files || [];
    if (batch.length > 0 && onBatch) await onBatch(batch);
    pageToken = data.nextPageToken;
  } while (pageToken);
}

// List top-level folders in My Drive (children of root). Used for the folder picker.
async function listTopLevelFolders() {
  if (isDisabled()) return [];
  const token = await getAccessToken();
  if (token?.enabled === false) return [];
  const headers = { Authorization: `Bearer ${token}` };

  const folders = [];
  let pageToken = null;
  do {
    const params = new URLSearchParams({
      q: "mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false",
      fields: 'nextPageToken,files(id,name,modifiedTime)',
      pageSize: '1000',
      orderBy: 'name',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const resp = await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files?${params}`, { headers });
    if (!resp.ok) throw new Error(`Drive folders.list failed: ${resp.status}`);
    const data = await resp.json();
    for (const f of (data.files || [])) folders.push(f);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return folders;
}

// Given a set of root folder IDs, compute every descendant folder ID.
// folderMap is from buildFolderMap() — maps id → { name, parents[] }.
function computeDescendantSet(rootIds, folderMap) {
  const allowed = new Set(rootIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, folder] of folderMap) {
      if (allowed.has(id)) continue;
      if (folder.parents.some(p => allowed.has(p))) {
        allowed.add(id);
        changed = true;
      }
    }
  }
  return allowed;
}

// Fetch a map of folderId → { name, parents[] } for path resolution.
async function buildFolderMap() {
  if (isDisabled()) return new Map();
  const token = await getAccessToken();
  if (token?.enabled === false) return new Map();
  const headers = { Authorization: `Bearer ${token}` };

  const map = new Map();
  let pageToken = null;
  do {
    const params = new URLSearchParams({
      q: "mimeType='application/vnd.google-apps.folder' and trashed=false",
      fields: 'nextPageToken,files(id,name,parents)',
      pageSize: '1000',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const resp = await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files?${params}`, { headers });
    if (!resp.ok) break;
    const data = await resp.json();
    for (const f of (data.files || [])) map.set(f.id, { name: f.name, parents: f.parents || [] });
    pageToken = data.nextPageToken;
  } while (pageToken);
  return map;
}

// Resolve a list of parent IDs to a path string like "Folder/Subfolder".
function resolveFolderPath(parentIds, folderMap, cache = new Map()) {
  if (!parentIds || parentIds.length === 0) return '';
  function getPath(id) {
    if (cache.has(id)) return cache.get(id);
    const folder = folderMap.get(id);
    if (!folder) { cache.set(id, ''); return ''; }
    const parent = folder.parents.length > 0 ? getPath(folder.parents[0]) : '';
    const full = parent ? `${parent}/${folder.name}` : folder.name;
    cache.set(id, full);
    return full;
  }
  return getPath(parentIds[0]);
}

// Google-native MIME types and their text export formats.
const EXPORT_MAP = {
  'application/vnd.google-apps.document':     'text/plain',
  'application/vnd.google-apps.spreadsheet':  'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
};

// Export a file's text content. Returns null for binary/unsupported types.
async function exportFileText(fileId, mimeType) {
  if (isDisabled()) return null;
  const token = await getAccessToken();
  if (token?.enabled === false) return null;
  const headers = { Authorization: `Bearer ${token}` };

  const exportMime = EXPORT_MAP[mimeType];
  if (exportMime) {
    const resp = await fetchWithTimeout(
      `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=${encodeURIComponent(exportMime)}`,
      { headers }, 60_000
    );
    if (!resp.ok) throw new Error(`Drive export failed: ${resp.status}`);
    return await resp.text();
  }

  if (mimeType === 'application/pdf' ||
      mimeType.startsWith('text/') ||
      mimeType === 'application/json' ||
      mimeType === 'application/xml') {
    const resp = await fetchWithTimeout(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
      { headers }, 60_000
    );
    if (!resp.ok) throw new Error(`Drive download failed: ${resp.status}`);
    if (mimeType === 'application/pdf') {
      return Buffer.from(await resp.arrayBuffer());
    }
    return await resp.text();
  }

  return null; // binary / unsupported
}

function status() {
  if (isDisabled()) {
    return { configured: false, connected: false, enabled: false, reason: DISABLED_REASON };
  }
  const row = db.getGoogleTokens();
  return {
    configured: !!loadClient(),
    connected: !!(row && row.refresh_token),
    scope: row?.scope ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

module.exports = {
  buildAuthUrl, exchangeCode, getAccessToken,
  listAllFiles, buildFolderMap, resolveFolderPath, exportFileText,
  listTopLevelFolders, computeDescendantSet,
  EXPORT_MAP,
  status, isDisabled,
};
