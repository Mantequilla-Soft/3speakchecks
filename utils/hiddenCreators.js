/**
 * Cached set of HIDDEN creators — `contentcreators.hidden === true`.
 *
 * A hidden creator's content is removed from the platform's discovery surfaces:
 * feeds, search, leaderboard, comments, and their profile + watch pages. This is a
 * MODERATION-VISIBILITY flag, distinct from `banned` (which gates posting/upload and
 * is read separately by /check + the login gate). Only visibility is affected here.
 *
 * The set is loaded once per TTL (30 s: hiding somebody should show within a minute)
 * into an in-process Set — same "stale beats broken"
 * pattern as utils/curation.js and utils/discoverPool.js: on a load error we keep the
 * previous set rather than un-hide everyone. ~900 usernames is a few KB. Usernames are
 * lowercased so matching is case-insensitive against video `owner` / `hive_author` and
 * comment authors.
 *
 * FAIL-OPEN by construction: if the very first load fails the set is empty, so feeds
 * show everything rather than break. Hiding a creator is not safety-critical enough to
 * risk taking feeds down over a transient Mongo hiccup.
 *
 * The set handed out is these Mongo rows PLUS @hiveio's Hive blacklist
 * (utils/hiveBlacklist.js), so every place that hides a hidden creator hides those
 * accounts too. The blacklist part never waits on Hive and survives a failed Mongo read.
 */
const { getDb } = require('./db');
const hiveBlacklist = require('./hiveBlacklist');

const TTL = parseInt(process.env.HIDDEN_CREATORS_TTL_MS, 10) || 30 * 1000;

// base: the hidden creators from Mongo. set: base + the Hive blacklist, rebuilt when
// either changes (bl = the blacklist version it was built from).
let cache = { base: new Set(), set: new Set(), bl: -1, at: 0, loaded: false };

/** The hidden set as of now: rebuilt first if the Hive blacklist changed. */
function current() {
  const names = hiveBlacklist.blacklistedSet();
  const v = hiveBlacklist.version();
  if (cache.bl !== v) cache = { ...cache, set: new Set([...cache.base, ...names]), bl: v };
  return cache.set;
}

async function refresh(db) {
  const rows = await (db || getDb()).collection('contentcreators')
    .find({ hidden: true }, { projection: { username: 1, _id: 0 } })
    .toArray();
  cache = {
    base: new Set(rows.map((r) => String(r.username || '').toLowerCase()).filter(Boolean)),
    set: new Set(),
    bl: -1,
    at: Date.now(),
    loaded: true,
  };
  return current();
}

// One read at a time: requests that find the set expired together share it.
let inFlight = null;
function sharedRefresh(db) {
  if (!inFlight) inFlight = refresh(db).finally(() => { inFlight = null; });
  return inFlight;
}

/** The cached Set of hidden usernames (lowercased). Refreshes past the TTL. */
async function getHiddenSet(db) {
  if (cache.loaded && Date.now() - cache.at < TTL) return current();
  try {
    return await sharedRefresh(db);
  } catch (e) {
    console.warn('[hidden] refresh failed, using stale set:', e.message);
    return current(); // stale (or only the Hive blacklist on first-load failure), never throw
  }
}

/** Hidden usernames as an array — for unioning into a Mongo `$nin`. */
async function hiddenList(db) {
  return [...(await getHiddenSet(db))];
}

/** Is this single username hidden? */
async function isHidden(db, username) {
  return (await getHiddenSet(db)).has(String(username || '').toLowerCase());
}

/**
 * Drop docs whose owner/author is hidden. Checks several key names because embed docs
 * use `hive_author`, legacy use `owner`, and pool docs carry both `owner` and `author`
 * — a ban is by username, and embed docs can have owner !== hive_author.
 */
async function filterHiddenDocs(db, docs, keys = ['owner', 'author', 'hive_author']) {
  if (!Array.isArray(docs) || docs.length === 0) return docs;
  const set = await getHiddenSet(db);
  if (set.size === 0) return docs;
  return docs.filter((doc) => !keys.some((k) => doc && doc[k] && set.has(String(doc[k]).toLowerCase())));
}

/** Given the usernames a request is about, return the subset that is hidden (lowercased). */
async function hiddenSubset(db, usernames) {
  const set = await getHiddenSet(db);
  const out = [];
  for (const u of usernames || []) {
    const lc = String(u || '').toLowerCase();
    if (lc && set.has(lc)) out.push(lc);
  }
  return out;
}

// ── Synchronous accessor for query builders that can't await ──────────────────
// Feed routes build a Mongo `{ $nin: [...] }` inline and can't await mid-literal.
// A background warmer keeps the in-memory set fresh so `hiddenListSync()` is a plain
// array read. Cold-start / transient-failure → empty array = fail-open (feeds show
// everything), which the async pool-read path still covers for the main feeds.
let warming = false;
function startWarmer() {
  if (warming) return;
  warming = true;
  // Every tick reads. Through getHiddenSet it would skip every second one: the set is
  // stamped when its read ENDS, so at the next tick it is still just under the TTL.
  const tick = () => {
    sharedRefresh().catch((e) => console.warn('[hidden] refresh failed, using stale set:', e.message));
  };
  tick();
  const t = setInterval(tick, TTL);
  if (t.unref) t.unref(); // don't keep the process alive for this
}

/** Current hidden usernames (lowercased) as an array, no await. Starts the warmer. */
function hiddenListSync() {
  startWarmer();
  return [...current()];
}

/** Sync membership check against the warm cache (no await). */
function isHiddenSync(username) {
  startWarmer();
  return current().has(String(username || '').toLowerCase());
}

module.exports = {
  getHiddenSet, hiddenList, isHidden, filterHiddenDocs, hiddenSubset, refresh,
  hiddenListSync, isHiddenSync,
};
