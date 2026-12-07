/**
 * Cached set of NSFW creators — `contentcreators.nsfwCreator === true`.
 *
 * Every video of an NSFW creator is treated as NSFW, whatever the video's own
 * flags say (`isNsfwContent`, the Hive `nsfw` tag). The nsfw filters in
 * utils/filters.js drop these creators unless the viewer allowed NSFW
 * (?nsfw=true), and the pool-based feeds check entries with isNsfwEntry().
 *
 * Same cache shape as utils/hiddenCreators.js: loaded once per TTL into an
 * in-process Set, usernames lowercased, a stale set kept on a load error, and a
 * background warmer so query builders can read it without awaiting. Cold start
 * (nothing loaded yet) is an empty set, so feeds keep working.
 */
const { getDb } = require('./db');

const TTL = parseInt(process.env.NSFW_CREATORS_TTL_MS, 10) || 5 * 60 * 1000;

let cache = { set: new Set(), at: 0, loaded: false };

async function refresh(db) {
  const rows = await (db || getDb()).collection('contentcreators')
    .find({ nsfwCreator: true }, { projection: { username: 1, _id: 0 } })
    .toArray();
  cache = {
    set: new Set(rows.map((r) => String(r.username || '').toLowerCase()).filter(Boolean)),
    at: Date.now(),
    loaded: true,
  };
  return cache.set;
}

/** The cached Set of NSFW creator usernames (lowercased). Refreshes past the TTL. */
async function getNsfwCreatorSet(db) {
  if (cache.loaded && Date.now() - cache.at < TTL) return cache.set;
  try {
    return await refresh(db);
  } catch (e) {
    console.warn('[nsfw-creators] refresh failed, using stale set:', e.message);
    return cache.set;
  }
}

let warming = false;
function startWarmer() {
  if (warming) return;
  warming = true;
  const tick = () => { getNsfwCreatorSet().catch(() => {}); };
  tick();
  const t = setInterval(tick, TTL);
  if (t.unref) t.unref();
}

/** Current NSFW creator usernames (lowercased) as an array, no await. Starts the warmer. */
function nsfwCreatorListSync() {
  startWarmer();
  return [...cache.set];
}

/** Is this username an NSFW creator? Sync read of the warm cache. */
function isNsfwCreatorSync(username) {
  startWarmer();
  return cache.set.has(String(username || '').toLowerCase());
}

/**
 * Is this doc / pool entry NSFW? Its own flags (`nsfw`, `isNsfwContent`, a Hive
 * `nsfw` tag) or an NSFW creator under any of the usual owner keys (embed docs
 * carry `hive_author`, pool entries `owner` + `author`).
 */
function isNsfwEntry(doc, keys = ['owner', 'author', 'hive_author']) {
  if (!doc) return false;
  if (doc.nsfw === true || doc.isNsfwContent === true) return true;
  if (Array.isArray(doc.hive_tags) && doc.hive_tags.some((t) => String(t).toLowerCase() === 'nsfw')) return true;
  return keys.some((k) => doc[k] && isNsfwCreatorSync(doc[k]));
}

/** Test hook: set the cached list directly. */
function _setForTests(usernames) {
  warming = true; // no background Mongo reads in tests
  cache = { set: new Set((usernames || []).map((u) => String(u).toLowerCase())), at: Date.now(), loaded: true };
}

module.exports = {
  getNsfwCreatorSet, refresh, nsfwCreatorListSync, isNsfwCreatorSync, isNsfwEntry, _setForTests,
};
