/**
 * Is there a video at owner/permlink? Asked by the ad session (routes/adServe.js)
 * before a watch or shorts ad is served on it.
 *
 * The session takes `owner` and `permlink` from the request, and an impression pays
 * whoever `owner` names. Without this, a name and a made-up permlink were enough to
 * book impressions (and a creator share) on a video that does not exist.
 *
 *   true   an embed-video row (by owner or by its Hive post), a legacy `videos` row,
 *          or a Hive post the chain returns
 *   false  no row, and the chain answered that there is no such post
 *   null   no row, and the chain could not be asked: the caller decides
 *
 * A local row is not required on its own: about 1 in 90 videos that carry ads are
 * real 3Speak posts on Hive we hold no row for (posted through other front ends),
 * and those earn like any other. The chain is asked only for those, and the answer
 * is kept for a while so a busy video costs one lookup, not one per playback.
 *
 * AD_REQUIRE_KNOWN_VIDEO=false turns the check off (everything counts as known).
 */
const { getDb } = require('./db');
const { hiveRpcBatch } = require('./hive');

const enabled = () => String(process.env.AD_REQUIRE_KNOWN_VIDEO ?? 'true').trim().toLowerCase() !== 'false';

const FOUND_TTL_MS = 6 * 60 * 60 * 1000;
// Short, so a post that lands on chain a little after its first playback starts
// earning soon.
const MISSING_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 5000;
const cache = new Map(); // key -> { known: boolean, until: ms }

function remember(key, known) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { known, until: Date.now() + (known ? FOUND_TTL_MS : MISSING_TTL_MS) });
}

/**
 * Does one condenser_api.get_content answer say there is no such post? The nodes
 * answer that with an assertion error ("Post a/b does not exist"); older ones with an
 * empty author. Any other error is NOT that answer: it is a node that could not say.
 */
function isNoSuchPost(answer) {
  if (!answer || typeof answer !== 'object') return false;
  if (answer.result && typeof answer.result === 'object' && answer.result.author === '') return true;
  return /\bdoes not exist\b/i.test(String(answer.error?.message || ''));
}

async function onChain(owner, permlink) {
  let res;
  try {
    res = await hiveRpcBatch([{ jsonrpc: '2.0', method: 'condenser_api.get_content', params: [owner, permlink], id: 1 }]);
  } catch (_) {
    return null;
  }
  // [] (every endpoint failed) or any other error is "could not ask", not "no post".
  if (!Array.isArray(res) || res.length !== 1) return null;
  if (isNoSuchPost(res[0])) return false;
  if (!res[0] || res[0].error || !res[0].result) return null;
  return !!res[0].result.author;
}

async function videoExists(owner, permlink) {
  if (!enabled()) return true;
  if (!owner || !permlink) return false;
  const key = `${owner}/${permlink}`;
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.known;

  const db = getDb();
  const row = await db.collection('embed-video').findOne(
    { $or: [{ owner, permlink }, { hive_author: owner, hive_permlink: permlink }] },
    { projection: { _id: 1 } },
  ) || await db.collection('videos').findOne({ owner, permlink }, { projection: { _id: 1 } });
  if (row) { remember(key, true); return true; }

  const chain = await onChain(owner, permlink);
  if (chain !== null) remember(key, chain);
  return chain;
}

function clearVideoExistsCache() { cache.clear(); }

module.exports = { videoExists, clearVideoExistsCache, isNoSuchPost };
