/**
 * Leaderboard — read-only API over the `leaderboard` collection.
 *
 * The collection is maintained by an external rollup job that keeps one doc per
 * (window, user) with all five metrics on it. `leaderboard-daily` is that job's
 * internal source of truth and is deliberately NOT read here.
 *
 *   GET /leaderboard          → one ranked board (window + metric)
 *   GET /leaderboard/summary  → the top N of every metric for a window, in one call
 *   GET /leaderboard/user/:username → a user's stat line + rank per metric
 *
 * A user with no activity in a rolling window has NO row for that window (the
 * rollup deletes them), so "absent" is read as zero everywhere below.
 *
 * Two more metrics come from 3Speak Points, not from the rollup (owner
 * 2026-12-02): `points_balance` (what an account holds now, the same in every
 * window) and `points_earned` (points earned inside the window, from the points
 * ledger). /leaderboard and /leaderboard/user/:username serve them; the summary,
 * the topic boards and the profile badges do not.
 */
const express = require('express');
const { hiddenListSync } = require('../utils/hiddenCreators');
const { LEADERBOARD_EXCLUDED_USERS } = require('../utils/config');

// Site-wide hidden creators PLUS the leaderboard-only exclusions (bots/spam gaming
// the boards). Used at every ranking site so an excluded account never places.
const excludedCreators = () => [...hiddenListSync(), ...LEADERBOARD_EXCLUDED_USERS];
const router = express.Router();
const { getDb } = require('../utils/db');
const { expandTag } = require('../utils/interestTags');
const { getCached } = require('../utils/feedCache');
const { loadHiddenUploads, withoutHiddenUploads } = require('../utils/hiddenUploads');
const { LEADERBOARD_CACHE_MS } = require('../utils/config');

const COLLECTION = 'leaderboard';

const WINDOWS = ['7d', '30d', '365d', 'all'];
const METRICS = [
  'video_uploads',
  'short_uploads',
  'video_watch_secs',
  'short_watch_secs',
  'tags_given',
  // Livestream + boosts (rollup writes these; read 0 until the stream service
  // calls the checker's /stream-stats/* endpoints). Each (window, metric) pair
  // is indexed on the leaderboard collection, so sorting by any of these is an
  // index scan just like the video metrics.
  'streams',
  'stream_secs',
  'stream_peak_viewers',
  'stream_viewers',
  'boosts_received',
  'boost_amount_received',
  'boosts_given',
  'boost_amount_given',
  // 24h stories: stories posted, and the longest run of consecutive UTC days with
  // one inside the window. Written by the external rollup job (handoff:
  // /home/dockeruser/story-leaderboard-rollup-handoff.md); read 0 until it does.
  'story_uploads',
  'story_streak',
];

// Watch-duration tracking only started on this date, so for the 30d/365d/all
// windows the two *_watch_secs metrics cover a shorter period than the window
// name implies. Uploads and tags_given are full-history. Surfaced in every
// response so the UI can label the board instead of looking broken.
const WATCH_TRACKED_SINCE = '2026-07-06';

const HIVE_RE = /^[a-z][a-z0-9.-]{2,15}$/;

function parseWindow(v) {
  return WINDOWS.includes(v) ? v : '7d';
}
function parseMetric(v) {
  return METRICS.includes(v) || POINTS_METRICS.includes(v) ? v : 'video_uploads';
}
function parseLimit(v, def, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(n, max);
}

const WINDOW_DAYS = { '7d': 7, '30d': 30, '365d': 365 };
const TRACKED_SINCE_MS = Date.parse(`${WATCH_TRACKED_SINCE}T00:00:00.000Z`);

// Watch metrics are only meaningful back to WATCH_TRACKED_SINCE; say so per board.
//
// A window is "partial" only while it actually reaches back PAST the day watch
// tracking started, which stops being true as the calendar moves: 30d covered
// itself from 2026-08-05, 365d does on 2027-07-06. So this is measured against
// the window's real start date rather than listed per window — the old
// `window !== '7d'` was true forever and kept telling people the 30d board was
// short of data long after it wasn't.
//
// `from` is the window start the aggregator stored on the row; without one
// (routes that answer before reading a row) it falls back to today minus the
// window length. All-time always predates tracking.
// A `from` that is missing or not a date reads as "today minus the window length".
function watchPartial(window, from = null) {
  if (window === 'all') return true;
  const stored = from ? Date.parse(from) : NaN;
  const startMs = Number.isFinite(stored) ? stored : Date.now() - (WINDOW_DAYS[window] || 0) * 86400000;
  return Number.isFinite(startMs) ? startMs < TRACKED_SINCE_MS : true;
}

function metaFor(window, metric, from = null) {
  return {
    watch_tracked_since: WATCH_TRACKED_SINCE,
    partial_watch_data: metric.endsWith('_watch_secs') ? watchPartial(window, from) : false,
  };
}

function projection() {
  const p = { _id: 0, user: 1, window: 1, from: 1, to: 1, updated_at: 1 };
  for (const m of METRICS) p[m] = 1;
  return p;
}

// The rollup omits inactive users rather than zeroing them, so any metric the
// doc doesn't carry is genuinely zero.
function normalize(doc) {
  const out = { user: doc.user };
  for (const m of METRICS) out[m] = doc[m] || 0;
  return out;
}

/**
 * Every row for one window, cached.
 *
 * Mongo is not in this datacentre: the round trip costs 110-390ms, so these routes
 * were paying 2 of them each and /leaderboard/badges paid up to THIRTY TWO (four
 * windows x eight metrics, each an unbatched countDocuments in a nested loop).
 *
 * The boards are a precomputed rollup -- every row carries its own from/to/updated_at
 * -- so nothing here is live data, and 13,783 rows across all four windows is ~4.8MB.
 * Caching the window and doing the ranking in memory turns all of it into zero round
 * trips. Same idea as the topicsCache already in this file, just for the main boards.
 *
 * Uploads hidden from feeds are taken off `video_uploads` / `short_uploads` before
 * caching (utils/hiddenUploads.js): the rollup counts them, the boards must not.
 *
 * ⚠️ Rows are otherwise cached UNFILTERED. `excludedCreators()` reads a live hidden-creators
 * list that can change between requests, so the exclusion is applied per request,
 * never baked into the cache.
 */
function loadWindow(db, window) {
  return getCached(`leaderboard:${window}`, LEADERBOARD_CACHE_MS, async () => {
    const [rows, hidden] = await Promise.all([
      db.collection(COLLECTION).find({ window }, { projection: projection() }).toArray(),
      loadHiddenUploads(db),
    ]);
    // The rollup counts uploads hidden from feeds; the upload boards do not.
    return withoutHiddenUploads(rows, hidden);
  }, []);
}

// Mongo's `{ [metric]: -1, user: 1 }`, reproduced exactly. Hive account names are
// ASCII (`[a-z][a-z0-9.-]{2,15}`), so JS string order and Mongo's binary collation
// agree; the byte-identical route comparison checks that rather than trusting it.
const byMetric = (metric) => (a, b) => (
  (b[metric] || 0) - (a[metric] || 0)
  || (String(a.user) < String(b.user) ? -1 : String(a.user) > String(b.user) ? 1 : 0)
);

/** Rows with a non-zero metric, minus currently-excluded creators, ranked. */
function rankedBoard(rows, metric) {
  const excluded = new Set(excludedCreators());
  return rows
    .filter((d) => (d[metric] || 0) > 0 && !excluded.has(d.user))
    .sort(byMetric(metric));
}

// How many users are strictly ahead on this metric. Exclusion-filtered like the
// board itself (rankedBoard): a hidden / excluded account must not push anyone
// down, or a creator listed #1 on /leaderboard reads #2 on their own stats,
// recap and profile badges (seen 2026-10-30: @vynith on Stories).
const aheadOf = (rows, metric, value) => {
  const excluded = new Set(excludedCreators());
  return rows.reduce((n, d) => n + ((d[metric] || 0) > value && !excluded.has(d.user) ? 1 : 0), 0);
};

// ── 3Speak Points boards ──────────────────────────────────────────────────
const POINTS_METRICS = ['points_balance', 'points_earned'];
// Each list is built at most every 5 minutes per process, then paged in memory.
const POINTS_CACHE_MS = 5 * 60 * 1000;
// Ledger kinds that are not earning: points spent, given back, expired, sent
// between accounts, paid out of a held shop order (a creator's delivered
// request, a won bounty), prediction winnings (other viewers' stakes) and 3SP
// that came in from outside 3Speak (`magi`: bought on a DEX pool, sent from an
// own Magi wallet, taken out of a pool; services/points/outside.js).
// Every other kind (watching, streaming, uploads, quests, awards...) counts.
// The welcome grant and the airdrop are not ledger rows at all.
const NOT_EARNED_KINDS = ['spend', 'refund', 'expire', 'transfer', 'payout', 'prediction', 'magi'];
// The platform's own accounts never place (they mint, log and receive shop points).
const POINTS_PLATFORM_ACCOUNTS = ['threespeak', 'threespeak-pro', 'mantequilla-soft'];
function pointsPlatformAccounts() {
  const fromEnv = ['POINTS_MINTER_ACCOUNT', 'POINTS_LOG_ACCOUNT', 'BOOST_PLATFORM_ACCOUNT']
    .map((k) => String(process.env[k] || '').trim().toLowerCase());
  return new Set([...POINTS_PLATFORM_ACCOUNTS, ...fromEnv].filter(Boolean));
}

/** { rows: [{ user, balance }], at } of every account holding points. */
function loadPointsBalances(db) {
  return getCached('leaderboard:points:balance', POINTS_CACHE_MS, async () => ({
    at: new Date().toISOString(),
    rows: (await db.collection('points')
      .find({ balance: { $gt: 0 } }, { projection: { _id: 0, user: 1, balance: 1 } })
      .toArray())
      .filter((d) => HIVE_RE.test(d.user))
      .map((d) => ({ user: d.user, n: Math.floor(d.balance) })),
  }), { at: null, rows: [] });
}

/** { rows: [{ user, n }], from, at }: points earned inside the window. */
function loadPointsEarned(db, window) {
  return getCached(`leaderboard:points:earned:${window}`, POINTS_CACHE_MS, async () => {
    const from = window === 'all' ? null : new Date(Date.now() - WINDOW_DAYS[window] * 86400000);
    const docs = await db.collection('points-ledger').aggregate([
      { $match: { delta: { $gt: 0 }, kind: { $nin: NOT_EARNED_KINDS }, ...(from ? { at: { $gte: from } } : {}) } },
      { $group: { _id: '$user', n: { $sum: '$delta' } } },
    ]).toArray();
    return {
      from: from ? from.toISOString() : null,
      at: new Date().toISOString(),
      rows: docs.filter((d) => HIVE_RE.test(d._id)).map((d) => ({ user: d._id, n: Math.floor(d.n) })),
    };
  }, { from: null, at: null, rows: [] });
}

/**
 * One row per account with both points metrics for this window, without the
 * platform accounts (excluded creators are left out per request, rankedBoard).
 * { rows, from, to, updated_at } like a rollup window.
 */
async function loadPointsWindow(db, window) {
  const [balances, earned] = await Promise.all([loadPointsBalances(db), loadPointsEarned(db, window)]);
  const platform = pointsPlatformAccounts();
  const byUser = new Map();
  const rowOf = (user) => {
    if (!byUser.has(user)) byUser.set(user, { user, points_balance: 0, points_earned: 0 });
    return byUser.get(user);
  };
  for (const b of balances.rows) if (!platform.has(b.user)) rowOf(b.user).points_balance = b.n;
  for (const e of earned.rows) if (!platform.has(e.user)) rowOf(e.user).points_earned = e.n;
  return {
    rows: [...byUser.values()],
    from: earned.from,
    to: earned.at || balances.at,
    updated_at: [balances.at, earned.at].filter(Boolean).sort().pop() || null,
  };
}

const normalizePoints = (doc) => ({ user: doc.user, points_balance: doc.points_balance || 0, points_earned: doc.points_earned || 0 });

/**
 * GET /leaderboard?window=7d&metric=video_uploads&limit=50&page=1
 *
 * One ranked board. Rows with a zero value for the sorted metric are excluded —
 * otherwise the tail of every board is padded with users who did none of it.
 * Each row still carries all five metrics so the UI can show a full stat line.
 */
router.get('/leaderboard', async (req, res) => {
  try {
    const window = parseWindow(req.query.window);
    const metric = parseMetric(req.query.metric);
    const limit = parseLimit(req.query.limit, 50, 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    const db = getDb();
    if (POINTS_METRICS.includes(metric)) {
      const pts = await loadPointsWindow(db, window);
      const ranked = rankedBoard(pts.rows, metric);
      const docs = ranked.slice(skip, skip + limit);
      return res.json({
        success: true,
        window,
        metric,
        page,
        limit,
        total: ranked.length,
        has_more: skip + docs.length < ranked.length,
        // The balance is what each account holds now, whatever the window.
        from: metric === 'points_earned' ? pts.from : null,
        to: pts.to,
        updated_at: pts.updated_at,
        ...metaFor(window, metric),
        entries: docs.map((d, i) => ({ rank: skip + i + 1, ...normalizePoints(d) })),
      });
    }
    const ranked = rankedBoard(await loadWindow(db, window), metric);
    const total = ranked.length;
    const docs = ranked.slice(skip, skip + limit);

    const first = docs[0] || null;
    res.json({
      success: true,
      window,
      metric,
      page,
      limit,
      total,
      has_more: skip + docs.length < total,
      from: first ? first.from : null,
      to: first ? first.to : null,
      updated_at: first ? first.updated_at : null,
      ...metaFor(window, metric, first ? first.from : null),
      entries: docs.map((d, i) => ({ rank: skip + i + 1, ...normalize(d) })),
    });
  } catch (err) {
    console.error('leaderboard error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load leaderboard' });
  }
});

/**
 * GET /leaderboard/summary?window=7d&limit=10
 *
 * Top N of every metric for one window, so the page can render all five boards
 * without five round-trips.
 */
router.get('/leaderboard/summary', async (req, res) => {
  try {
    const window = parseWindow(req.query.window);
    const limit = parseLimit(req.query.limit, 10, 50);

    const db = getDb();
    const rows = await loadWindow(db, window);

    let firstRow = null;   // a raw row: normalize() keeps only user + metrics
    const boards = METRICS.map((metric) => {
      const docs = rankedBoard(rows, metric).slice(0, limit);
      if (!firstRow && docs[0]) firstRow = docs[0];
      return [metric, {
        metric,
        ...metaFor(window, metric, docs[0] ? docs[0].from : null),
        entries: docs.map((d, i) => ({ rank: i + 1, ...normalize(d) })),
      }];
    });

    res.json({
      success: true,
      window,
      limit,
      watch_tracked_since: WATCH_TRACKED_SINCE,
      updated_at: firstRow ? (firstRow.updated_at ?? null) : null,
      boards: Object.fromEntries(boards),
    });
  } catch (err) {
    console.error('leaderboard summary error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load leaderboard summary' });
  }
});

/**
 * GET /leaderboard/user/:username?window=all
 *
 * A single creator's stat line plus their rank on each metric. Rank is derived
 * (count of users strictly ahead + 1) rather than stored. A user with no row for
 * the window is reported as all-zero with null ranks, not a 404 — absence from a
 * rolling window just means "no activity", which the caller shouldn't have to
 * special-case.
 */
router.get('/leaderboard/user/:username', async (req, res) => {
  try {
    const username = String(req.params.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) {
      return res.status(400).json({ success: false, error: 'Invalid username' });
    }
    const window = parseWindow(req.query.window);

    const db = getDb();
    const rows = await loadWindow(db, window);
    const doc = rows.find((d) => d.user === username) || null;

    // The points metrics ride along (their own lists); trouble there leaves them
    // at zero with no rank instead of failing the whole stat line.
    const ptsRows = await loadPointsWindow(db, window).then((p) => p.rows).catch(() => []);
    const ptsDoc = ptsRows.find((d) => d.user === username) || { user: username };
    const ptsStats = normalizePoints(ptsDoc);
    const ptsRanks = POINTS_METRICS.map((metric) => {
      const value = ptsStats[metric];
      return [metric, value > 0 && !excludedCreators().includes(username) && !pointsPlatformAccounts().has(username)
        ? aheadOf(ptsRows, metric, value) + 1 : null];
    });
    delete ptsStats.user;

    if (!doc) {
      const zero = Object.fromEntries(METRICS.map(m => [m, 0]));
      return res.json({
        success: true,
        window,
        found: false,
        watch_tracked_since: WATCH_TRACKED_SINCE,
        stats: { user: username, ...zero, ...ptsStats },
        ranks: { ...Object.fromEntries(METRICS.map(m => [m, null])), ...Object.fromEntries(ptsRanks) },
      });
    }

    const ranks = [...METRICS.map((metric) => {
      const value = doc[metric] || 0;
      if (value <= 0) return [metric, null];
      return [metric, aheadOf(rows, metric, value) + 1];
    }), ...ptsRanks];

    res.json({
      success: true,
      window,
      found: true,
      watch_tracked_since: WATCH_TRACKED_SINCE,
      from: doc.from,
      to: doc.to,
      updated_at: doc.updated_at,
      stats: { ...normalize(doc), ...ptsStats },
      ranks: Object.fromEntries(ranks),
    });
  } catch (err) {
    console.error('leaderboard user error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load user leaderboard stats' });
  }
});

/**
 * Per-topic boards, from the separate `leaderboard-topics-v2` collection: one doc
 * per (window, topic, user) with just two metrics. Topics bucket by the video's
 * UPLOAD date (not the date it was tagged), so a back-catalogue video tagged
 * today counts toward the day it was actually published.
 *
 *   GET /leaderboard/topics                                → the topic list
 *   GET /leaderboard/topic?topic=&window=&metric=&limit=&page=  → one topic board
 */
// v2 topic boards: built from the v2 tag taxonomy (7 categories + 27 topics,
// plus the viewer-only `vlog`) and covering the back catalogue, not just recent
// uploads. `leaderboard-topic-daily-v2` is the rollup job's own per-day source
// and is deliberately NOT read here — same arrangement as `leaderboard-daily`.
const TOPICS_COLLECTION = 'leaderboard-topics-v2';
// Videos and shorts are tracked separately; `uploads`/`watch_secs` are the
// combined totals kept alongside them, so "top gaming creator overall" is still
// one sort. Every one of the six has a (window, topic, metric) index.
const TOPIC_METRICS = [
  'uploads', 'video_uploads', 'short_uploads',
  'watch_secs', 'video_watch_secs', 'short_watch_secs',
];
const TOPIC_RE = /^[a-z0-9-]{2,32}$/;
const TOPICS_TTL_MS = 10 * 60 * 1000;
let topicsCache = null;

function topicProjection() {
  const p = { _id: 0, user: 1, topic: 1, window: 1, from: 1, to: 1, updated_at: 1 };
  for (const m of TOPIC_METRICS) p[m] = 1;
  return p;
}

router.get('/leaderboard/topics', async (req, res) => {
  try {
    if (topicsCache && topicsCache.expires > Date.now()) {
      return res.json({ success: true, topics: topicsCache.topics, cached: true });
    }
    const db = getDb();
    const topics = (await db.collection(TOPICS_COLLECTION).distinct('topic')).sort();
    topicsCache = { topics, expires: Date.now() + TOPICS_TTL_MS };
    res.json({ success: true, topics });
  } catch (err) {
    console.error('leaderboard topics error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load topics' });
  }
});

router.get('/leaderboard/topic', async (req, res) => {
  try {
    const topic = String(req.query.topic || '').toLowerCase();
    if (!TOPIC_RE.test(topic)) {
      return res.status(400).json({ success: false, error: 'Invalid topic' });
    }
    const window = parseWindow(req.query.window);
    const metric = TOPIC_METRICS.includes(req.query.metric) ? req.query.metric : TOPIC_METRICS[0];
    const limit = parseLimit(req.query.limit, 50, 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    const db = getDb();
    const col = db.collection(TOPICS_COLLECTION);

    // A CATEGORY rolls up: its own board plus every topic beneath it (selecting
    // "Tech & Science" must cover technology + education + science + programming,
    // as well as videos tagged with the bare category). Plain topics keep the
    // simple indexed path below.
    const bucket = expandTag(topic);
    const rolledUp = bucket.length > 1;

    let docs;
    let total;

    if (rolledUp) {
      // Per-topic rows must be summed per creator, so this can't use the plain
      // (window, topic, metric) index path — group first, then rank.
      //
      // ⚠️ Approximate by construction: `leaderboard-topics-v2` is pre-aggregated
      // per topic, so a video tagged with TWO topics of the same category (e.g.
      // technology + education) contributes to both rows and is counted twice
      // here. De-duplicating would need per-video tags, which this collection
      // doesn't carry — hence `approx: true` in the response.
      const sums = Object.fromEntries(TOPIC_METRICS.map((m) => [m, { $sum: `$${m}` }]));
      const base = [
        { $match: { window, topic: { $in: bucket }, user: { $nin: excludedCreators() } } },
        {
          $group: {
            _id: '$user',
            ...sums,
            from: { $min: '$from' },
            to: { $max: '$to' },
            updated_at: { $max: '$updated_at' },
          },
        },
        { $match: { [metric]: { $gt: 0 } } },
        { $sort: { [metric]: -1, _id: 1 } },
      ];
      const [rows, counted] = await Promise.all([
        col.aggregate([...base, { $skip: skip }, { $limit: limit }]).toArray(),
        col.aggregate([...base, { $count: 'n' }]).toArray(),
      ]);
      docs = rows.map((r) => ({ ...r, user: r._id }));
      total = counted[0]?.n || 0;
    } else {
      const filter = { window, topic, [metric]: { $gt: 0 }, user: { $nin: excludedCreators() } };
      // Served by the (window, topic, metric) index.
      [docs, total] = await Promise.all([
        col.find(filter, { projection: topicProjection() })
          .sort({ [metric]: -1, user: 1 })
          .skip(skip)
          .limit(limit)
          .toArray(),
        col.countDocuments(filter),
      ]);
    }

    // Same caveat and rule as the main board: watch-time only exists from the
    // tracking start date, so a watch board is partial only while its window
    // still reaches back past that date.
    const first = docs[0] || null;
    const partial = metric.endsWith('watch_secs') && watchPartial(window, first ? first.from : null);
    res.json({
      success: true,
      window,
      topic,
      metric,
      page,
      limit,
      total,
      has_more: skip + docs.length < total,
      from: first ? first.from : null,
      to: first ? first.to : null,
      updated_at: first ? first.updated_at : null,
      watch_tracked_since: WATCH_TRACKED_SINCE,
      partial_watch_data: partial,
      rolled_up: rolledUp,        // category board = itself + its topics
      rolled_up_topics: rolledUp ? bucket : null,
      approx: rolledUp,           // see the double-count caveat above
      entries: docs.map((d, i) => ({
        rank: skip + i + 1,
        user: d.user,
        ...Object.fromEntries(TOPIC_METRICS.map(m => [m, d[m] || 0])),
      })),
    });
  } catch (err) {
    console.error('leaderboard topic error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load topic leaderboard' });
  }
});

/**
 * GET /leaderboard/badges/:username
 *
 * Profile badges ("Top 10 video creator") derived from the same ranks. For each
 * metric we take the user's BEST standing across all four windows and emit a
 * badge if it lands inside a tier. Ties on tier are broken toward the longer
 * window, so an all-time Top 10 outranks a 7-day Top 10.
 *
 * Hit on every profile view, so results are cached briefly — the underlying
 * rollup only moves once a day.
 */
const TIERS = [
  { tier: 'top1', label: '#1', max: 1 },
  { tier: 'top3', label: 'Top 3', max: 3 },
  { tier: 'top10', label: 'Top 10', max: 10 },
  { tier: 'top50', label: 'Top 50', max: 50 },
  { tier: 'top100', label: 'Top 100', max: 100 },
];
// Longest window first: the tie-break preference when two windows earn the same tier.
const WINDOWS_BY_PRESTIGE = ['all', '365d', '30d', '7d'];
const BADGE_TTL_MS = 5 * 60 * 1000;
const badgeCache = new Map();

function tierFor(rank) {
  return TIERS.find(t => rank <= t.max) || null;
}

router.get('/leaderboard/badges/:username', async (req, res) => {
  try {
    const username = String(req.params.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) {
      return res.status(400).json({ success: false, error: 'Invalid username' });
    }

    const cached = badgeCache.get(username);
    if (cached && cached.expires > Date.now()) {
      return res.json({ ...cached.payload, cached: true });
    }

    const db = getDb();
    // All four windows at once. Every countDocuments below then becomes an in-memory
    // pass, which is what removes the 32 sequential round trips.
    const windows = await Promise.all(WINDOWS.map((w) => loadWindow(db, w)));
    const rowsByWindow = new Map(WINDOWS.map((w, i) => [w, windows[i]]));
    const byWindow = new Map();
    for (const w of WINDOWS) {
      const mine = (rowsByWindow.get(w) || []).find((d) => d.user === username);
      if (mine) byWindow.set(w, mine);
    }

    // best[metric] = the strongest tier this user holds on that metric, across windows.
    const best = new Map();
    for (const window of WINDOWS_BY_PRESTIGE) {
      const doc = byWindow.get(window);
      if (!doc) continue; // no activity in that window at all
      for (const metric of METRICS) {
        const value = doc[metric] || 0;
        if (value <= 0) continue;
        const rank = aheadOf(rowsByWindow.get(window) || [], metric, value) + 1;
        const tier = tierFor(rank);
        if (!tier) continue;
        const current = best.get(metric);
        // Strictly better rank wins; equal ranks keep the earlier (longer) window.
        if (!current || rank < current.rank) {
          best.set(metric, {
            metric,
            window,
            rank,
            value,
            tier: tier.tier,
            tier_label: tier.label,
          });
        }
      }
    }

    const badges = METRICS
      .map(m => best.get(m))
      .filter(Boolean)
      .sort((a, b) => a.rank - b.rank);

    const payload = {
      success: true,
      username,
      watch_tracked_since: WATCH_TRACKED_SINCE,
      badges,
    };
    badgeCache.set(username, { payload, expires: Date.now() + BADGE_TTL_MS });
    res.json(payload);
  } catch (err) {
    console.error('leaderboard badges error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load leaderboard badges' });
  }
});

module.exports = router;
