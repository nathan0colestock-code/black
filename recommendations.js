'use strict';

// Picker for proactive artifact recommendations. Surfaces archived
// reference material (things Nathan read, not things he drafted) worth
// revisiting, with a cooldown window so we don't resurface the same file
// repeatedly.

const db = require('./db');

// Primary eligibility: reference material that's been indexed and isn't
// Nathan's own work. We pull from `suggestions.destination = 'gloss_reference'`
// because:
//   - gloss_artifact_done / gloss_artifact_wip are his authored work (exclude)
//   - comms_* are message-like (not the "archived artifact" target)
//   - skip is skip
// If gloss_reference turns out to be too narrow for a given DB we fall back
// to including gloss_artifact_done only when the caller opts in — but by
// default we stick with the spec-compliant 'gloss_reference' only.
const DEFAULT_ELIGIBLE_DESTINATIONS = ['gloss_reference'];

// Fetch eligible candidates.
// opts.destinations — override the destination whitelist (used by the
// "widen" fallback). opts.excludeFileIds — Set of file_ids to skip
// (the cooldown set).
function listEligibleCandidates({
  destinations = DEFAULT_ELIGIBLE_DESTINATIONS,
  excludeFileIds = new Set(),
} = {}) {
  if (!destinations.length) return [];
  const placeholders = destinations.map(() => '?').join(',');
  const rows = db.db.prepare(`
    SELECT f.id AS file_id, f.name, f.drive_path, f.web_view_link,
           f.modified_at, s.summary, s.destination
    FROM files f
    JOIN suggestions s ON s.file_id = f.id
    WHERE f.indexed_at IS NOT NULL
      AND s.destination IN (${placeholders})
    ORDER BY f.modified_at ASC
  `).all(...destinations);
  if (!excludeFileIds.size) return rows;
  return rows.filter(r => !excludeFileIds.has(r.file_id));
}

// file_ids surfaced within the cooldown window (not to resurface).
function getCooldownSet(cooldownDays) {
  const rows = db.db.prepare(`
    SELECT DISTINCT file_id FROM recommendation_log
    WHERE surfaced_at >= datetime('now', ?)
  `).all(`-${cooldownDays} days`);
  return new Set(rows.map(r => r.file_id));
}

function logPick(fileId, reason) {
  const info = db.db.prepare(
    `INSERT INTO recommendation_log(file_id, reason) VALUES (?, ?)`
  ).run(fileId, reason);
  return info.lastInsertRowid;
}

function buildReason(row) {
  if (row.summary && typeof row.summary === 'string' && row.summary.trim()) {
    const trimmed = row.summary.trim();
    return trimmed.length > 240 ? trimmed.slice(0, 237) + '…' : trimmed;
  }
  if (row.modified_at) {
    // modified_at is a unix epoch (seconds). Guard for milliseconds too.
    const ms = row.modified_at > 1e12 ? row.modified_at : row.modified_at * 1000;
    const year = new Date(ms).getUTCFullYear();
    if (Number.isFinite(year)) return `not revisited since ${year}`;
  }
  return 'archived reference worth revisiting';
}

// 80/20 split: 80% of picks biased toward oldest modified_at (stuff that's
// been sitting forgotten), 20% from the recent end (so we don't only
// surface ancient material).
function splitPicks(rows, limit) {
  if (rows.length <= limit) return rows.slice(0);
  const oldestCount = Math.max(1, Math.round(limit * 0.8));
  const recentCount = Math.max(0, limit - oldestCount);
  const oldestPool = rows.slice(0, Math.min(rows.length, Math.max(limit * 3, oldestCount)));
  const recentPool = rows.slice(-Math.min(rows.length, Math.max(limit * 3, recentCount)));
  const picked = [];
  const seen = new Set();
  // Sample oldestCount from the old end (deterministic: take oldest first
  // when the pool is small; random sample otherwise for variety).
  const takeFrom = (pool, n) => {
    const copy = pool.slice(0);
    while (copy.length && picked.length < limit && n > 0) {
      const idx = Math.floor(Math.random() * copy.length);
      const r = copy.splice(idx, 1)[0];
      if (!seen.has(r.file_id)) { picked.push(r); seen.add(r.file_id); n--; }
    }
  };
  takeFrom(oldestPool, oldestCount);
  takeFrom(recentPool, recentCount);
  // Top-up if still short (e.g. overlap between oldest/recent pools).
  if (picked.length < limit) {
    for (const r of rows) {
      if (picked.length >= limit) break;
      if (!seen.has(r.file_id)) { picked.push(r); seen.add(r.file_id); }
    }
  }
  return picked;
}

function pickRecommendations({ limit = 5, cooldownDays = 90 } = {}) {
  const lim = Math.max(1, Math.min(parseInt(limit, 10) || 5, 25));
  const cd  = Math.max(0, parseInt(cooldownDays, 10) ?? 90);
  const excludeFileIds = getCooldownSet(cd);

  let rows = listEligibleCandidates({
    destinations: DEFAULT_ELIGIBLE_DESTINATIONS,
    excludeFileIds,
  });

  // Fallback: if nothing matches the primary filter, widen slightly — but
  // still NEVER include the artifact_* destinations (Nathan's own work).
  // In practice the widen has nothing to add beyond 'gloss_reference' given
  // the destination enum, so this is a no-op placeholder kept for clarity.
  if (rows.length === 0) {
    rows = listEligibleCandidates({
      destinations: DEFAULT_ELIGIBLE_DESTINATIONS,
      excludeFileIds,
    });
  }

  const picks = splitPicks(rows, lim);
  const pickedAt = new Date().toISOString();
  const items = picks.map(row => {
    const reason = buildReason(row);
    logPick(row.file_id, reason);
    return {
      file_id: row.file_id,
      title: row.name,
      drive_path: row.drive_path,
      web_view_link: row.web_view_link,
      summary: row.summary || null,
      reason,
      surfaced_at: pickedAt,
    };
  });

  return { items, picked_at: pickedAt };
}

// Update the most recent recommendation_log row for a file with the given
// action. Returns true if a row was updated.
function recordAction(fileId, action) {
  if (!['opened', 'dismissed'].includes(action)) {
    throw new Error(`invalid action: ${action}`);
  }
  const latest = db.db.prepare(
    `SELECT id FROM recommendation_log WHERE file_id = ? ORDER BY id DESC LIMIT 1`
  ).get(fileId);
  if (!latest) return false;
  db.db.prepare(`UPDATE recommendation_log SET action = ? WHERE id = ?`)
    .run(action, latest.id);
  return true;
}

function getMetrics() {
  const surfaced7d = db.db.prepare(`
    SELECT COUNT(*) AS n FROM recommendation_log
    WHERE surfaced_at >= datetime('now', '-7 days')
  `).get()?.n || 0;
  const openCount = db.db.prepare(`
    SELECT COUNT(*) AS n FROM recommendation_log WHERE action IS NULL
  `).get()?.n || 0;
  return {
    recommendations_surfaced_7d: surfaced7d,
    recommendations_open: openCount,
  };
}

module.exports = {
  pickRecommendations,
  recordAction,
  getMetrics,
  // exported for tests
  _listEligibleCandidates: listEligibleCandidates,
  _getCooldownSet: getCooldownSet,
  DEFAULT_ELIGIBLE_DESTINATIONS,
};
