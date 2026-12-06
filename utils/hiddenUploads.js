/**
 * Uploads a creator hid from feeds (`hiddenFromFeed: true`, utils/hiddenFromFeed.js)
 * do not count on the upload boards.
 *
 * The `video_uploads` / `short_uploads` counts come from the external rollup job
 * (`leaderboard`, `leaderboard-daily`), which counts every published upload,
 * hidden or not. Its rule, checked against `leaderboard-daily` in 2026-12 (937 of
 * 940 creator-days matched):
 *   - `embed-video`: `status: 'published'` with a Hive post (`hive_permlink`),
 *     by `owner`, on the UTC day of `createdAt`; `short` picks the board.
 *   - `videos` (legacy): `status: 'published'`, by `owner`, on the UTC day of
 *     `created`; always a video.
 * So the checker takes the hidden ones back out after reading the rollup. A
 * correction never takes a count below zero.
 *
 * Only `hiddenFromFeed` counts here. An expired Story is still an upload, and
 * HIDE_FROM_FEED_ENABLED=false turns the whole thing off, like every feed filter.
 */
const { getCached } = require('./feedCache');
const { HIDE_FROM_FEED_ENABLED } = require('./hiddenFromFeed');

const DAY = 24 * 60 * 60 * 1000;
// Hiding a video is rare (35 rows in 2026-12) and the boards move once a day, so
// the list is read at most every 15 minutes per process.
const CACHE_MS = 15 * 60 * 1000;
const METRICS = ['video_uploads', 'short_uploads'];

const timeOf = (v) => {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

/** Every hidden upload the rollup counted: [{ user, metric, at }] (at = ms). */
function loadHiddenUploads(db) {
  if (!HIDE_FROM_FEED_ENABLED) return Promise.resolve([]);
  return getCached('leaderboard:hidden-uploads', CACHE_MS, async () => {
    const [embed, legacy] = await Promise.all([
      db.collection('embed-video')
        .find({ hiddenFromFeed: true, status: 'published', hive_permlink: { $nin: [null, ''] } },
          { projection: { _id: 0, owner: 1, short: 1, createdAt: 1 } })
        .toArray(),
      db.collection('videos')
        .find({ hiddenFromFeed: true, status: 'published' }, { projection: { _id: 0, owner: 1, created: 1 } })
        .toArray(),
    ]);
    return [
      ...embed.map((r) => ({ user: r.owner, metric: r.short ? 'short_uploads' : 'video_uploads', at: timeOf(r.createdAt) })),
      ...legacy.map((r) => ({ user: r.owner, metric: 'video_uploads', at: timeOf(r.created) })),
    ].filter((h) => h.user && h.at !== null);
  }, []);
}

/**
 * Map<user, { video_uploads, short_uploads }> of hidden uploads inside
 * [fromMs, toMs). A null bound is open.
 */
function hiddenCounts(hidden, fromMs = null, toMs = null) {
  const out = new Map();
  for (const h of hidden) {
    if (fromMs !== null && h.at < fromMs) continue;
    if (toMs !== null && h.at >= toMs) continue;
    if (!out.has(h.user)) out.set(h.user, { video_uploads: 0, short_uploads: 0 });
    out.get(h.user)[h.metric] += 1;
  }
  return out;
}

/** `row` with the hidden counts taken off its upload metrics (a copy when it changes). */
function subtractHidden(row, counts) {
  const c = counts.get(row.user);
  if (!c) return row;
  const out = { ...row };
  for (const m of METRICS) if (c[m]) out[m] = Math.max(0, (Number(out[m]) || 0) - c[m]);
  return out;
}

/**
 * Rollup rows for one window, without hidden uploads. A row's `from` / `to` are
 * the first and last UTC day the window covers (`from` null = all time).
 */
function withoutHiddenUploads(rows, hidden) {
  if (!hidden.length || !rows.length) return rows;
  const byBounds = new Map();
  return rows.map((row) => {
    const key = `${row.from || ''}|${row.to || ''}`;
    if (!byBounds.has(key)) {
      const to = timeOf(row.to);
      byBounds.set(key, hiddenCounts(hidden, timeOf(row.from), to === null ? null : to + DAY));
    }
    return subtractHidden(row, byBounds.get(key));
  });
}

module.exports = { loadHiddenUploads, hiddenCounts, subtractHidden, withoutHiddenUploads };
