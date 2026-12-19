/**
 * Helper boost: videos by creators who help OTHER creators rank higher in every
 * ranked feed (discover, interests, trending, related, Shorts, the follow feed,
 * first uploads, community trending and popular audio). Each creator's lift
 * (0 .. HELPER_MAX_LIFT) comes from `creator-pushers`, written by
 * services/helperScore.js; the score is multiplied by (1 + lift).
 *
 * Same shape as utils/premiumBoost.js: one small GLOBAL map (a few hundred rows),
 * cached in-process with stale-while-revalidate. A refresh never blocks a feed
 * request, and a cold miss means "no lift" for that one request while it warms.
 * Feeds that are a literal sort (newest, community "top" by views) are left alone.
 */
const { HELPER_ENABLED, HELPER_CACHE_MS } = require('./config');
const { defaultAuthorOf } = require('./followBoost');

const COLLECTION = 'creator-pushers';
const norm = (u) => String(u || '').trim().toLowerCase().replace(/^@/, '');

let cache = null;       // { map: Map<string, number>, at: number }
let warming = false;

async function load(db) {
  const rows = await db.collection(COLLECTION)
    .find({ lift: { $gt: 0 } }, { projection: { lift: 1 } })
    .toArray();
  return new Map(rows.map((r) => [norm(r._id), Number(r.lift) || 0]).filter(([u, l]) => u && l > 0));
}

function warm(db) {
  if (warming) return;
  warming = true;
  load(db)
    .then((map) => { cache = { map, at: Date.now() }; })
    .catch(() => { /* Mongo hiccup → keep the stale map, never throw into a feed */ })
    .finally(() => { warming = false; });
}

/**
 * Creator → lift, or null on a cold miss / when disabled. Never awaits.
 * @returns {Map<string, number>|null}
 */
function getHelperMap(db) {
  if (!HELPER_ENABLED) return null;
  const fresh = cache && Date.now() - cache.at < HELPER_CACHE_MS;
  if (!fresh && db) warm(db);
  return cache ? cache.map : null;
}

/** For callers that can wait (and tests): load once if nothing is cached yet. */
async function getHelperMapAsync(db) {
  if (!HELPER_ENABLED) return null;
  if (!cache && db) {
    try { cache = { map: await load(db), at: Date.now() }; } catch (_) { return null; }
  }
  return getHelperMap(db);
}

/**
 * Multiply each video's score by (1 + its creator's lift).
 * @returns {number} how many videos were lifted
 */
function applyHelperBoost(videos, helperMap, opts = {}) {
  const scoreField = opts.scoreField || 'trending_score';
  const authorOf = opts.authorOf || defaultAuthorOf;
  if (!helperMap || !helperMap.size || !Array.isArray(videos) || !videos.length) return 0;
  let n = 0;
  for (const v of videos) {
    const lift = helperMap.get(norm(authorOf(v)));
    if (!(lift > 0)) continue;
    v.helper_lift = lift;
    v[scoreField] = (Number(v[scoreField]) || 0) * (1 + lift);
    n += 1;
  }
  return n;
}

/**
 * The same multiplier as a Mongo expression, for feeds ranked inside an aggregation
 * (popular audio). `field` is the creator field path, e.g. '$owner'. 1 when no map.
 */
function helperMultExpr(helperMap, field = '$owner') {
  if (!helperMap || !helperMap.size) return 1;
  const names = [...helperMap.keys()];
  const mults = names.map((n) => 1 + helperMap.get(n));
  return {
    $let: {
      vars: { i: { $indexOfArray: [{ $literal: names }, { $toLower: { $ifNull: [field, ''] } }] } },
      in: { $cond: [{ $gte: ['$$i', 0] }, { $arrayElemAt: [{ $literal: mults }, '$$i'] }, 1] },
    },
  };
}

/** Test/ops hook: drop the cached map. */
function invalidate() { cache = null; }

module.exports = { getHelperMap, getHelperMapAsync, applyHelperBoost, helperMultExpr, invalidate, COLLECTION };
