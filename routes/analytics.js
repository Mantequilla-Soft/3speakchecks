/**
 * Creator analytics — YouTube-Studio-style stats for a user's OWN videos, built
 * from the watch-duration tracking (view-durations / view-heatmaps written by the
 * snapievideoplayer backend) joined with Hive votes/comments + GeoLite2 geo.
 *
 * Owner-scoped by `username`; the frontend only shows this on your own profile.
 * Every route built from 3Speak's own records (watch and listen sessions, ad
 * payouts) is only for that account, or the PRIVATE_READS_ADMINS accounts, by
 * their session vouch (utils/privateReads.js, PRIVATE_READS_PROOF). follows and
 * hive-year stay open: they only read Hive's public record (HafSQL).
 *
 *   GET /analytics/overview       → totals + metrics + best-performing videos
 *   GET /analytics/timeseries     → daily watch-time / views for a trend chart
 *   GET /analytics/video          → per-video detail (retention + most-replayed)
 *   GET /analytics/demographics   → country + device/browser + time-of-day
 *   GET /analytics/has-data       → does a video have any records (gates the Stats button)
 *
 * Common query params: days (7|28|90|365|0=all),
 * content (all|videos|shorts|streams|audio|podcasts).
 *
 * Audio and podcasts are LISTENING sessions (listen-durations, written by
 * routes/audioListen.js), read through the same pipelines: LISTEN_NORM renames
 * their fields to the watch-log names (id -> permlink, listenedPct -> watchedPct,
 * duration -> videoDuration). Podcasts = the creator's embed-audio uploads with
 * category 'podcast'; audio = the rest of their uploads. Streams = the recordings
 * of their live streams (embed-video stamped is_openpod_stream, or the recorder's
 * stream-<room> filename), watched like any video.
 *
 * PRIVACY (2026-07-14): the player stores no viewer IP and no persistent per-browser
 * id. `country` is resolved on ingest and the IP discarded, so everything here is an
 * aggregate over watch SESSIONS — no viewer is identifiable and no one is tracked
 * across visits. Consequences, on purpose:
 *   • "viewers" counts sessions, not people (a reload is a new session);
 *   • new-vs-returning is gone — it is not derivable without cross-visit tracking;
 *   • country buckets below MIN_COUNTRY_VIEWERS are suppressed (anti singling-out).
 * geoip is still imported: it geolocates pre-migration rows that carry a raw `ip`.
 */
const express = require('express');
const router = express.Router();
const geoip = require('geoip-lite');
const { getDb } = require('../utils/db');
const { hiveRpcBatch } = require('../utils/hive');
const { requirePrivateRead } = require('../utils/privateReads');

// The account's own stats: its session vouch, or an admin's (utils/privateReads.js).
const ownStats = requirePrivateRead((req) => req.query.username, { admins: true });

const HIVE_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const ID_RE = /^[a-z0-9._-]+$/i;
const WATCH_LOG = process.env.WATCH_LOG_COLLECTION || 'view-durations';
const WATCH_HEATMAP = process.env.WATCH_HEATMAP_COLLECTION || 'view-heatmaps';
const LISTEN_LOG = 'listen-durations';
const LISTEN_HEATMAP = 'listen-heatmaps';
const AUDIO_CONTENT = new Set(['audio', 'podcasts']);
// A listen-durations row in the watch log's field names.
const LISTEN_NORM = [{ $addFields: { permlink: '$id', watchedPct: '$listenedPct', videoDuration: '$duration' } }];
const STREAM_MATCH = { $or: [{ is_openpod_stream: true }, { originalFilename: { $regex: '^stream-' } }] };

// Watched seconds: prefer contentSeconds (speed-correct); fall back to
// watchedSeconds for rows written before that field existed.
const WATCH_SEC = { $ifNull: ['$contentSeconds', { $ifNull: ['$watchedSeconds', 0] }] };

// The distinct-viewer key.
//
// As of 2026-07-14 we store no viewer IP and no persistent per-browser id — a row
// is identified only by its `sid` (one watch session). So "viewers" now counts
// WATCH SESSIONS, not distinct humans: the same person watching twice, or simply
// reloading the page, counts twice. That is the deliberate cost of not tracking
// people across visits, and the API/UI name the field `sessions` accordingly.
//
// The $ifNull chain is the transition bridge: rows written by an older player
// build (or by a player process not yet restarted) may still carry `viewerId`/`ip`,
// and those keep de-duplicating the old way until they age out.
const VIEWER_KEY = { $ifNull: ['$viewerId', { $ifNull: ['$ip', '$sid'] }] };

// A country bucket this small is a singling-out risk, not a statistic: "1 view from
// Liechtenstein" on a video shared with one person names that person. Buckets below
// the threshold are hidden and counted as unlocated instead.
const MIN_COUNTRY_VIEWERS = Math.max(1, parseInt(process.env.ANALYTICS_MIN_COUNTRY_VIEWERS, 10) || 5);

const ALLOWED_DAYS = new Set([7, 28, 90, 365]);
function parseDays(req) {
  const d = parseInt(req.query.days, 10);
  return ALLOWED_DAYS.has(d) ? d : 0; // 0 = all time
}
function cutoffDate(days) {
  return days > 0 ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;
}
function dateMatch(days) {
  const c = cutoffDate(days);
  return c ? { updatedAt: { $gt: c } } : {};
}

// Videos vs Shorts filter → a match fragment on permlink (shorts live in
// embed-video with short:true).
async function contentMatch(db, username, content) {
  if (content === 'streams') {
    const vods = await db.collection('embed-video')
      .find({ owner: username, ...STREAM_MATCH }, { projection: { permlink: 1 } }).toArray();
    return { permlink: { $in: vods.map((v) => v.permlink) } };
  }
  if (content !== 'videos' && content !== 'shorts') return {};
  const shorts = await db.collection('embed-video')
    .find({ owner: username, short: true }, { projection: { permlink: 1 } }).toArray();
  const set = shorts.map((s) => s.permlink);
  if (content === 'shorts') return { permlink: { $in: set } };
  return { permlink: { $nin: set } }; // videos = everything that isn't a short
}

// Where a content filter's sessions live: { coll, match, norm, audio }. `match`
// already holds the owner; `norm` goes right after the $match of every pipeline.
async function contentScope(db, username, content) {
  if (AUDIO_CONTENT.has(content)) {
    const pods = await db.collection('embed-audio')
      .find({ owner: username, category: 'podcast' }, { projection: { permlink: 1 } }).toArray();
    const set = pods.map((p) => p.permlink);
    return {
      coll: LISTEN_LOG, audio: true, norm: LISTEN_NORM,
      match: { owner: username, kind: 'audio', id: content === 'podcasts' ? { $in: set } : { $nin: set } },
    };
  }
  return { coll: WATCH_LOG, audio: false, norm: [], match: { owner: username, ...(await contentMatch(db, username, content)) } };
}

// First few words of a post body (stripped of markdown/HTML/URLs) — used as a
// title for shorts, which usually have no title (just a description).
function bodySnippet(body, maxWords = 8) {
  if (!body) return '';
  const t = String(body)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')     // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')   // links → text
    .replace(/<[^>]+>/g, ' ')                  // html
    .replace(/https?:\/\/\S+/g, ' ')           // urls
    .replace(/[#*_>`~|-]+/g, ' ')              // markdown symbols
    .replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const parts = t.split(' ');
  return parts.slice(0, maxWords).join(' ') + (parts.length > maxWords ? '…' : '');
}

function parseUA(ua) {
  ua = String(ua || '');
  let device = 'Desktop';
  if (/iPad|Tablet/i.test(ua)) device = 'Tablet';
  else if (/Mobile|Android|iPhone|iPod/i.test(ua)) device = 'Mobile';
  else if (/\bTV\b|SmartTV|AppleTV/i.test(ua)) device = 'TV';
  let browser = 'Other';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';
  else if (/bot|crawl|spider|node/i.test(ua)) browser = 'Other';
  return { device, browser };
}

// Aggregate per-video watch stats for an owner, scoped by an extra match (date +
// content filters).
async function watchStatsByVideo(db, scope, extra = {}) {
  return db.collection(scope.coll).aggregate([
    { $match: { ...scope.match, ...extra } },
    ...scope.norm,
    { $group: {
      _id: '$permlink',
      sessions: { $sum: 1 },
      viewers: { $addToSet: VIEWER_KEY },
      watchSeconds: { $sum: WATCH_SEC },
      avgPct: { $avg: '$watchedPct' },
      avgRate: { $avg: '$avgRate' },
      duration: { $max: '$videoDuration' },
      lastWatched: { $max: '$updatedAt' },
    } },
    { $project: {
      _id: 0, permlink: '$_id', sessions: 1,
      viewers: { $size: '$viewers' },
      watchSeconds: { $round: ['$watchSeconds', 0] },
      avgPct: { $round: [{ $ifNull: ['$avgPct', 0] }, 1] },
      avgRate: { $round: [{ $ifNull: ['$avgRate', 1] }, 2] },
      duration: 1, lastWatched: 1,
    } },
    { $sort: { watchSeconds: -1 } },
  ]).toArray();
}

async function resolveVideoMeta(db, username, permlinks) {
  const [embeds, legacy] = await Promise.all([
    db.collection('embed-video').find(
      { owner: username, permlink: { $in: permlinks } },
      { projection: { permlink: 1, hive_author: 1, hive_permlink: 1, hive_title: 1, hive_body: 1, embed_url: 1, originalFilename: 1, thumbnail_url: 1, duration: 1, createdAt: 1, short: 1, views: 1 } },
    ).toArray(),
    db.collection('videos').find(
      { owner: username, permlink: { $in: permlinks } },
      { projection: { permlink: 1, title: 1, thumbnail: 1, duration: 1, created: 1, createdAt: 1, views: 1 } },
    ).toArray(),
  ]);
  const meta = {};
  for (const e of embeds) {
    // Snapie/embed shorts store their Hive post as `embed_url` (@author/permlink);
    // hive_permlink is often null. Parse it so we can fetch the real title/body/votes.
    const ep = (e.embed_url || '').replace(/^@/, '').split('/');
    meta[e.permlink] = {
      hiveTitle: e.hive_title || null,
      short: e.short === true,
      docSnippet: e.short === true ? bodySnippet(e.hive_body) : '', // from the embed doc, if present
      filename: e.originalFilename || '',
      thumbnail: e.thumbnail_url || `https://img.3speak.tv/${e.permlink}/thumbnail.png`,
      hiveAuthor: e.hive_author || ep[0] || username,
      hivePermlink: e.hive_permlink || ep[1] || e.permlink,
      duration: e.duration || 0,
      createdAt: e.createdAt || null,
      views: e.views || 0,
    };
  }
  for (const l of legacy) {
    if (meta[l.permlink]) continue;
    meta[l.permlink] = {
      hiveTitle: l.title || null,
      short: false,
      docSnippet: '',
      filename: '',
      thumbnail: l.thumbnail || `https://img.3speak.tv/${l.permlink}/thumbnail.png`,
      hiveAuthor: username,
      hivePermlink: l.permlink,
      duration: l.duration || 0,
      createdAt: l.created || l.createdAt || null,
      views: l.views || 0,
    };
  }
  return meta;
}

// Audio uploads in the shape resolveVideoMeta gives videos.
async function resolveAudioMeta(db, username, ids) {
  const rows = await db.collection('embed-audio').find(
    { owner: username, permlink: { $in: ids } },
    { projection: { permlink: 1, title: 1, thumbnail_url: 1, post_permlink: 1, duration: 1, createdAt: 1 } },
  ).toArray();
  const meta = {};
  for (const a of rows) {
    meta[a.permlink] = {
      hiveTitle: a.title || null,
      short: false,
      audio: true,
      docSnippet: '',
      filename: '',
      thumbnail: a.thumbnail_url || null,
      hiveAuthor: username,
      hivePermlink: a.post_permlink || null,
      duration: a.duration || 0,
      createdAt: a.createdAt || null,
      views: 0,
    };
  }
  return meta;
}

async function resolveAssetPermlink(db, owner, permlink) {
  const ev = await db.collection('embed-video').findOne(
    { owner, $or: [{ permlink }, { hive_permlink: permlink }] },
    { projection: { permlink: 1 } },
  );
  return ev?.permlink || permlink;
}

// A player-reported duration read too early (right at 'play', before HLS/VHS
// reconciles the full manifest) can land in `view-durations` as only the
// buffered-so-far segment span — a real production case tracked 6s for a
// 120s video this way (fixed at the source in preview-player, but old rows
// keep the bad number, and any stray future miss stays possible). A tracked
// duration this far below the video's real stored duration is far more
// likely to be that race than a genuinely much-shorter remux, so analytics
// substitutes the trusted stored duration for display/calculation instead.
const DURATION_DISAGREEMENT_RATIO = 0.5; // tracked below 50% of the real duration is untrusted

// Real duration for one video, checked against both collections the way
// resolveVideoMeta does (embed-video first, then legacy videos).
async function realDurationFor(db, owner, permlink) {
  const ev = await db.collection('embed-video').findOne(
    { owner, $or: [{ permlink }, { hive_permlink: permlink }] },
    { projection: { duration: 1 } },
  );
  if (ev && Number.isFinite(ev.duration) && ev.duration > 0) return ev.duration;
  const legacy = await db.collection('videos').findOne(
    { owner, permlink }, { projection: { duration: 1 } },
  );
  if (legacy && Number.isFinite(legacy.duration) && legacy.duration > 0) return legacy.duration;
  return null;
}

// Swap in `real` wherever `tracked` looks implausibly short next to it.
// (For the multi-video overview, `resolveVideoMeta` already fetches each
// video's real stored duration for other fields — reused here via fmtVideo
// rather than a second per-video/batch query.)
function healDuration(tracked, real) {
  if (!real) return tracked;
  if (Number.isFinite(tracked) && tracked > 0 && tracked < real * DURATION_DISAGREEMENT_RATIO) return real;
  return tracked;
}

async function fetchHiveEngagement(refs) {
  const batch = refs.map((r, i) => ({
    jsonrpc: '2.0', id: i, method: 'condenser_api.get_content',
    params: [r.hiveAuthor, r.hivePermlink],
  }));
  if (!batch.length) return {};
  let results = [];
  try { results = await hiveRpcBatch(batch); } catch { results = []; }
  const byId = {};
  for (const r of results || []) if (r && r.id != null) byId[r.id] = r.result;
  const out = {};
  refs.forEach((r, i) => {
    const c = byId[i];
    out[`${r.hiveAuthor}/${r.hivePermlink}`] = {
      votes: c?.net_votes || 0,
      comments: c?.children || 0,
      payout: c ? parseFloat(c.pending_payout_value || c.total_payout_value || '0') || 0 : 0,
      created: c?.created || null,
      title: c?.title || null,
      snippet: bodySnippet(c?.body), // Hive post body → title fallback for shorts
    };
  });
  return out;
}

function fmtVideo(v, meta, eng) {
  const m = meta[v.permlink] || {};
  const e = (m.hivePermlink && eng[`${m.hiveAuthor}/${m.hivePermlink}`]) || {};
  // Title: prefer the Hive title. Shorts are usually untitled → use the first
  // words of the description (embed doc, else the Hive post body); never the raw
  // upload filename (fall back to "Untitled short"). Videos keep filename/permlink.
  const title = m.short
    ? (m.hiveTitle || e.title || m.docSnippet || e.snippet || 'Untitled short')
    : (m.hiveTitle || e.title || m.filename || v.permlink);
  return {
    permlink: v.permlink,
    hiveAuthor: m.hiveAuthor || null,
    hivePermlink: m.hivePermlink || v.permlink,
    title,
    thumbnail: m.thumbnail || null,
    short: !!m.short,
    audio: !!m.audio,
    // v.duration is the TRACKED (client-reported) duration from view-durations;
    // m.duration is the video's real stored duration. Prefer the tracked value
    // (it's what the viewer's timeline actually was) EXCEPT when it looks
    // implausibly short next to the real one — see healDuration's comment.
    duration: healDuration(v.duration, m.duration) || m.duration || 0,
    realViews: m.views || 0,
    sessions: v.sessions,
    viewers: v.viewers,
    watchSeconds: v.watchSeconds,
    watchPerView: v.sessions ? Math.round(v.watchSeconds / v.sessions) : 0,
    avgPct: v.avgPct,
    avgRate: v.avgRate,
    votes: e.votes || 0,
    comments: e.comments || 0,
    payout: e.payout || 0,
    created: e.created || m.createdAt || null,
    lastWatched: v.lastWatched,
  };
}

// GET /analytics/overview?username=X&days=&content=
router.get(['/analytics/overview', '/creator-stats/overview'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const db = getDb();
    const days = parseDays(req);
    const content = req.query.content;
    const scope = await contentScope(db, username, content);
    const extra = dateMatch(days);

    const perVideo = await watchStatsByVideo(db, scope, extra);
    const emptyTotals = { videos: 0, sessions: 0, viewers: 0, watchSeconds: 0, avgViewDuration: 0, avgPct: 0, avgRate: 1, engagementRate: 0, payout: 0 };
    if (!perVideo.length) {
      return res.json({ success: true, username, days, content: content || 'all', totals: emptyTotals, videos: [], best: { byWatchTime: [], byVotes: [], byComments: [] } });
    }
    const permlinks = perVideo.map((v) => v.permlink);
    const meta = scope.audio ? await resolveAudioMeta(db, username, permlinks) : await resolveVideoMeta(db, username, permlinks);
    const refs = perVideo.map((v) => meta[v.permlink]).filter((m) => m && m.hivePermlink)
      .map((m) => ({ hiveAuthor: m.hiveAuthor, hivePermlink: m.hivePermlink }));
    const eng = await fetchHiveEngagement(refs);

    const videos = perVideo.map((v) => fmtVideo(v, meta, eng));
    const uniqueViewers = (await db.collection(scope.coll).aggregate([
      { $match: { ...scope.match, ...extra } },
      { $group: { _id: VIEWER_KEY } },
      { $count: 'n' },
    ]).toArray())[0]?.n || 0;

    let totalWatch = 0, totalSessions = 0, totalVotes = 0, totalComments = 0, totalPayout = 0, totalRealViews = 0, pctW = 0, rateW = 0;
    for (const v of videos) {
      totalWatch += v.watchSeconds; totalSessions += v.sessions;
      totalVotes += v.votes; totalComments += v.comments; totalPayout += v.payout;
      totalRealViews += v.realViews;
      pctW += (v.avgPct || 0) * v.sessions; rateW += (v.avgRate || 1) * v.sessions;
    }
    const totals = {
      videos: videos.length,
      sessions: totalSessions,
      viewers: uniqueViewers,
      watchSeconds: totalWatch,
      avgViewDuration: totalSessions ? Math.round(totalWatch / totalSessions) : 0,
      avgPct: totalSessions ? Math.round((pctW / totalSessions) * 10) / 10 : 0,
      avgRate: totalSessions ? Math.round((rateW / totalSessions) * 100) / 100 : 1,
      // Likes+comments per REAL view (the video's own view counter), not per
      // tracked session — otherwise all-time votes over a small tracked sample
      // inflates it wildly.
      engagementRate: totalRealViews ? Math.round(((totalVotes + totalComments) / totalRealViews) * 1000) / 10 : 0,
      votes: totalVotes,
      comments: totalComments,
      payout: Math.round(totalPayout * 100) / 100,
    };

    const topN = (key) => [...videos].sort((a, b) => (b[key] || 0) - (a[key] || 0)).slice(0, 8);
    res.json({
      success: true, username, days, content: content || 'all',
      totals,
      videos,
      best: { byWatchTime: topN('watchSeconds'), byVotes: topN('votes'), byComments: topN('comments') },
    });
  } catch (err) {
    console.error('analytics/overview error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// GET /analytics/timeseries?username=X&days=&content=  → daily watch-time + views
router.get(['/analytics/timeseries', '/creator-stats/timeseries'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const db = getDb();
    const days = parseDays(req) || 28; // default to a 28-day trend
    const content = req.query.content;
    const scope = await contentScope(db, username, content);

    const rows = await db.collection(scope.coll).aggregate([
      { $match: { ...scope.match, ...dateMatch(days) } },
      { $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$updatedAt' } },
        watchSeconds: { $sum: WATCH_SEC },
        views: { $sum: 1 },
        viewers: { $addToSet: VIEWER_KEY },
      } },
      { $project: { _id: 0, date: '$_id', watchSeconds: { $round: ['$watchSeconds', 0] }, views: 1, viewers: { $size: '$viewers' } } },
      { $sort: { date: 1 } },
    ]).toArray();

    // Fill missing days with zeros so the chart is continuous.
    const byDate = Object.fromEntries(rows.map((r) => [r.date, r]));
    const series = [];
    const start = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    for (let i = 0; i < days; i++) {
      const d = new Date(start.getTime() + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      series.push(byDate[d] || { date: d, watchSeconds: 0, views: 0, viewers: 0 });
    }
    res.json({ success: true, username, days, content: content || 'all', series });
  } catch (err) {
    console.error('analytics/timeseries error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// GET /creator-stats/weekly-top?username=X&days=&per=  → for each week (Monday
// start, ISO weeks), the videos that earned the most watch time in it, best
// first: { weeks: { "YYYY-MM-DD": [{ permlink, title, thumbnail, short, watchSeconds }] } }.
// The yearly recap shows them next to a week's bar.
router.get(['/analytics/weekly-top', '/creator-stats/weekly-top'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const db = getDb();
    const days = parseDays(req) || 365;
    const per = Math.min(Math.max(parseInt(req.query.per, 10) || 3, 1), 5);

    const rows = await db.collection(WATCH_LOG).aggregate([
      { $match: { owner: username, ...dateMatch(days) } },
      { $group: {
        _id: {
          week: { $dateFromParts: { isoWeekYear: { $isoWeekYear: '$updatedAt' }, isoWeek: { $isoWeek: '$updatedAt' }, isoDayOfWeek: 1 } },
          permlink: '$permlink',
        },
        watchSeconds: { $sum: WATCH_SEC },
      } },
      { $sort: { '_id.week': 1, watchSeconds: -1 } },
      { $group: { _id: '$_id.week', top: { $push: { permlink: '$_id.permlink', watchSeconds: '$watchSeconds' } } } },
      { $project: { _id: 0, week: { $dateToString: { format: '%Y-%m-%d', date: '$_id' } }, top: { $slice: ['$top', per] } } },
    ]).toArray();

    const permlinks = [...new Set(rows.flatMap((r) => r.top.map((v) => v.permlink)))];
    const meta = permlinks.length ? await resolveVideoMeta(db, username, permlinks) : {};
    const weeks = {};
    for (const r of rows) {
      weeks[r.week] = r.top
        .filter((v) => v.watchSeconds > 0)
        .map((v) => {
          const m = meta[v.permlink] || {};
          return {
            permlink: v.permlink,
            title: m.short ? (m.hiveTitle || m.docSnippet || 'Untitled short') : (m.hiveTitle || m.filename || v.permlink),
            thumbnail: m.thumbnail || null,
            short: !!m.short,
            hiveAuthor: m.hiveAuthor || username,
            hivePermlink: m.hivePermlink || v.permlink,
            watchSeconds: Math.round(v.watchSeconds),
          };
        });
    }
    res.json({ success: true, username, days, weeks });
  } catch (err) {
    console.error('analytics/weekly-top error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// GET /creator-stats/ad-income?username=X&days=  → the account's PAID 3Speak ad
// payouts in the window, each with its split by kind (creator, viewer,
// referral, audio, ...): { periods: { "<periodKey>": { creator: hbd, viewer: hbd } } }.
// A payout to someone who earned as a creator AND a viewer in one period is a
// single transfer (memo kind "creator+viewer"); this is what splits it. The
// yearly recap uses it; the amounts themselves are public on chain anyway.
router.get(['/analytics/ad-income', '/creator-stats/ad-income'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const days = parseDays(req) || 365;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const rows = await getDb().collection(process.env.AD_PAYOUTS_COLLECTION || 'ad_payouts')
      .find({ account: username, status: 'paid', paidAt: { $gte: since } }, { projection: { _id: 0, periodKey: 1, parts: 1, kind: 1, hbd: 1 } })
      .toArray();
    const periods = {};
    for (const r of rows) {
      periods[r.periodKey] = r.parts && Object.keys(r.parts).length ? r.parts : { [r.kind || 'creator']: r.hbd || 0 };
    }
    res.json({ success: true, username, days, periods });
  } catch (err) {
    console.error('analytics/ad-income error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// Open to anyone, like the follow lists on every Hive front end: HafSQL only.
// GET /creator-stats/follows?username=X&days=  → who started following the
// account in the window and still follows, and whom the account started
// following and still follows, newest first, from HafSQL's follow table (it
// keeps the block of each follow). { followers: [{ account, block }], following: [...], headBlock }
// The yearly recap uses it: Hive's own APIs can't date a follower further back
// than the ~90 days notifications keep.
const BLOCKS_PER_DAY = 28800; // one block every 3 s
router.get(['/analytics/follows', '/creator-stats/follows'], async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const days = parseDays(req) || 365;
    const hafsql = require('../utils/hafsql');
    const [{ head }] = await hafsql.query('select block_num as head from hafsql.follows order by block_num desc limit 1');
    const since = Number(head) - days * BLOCKS_PER_DAY;
    // Two queries, not one with OR: each uses its own index (HafSQL's advice).
    const [followers, following] = await Promise.all([
      hafsql.query('select follower_name as account, block_num as block from hafsql.follows where following_name = $1 and block_num >= $2 order by block_num desc limit 2000', [username, since]),
      hafsql.query('select following_name as account, block_num as block from hafsql.follows where follower_name = $1 and block_num >= $2 order by block_num desc limit 2000', [username, since]),
    ]);
    res.json({ success: true, username, days, headBlock: Number(head), followers, following });
  } catch (err) {
    console.error('analytics/follows error:', err.message);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// Open to anyone: votes, replies, rewards and transfers are all on Hive's public record.
// GET /creator-stats/hive-year?username=X&days=  → the account's year on Hive
// from HafSQL, for the yearly recap (it used to page through account history
// in the browser, up to 40 requests for busy accounts):
//   fans:   who voted on / replied to its content, counted once per post
//   author: post rewards (HBD, HIVE, VESTS), in total and per permlink
//   ads:    3Speak ad revenue payments (amount, symbol, memo)
// One result per account and window is kept for 30 minutes.
const HIVE_YEAR_TTL_MS = 30 * 60 * 1000;
const hiveYearCache = new Map(); // `${user}:${days}` -> { at, promise }
// Service accounts that vote or reply on everything: not fans (same list as the recap).
const NOT_FANS = ['hivebuzz', 'pizzabot', 'lolzbot', 'hiq.smartbot', 'beerlover', 'peak.snaps',
  'ecency', 'threespeak', 'spk.beneficiary', 'hive.helps', 'tipu', 'wine.bot',
  // Left out of every recap stat at the team's request.
  'kgakakillerg', 'bpcvoter1'];

async function loadHiveYear(username, days) {
  const hafsql = require('../utils/hafsql');
  const [{ head }] = await hafsql.query('select block_num as head from hafsql.follows order by block_num desc limit 1');
  const sinceBlock = Number(head) - days * BLOCKS_PER_DAY;
  // HAF operation ids carry their block number in the high 32 bits.
  const minId = (BigInt(sinceBlock) << 32n).toString();
  const [votes, replies, rewards, ads] = await Promise.all([
    hafsql.query(`select voter as account, count(distinct permlink)::int as n from hafsql.operation_vote_view
      where author = $1 and block_num >= $2 and voter <> $1 and weight > 0 group by voter`, [username, sinceBlock]),
    hafsql.query(`select author as account, count(distinct permlink)::int as n from hafsql.operation_comment_view
      where parent_author = $1 and block_num >= $2 and author <> $1 group by author`, [username, sinceBlock]),
    hafsql.query(`select permlink, sum(hbd_payout)::float as hbd, sum(hive_payout)::float as hive, sum(vesting_payout)::float as vests, count(*)::int as n
      from hafsql.operation_author_reward_table where author = $1 and id >= $2 group by permlink`, [username, minId]),
    hafsql.query(`select amount::float as amount, symbol, memo from hafsql.operation_transfer_table
      where to_account = $1 and id >= $2 and memo like '3Speak ad revenue share%'`, [username, minId]),
  ]);
  // Accounts on the global comment mutelist (bots, utils/commentMutes.js) are no fans either.
  const muted = await require('../utils/commentMutes').getMutedSet();
  const fans = new Map();
  const add = (rows, key) => rows.forEach((r) => {
    if (NOT_FANS.includes(r.account) || muted.has(String(r.account || '').toLowerCase())) return;
    if (!fans.has(r.account)) fans.set(r.account, { account: r.account, votes: 0, comments: 0 });
    fans.get(r.account)[key] = r.n;
  });
  add(votes, 'votes');
  add(replies, 'comments');
  const score = (f) => f.votes + f.comments * 3; // a reply says more than a vote
  const author = { hbd: 0, hive: 0, vests: 0, count: 0, byPost: {} };
  rewards.forEach((r) => {
    author.hbd += r.hbd; author.hive += r.hive; author.vests += r.vests; author.count += r.n;
    author.byPost[r.permlink] = { hbd: r.hbd, hive: r.hive, vests: r.vests };
  });
  return {
    sinceBlock,
    fans: [...fans.values()].sort((a, b) => score(b) - score(a) || a.account.localeCompare(b.account)).slice(0, 20),
    author,
    ads,
  };
}

router.get(['/analytics/hive-year', '/creator-stats/hive-year'], async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const days = parseDays(req) || 365;
    const key = `${username}:${days}`;
    let hit = hiveYearCache.get(key);
    if (!hit || Date.now() - hit.at > HIVE_YEAR_TTL_MS) {
      hit = { at: Date.now(), promise: loadHiveYear(username, days) };
      hiveYearCache.set(key, hit);
      hit.promise.catch(() => hiveYearCache.delete(key));
      // Keep the cache small.
      if (hiveYearCache.size > 500) hiveYearCache.delete(hiveYearCache.keys().next().value);
    }
    res.json({ success: true, username, days, ...(await hit.promise) });
  } catch (err) {
    console.error('analytics/hive-year error:', err.message);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// GET /analytics/has-data?username=X&permlink=Y
router.get(['/analytics/has-data', '/creator-stats/has-data'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    const permlink = String(req.query.permlink || '').trim();
    if (!HIVE_RE.test(username) || !ID_RE.test(permlink)) {
      return res.status(400).json({ success: false, error: 'invalid username/permlink' });
    }
    const db = getDb();
    const sessions = req.query.kind === 'audio'
      ? await db.collection(LISTEN_LOG).countDocuments({ owner: username, kind: 'audio', id: permlink })
      : await db.collection(WATCH_LOG).countDocuments({ owner: username, permlink: await resolveAssetPermlink(db, username, permlink) });
    res.json({ success: true, hasData: sessions > 0, sessions });
  } catch (err) {
    console.error('analytics/has-data error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// GET /analytics/video?username=X&permlink=Y[&kind=audio]  (all-time; retention + most-replayed)
// kind=audio reads an audio upload's listening sessions and its listen heatmap.
router.get(['/analytics/video', '/creator-stats/video'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    const permlink = String(req.query.permlink || '').trim();
    if (!HIVE_RE.test(username) || !ID_RE.test(permlink)) {
      return res.status(400).json({ success: false, error: 'invalid username/permlink' });
    }
    const db = getDb();
    const audio = req.query.kind === 'audio';
    const assetPermlink = audio ? permlink : await resolveAssetPermlink(db, username, permlink);

    const rows = audio
      ? (await db.collection(LISTEN_LOG)
        .find({ owner: username, kind: 'audio', id: permlink }, { projection: { sid: 1, contentSeconds: 1, listenedSeconds: 1, listenedPct: 1, startPosition: 1, lastPosition: 1, maxPosition: 1, duration: 1, avgRate: 1 } })
        .toArray()).map((r) => ({ ...r, watchedPct: r.listenedPct, videoDuration: r.duration, watchedSeconds: r.listenedSeconds }))
      : await db.collection(WATCH_LOG)
        .find({ owner: username, permlink: assetPermlink }, { projection: { sid: 1, viewerId: 1, ip: 1, watchedSeconds: 1, contentSeconds: 1, watchedPct: 1, startPosition: 1, lastPosition: 1, maxPosition: 1, videoDuration: 1, avgRate: 1 } })
        .toArray();
    if (!rows.length) return res.json({ success: true, username, permlink: assetPermlink, sessions: 0 });

    // $max across rows self-heals when only SOME rows carry the mis-tracked
    // short duration, but is powerless when every row does (as happened in
    // production — a duration read too early on every play, see
    // preview-player's watchTracking.js). Cross-check against the video's
    // real stored duration and prefer that when the tracked max looks
    // implausibly short next to it.
    const trackedDuration = rows.reduce((m, r) => Math.max(m, r.videoDuration || 0), 0) || 1;
    const realDuration = audio
      ? ((await db.collection('embed-audio').findOne({ owner: username, permlink }, { projection: { duration: 1 } }))?.duration || null)
      : await realDurationFor(db, username, assetPermlink);
    const duration = healDuration(trackedDuration, realDuration) || 1;
    const sessions = rows.length;
    // Mirrors VIEWER_KEY: `sid` now, with the legacy viewerId/ip fallback for rows
    // written before the ingest change. One row per session, so for current rows
    // this equals `sessions`.
    const viewers = new Set(rows.map((r) => r.viewerId ?? r.ip ?? r.sid)).size;
    const watchSeconds = rows.reduce((s, r) => s + (r.contentSeconds ?? r.watchedSeconds ?? 0), 0);
    const avgPct = Math.round((rows.reduce((s, r) => s + (r.watchedPct || 0), 0) / sessions) * 10) / 10;
    const avgRate = Math.round((rows.reduce((s, r) => s + (r.avgRate || 1), 0) / sessions) * 100) / 100;

    const N = 100;
    const retention = new Array(N).fill(0);
    for (const r of rows) {
      const a = Math.max(0, Number(r.startPosition) || 0);
      const b = Math.max(a, Number(r.maxPosition) || 0, Number(r.lastPosition) || 0);
      const b0 = Math.min(N - 1, Math.floor((a / duration) * N));
      const b1 = Math.min(N - 1, Math.floor((b / duration) * N));
      for (let i = b0; i <= b1; i++) retention[i]++;
    }
    const retentionPct = retention.map((c) => Math.round((c / sessions) * 1000) / 10);

    const hm = audio
      ? await db.collection(LISTEN_HEATMAP).findOne({ kind: 'audio', id: permlink, owner: username })
      : await db.collection(WATCH_HEATMAP).findOne({ owner: username, permlink: assetPermlink });
    let replay = { bucketCount: N, normalized: [] };
    if (hm && Array.isArray(hm.buckets)) {
      const max = hm.buckets.reduce((m, x) => Math.max(m, Number(x) || 0), 0);
      replay = {
        bucketCount: hm.bucketCount || hm.buckets.length,
        normalized: max > 0 ? hm.buckets.map((x) => Math.round(((Number(x) || 0) / max) * 1000) / 1000) : hm.buckets.map(() => 0),
      };
    }

    res.json({
      success: true, username, permlink: assetPermlink, duration,
      sessions, viewers, watchSeconds, avgPct, avgRate,
      retention: retentionPct,
      replay,
    });
  } catch (err) {
    console.error('analytics/video error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// GET /analytics/demographics?username=X&days=&content=
router.get(['/analytics/demographics', '/creator-stats/demographics'], ownStats, async (req, res) => {
  try {
    const username = String(req.query.username || '').toLowerCase();
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const db = getDb();
    const days = parseDays(req);
    const content = req.query.content;
    const scope = await contentScope(db, username, content);
    const match = { ...scope.match, ...dateMatch(days) };
    const LOG = scope.coll;

    // Watch SESSIONS (see VIEWER_KEY) — the denominator for the country split.
    const perViewer = await db.collection(LOG).aggregate([
      { $match: match },
      { $group: { _id: VIEWER_KEY, sessions: { $sum: 1 } } },
    ]).toArray();

    // Country demographics read the `country` field, which the player resolves from
    // the IP ON INGEST and then discards. Private-mode rows carry no country and so
    // never appear on the map (by design).
    const perCountry = await db.collection(LOG).aggregate([
      { $match: { ...match, country: { $ne: null, $exists: true } } },
      { $group: { _id: '$country', sessions: { $sum: 1 }, viewers: { $addToSet: VIEWER_KEY } } },
    ]).toArray();
    const countries = {};
    let located = 0;
    for (const row of perCountry) {
      const n = row.viewers.length;
      located += n;
      countries[row._id] = { country: row._id, sessions: row.sessions, viewers: n };
    }

    // Transition bridge: rows written before the ingest change (or by a player
    // process not yet restarted) still carry a raw `ip` and no `country`.
    // Geolocate those on read so the map doesn't go blank mid-rollout. Once
    // migrate-drop-ips.cjs has run and every player is restarted this matches
    // nothing and costs one indexed count.
    const legacyPerIp = await db.collection(LOG).aggregate([
      { $match: { ...match, country: { $exists: false }, ip: { $ne: null, $exists: true } } },
      { $group: { _id: '$ip', sessions: { $sum: 1 } } },
    ]).toArray();
    for (const row of legacyPerIp) {
      const g = row._id ? geoip.lookup(row._id) : null;
      if (!g || !g.country) continue;
      located += 1;
      const c = countries[g.country] || (countries[g.country] = { country: g.country, sessions: 0, viewers: 0 });
      c.sessions += row.sessions; c.viewers += 1;
    }

    // Don't publish a country a single session could be singled out from — "1 view
    // from Liechtenstein" on a video sent to one person identifies that person.
    // Small counts are folded into the unlocated bucket instead of being shown.
    const byCountry = Object.values(countries)
      .filter((c) => c.viewers >= MIN_COUNTRY_VIEWERS)
      .sort((a, b) => b.viewers - a.viewers);

    // Device / browser from userAgent (parse the distinct UAs, then sum counts).
    const uaAgg = await db.collection(LOG).aggregate([
      { $match: match },
      { $group: { _id: '$userAgent', sessions: { $sum: 1 } } },
    ]).toArray();
    const devices = {}, browsers = {};
    for (const u of uaAgg) {
      const { device, browser } = parseUA(u._id);
      devices[device] = (devices[device] || 0) + u.sessions;
      browsers[browser] = (browsers[browser] || 0) + u.sessions;
    }
    const toSorted = (obj, key) => Object.entries(obj).map(([k, sessions]) => ({ [key]: k, sessions })).sort((a, b) => b.sessions - a.sessions);

    // Where the view happened: '3speak' (native site) vs 'player' (embed iframe).
    // Rows predating source tracking have no field → count them as 'player'.
    const srcAgg = await db.collection(LOG).aggregate([
      { $match: match },
      { $group: { _id: { $ifNull: ['$source', 'player'] }, sessions: { $sum: 1 } } },
    ]).toArray();
    const bySource = srcAgg
      .map((s) => ({ source: s._id || 'player', sessions: s.sessions }))
      .sort((a, b) => b.sessions - a.sessions);

    // When viewers watch: 7×24 (day-of-week × hour, UTC) session matrix.
    const dowHour = await db.collection(LOG).aggregate([
      { $match: match },
      { $group: { _id: { dow: { $dayOfWeek: '$startedAt' }, hour: { $hour: '$startedAt' } }, sessions: { $sum: 1 } } },
    ]).toArray();
    const heatmap = Array.from({ length: 7 }, () => new Array(24).fill(0));
    for (const d of dowHour) {
      const dow = (d._id.dow || 1) - 1; // Mongo $dayOfWeek: 1=Sun..7=Sat → 0..6
      const hour = d._id.hour || 0;
      if (dow >= 0 && dow < 7 && hour >= 0 && hour < 24) heatmap[dow][hour] += d.sessions;
    }

    // New vs returning is GONE, deliberately. It could only ever be computed from a
    // persistent per-browser id — the exact cross-visit tracking we removed. Rather
    // than keep serving a field that now always reports "100% new", the API drops it
    // and the dashboard no longer renders it. `returningViewers: null` is kept as an
    // explicit tombstone so an un-updated frontend renders nothing instead of a zero
    // it would present as fact.
    const shownCountryViewers = byCountry.reduce((n, c) => n + c.viewers, 0);

    res.json({
      success: true, username, days, content: content || 'all',
      totalSessions: perViewer.length,
      totalViewers: perViewer.length,  // deprecated alias — it counts sessions, not people
      locatedViewers: shownCountryViewers,
      // Not on the map: private-mode rows, unlocatable IPs, and countries suppressed
      // for being too small to publish.
      unknownViewers: Math.max(0, perViewer.length - shownCountryViewers),
      byCountry,
      byDevice: toSorted(devices, 'device'),
      byBrowser: toSorted(browsers, 'browser'),
      bySource,                  // [{ source, sessions }] — 3speak vs embed player
      whenHeatmap: heatmap,      // [7][24] sessions
      newViewers: null,
      returningViewers: null,
    });
  } catch (err) {
    console.error('analytics/demographics error:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

module.exports = router;
