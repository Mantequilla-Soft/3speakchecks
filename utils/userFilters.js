/**
 * Per-user feed suppression: "not interested" (one video) and "don't show this
 * creator" (every video by an author).
 *
 * Unlike hide-watched — which is a *preference* the user can toggle off — these
 * are explicit dismissals and therefore ALWAYS applied whenever we know who is
 * asking (?currentuser=). See utils/feedRank.js `filterForUser`.
 *
 * Both collections are tiny per user, so one indexed read each per request.
 */
const HIDDEN_VIDEOS = 'user-hidden-videos';
const HIDDEN_CREATORS = 'user-hidden-creators';
// The most rows one account may keep in each list (routes/userFilters.js refuses
// more), and so the most a feed ever reads for one viewer.
const MAX_HIDDEN_PER_LIST = 2000;

/** Usernames/authors are stored lowercased and @-stripped so lookups can't miss. */
function normUser(s) {
  return String(s || '').trim().toLowerCase().replace(/^@/, '');
}

/** Ensure the indexes the lookups below rely on. Safe to call repeatedly. */
async function ensureUserFilterIndexes(db) {
  await Promise.all([
    db.collection(HIDDEN_VIDEOS).createIndex({ username: 1 }),
    db.collection(HIDDEN_CREATORS).createIndex({ username: 1 }),
  ]);
}

/**
 * Fetch a user's dismissals.
 * @returns {Promise<{videos:Set<string>, creators:Set<string>}>} videos keyed "owner/permlink"
 */
async function getUserFilters(db, username) {
  const user = normUser(username);
  const empty = { videos: new Set(), creators: new Set() };
  if (!user) return empty;
  try {
    const [vids, creators] = await Promise.all([
      db.collection(HIDDEN_VIDEOS).find({ username: user }, { projection: { owner: 1, permlink: 1 }, limit: MAX_HIDDEN_PER_LIST }).toArray(),
      db.collection(HIDDEN_CREATORS).find({ username: user }, { projection: { creator: 1 }, limit: MAX_HIDDEN_PER_LIST }).toArray(),
    ]);
    return {
      videos: new Set(vids.map((v) => `${normUser(v.owner)}/${v.permlink}`)),
      creators: new Set(creators.map((c) => normUser(c.creator))),
    };
  } catch {
    return empty; // never let a suppression lookup break a feed
  }
}

/**
 * Drop dismissed videos + everything by dismissed creators.
 * `keyFn` maps a feed's doc shape to { owner, permlink } (hive permlink).
 */
function applyUserFilters(videos, filters, keyFn) {
  if (!filters || (!filters.videos.size && !filters.creators.size)) return videos;
  return videos.filter((v) => {
    const { owner, permlink } = keyFn(v);
    const o = normUser(owner);
    if (filters.creators.has(o)) return false;
    if (filters.videos.has(`${o}/${permlink}`)) return false;
    return true;
  });
}

/**
 * Merge a user's dismissals straight into a Mongo query (mutates + returns it).
 *
 * For feeds that paginate IN THE DATABASE (skip/limit), filtering the returned
 * page in JS would leave short pages and an inflated `total`. Excluding at the
 * query level keeps both correct.
 *
 * Note this only handles the dismissals — hide-watched stays a post-fetch filter,
 * so these feeds keep their existing watched behaviour.
 */
function applyUserFilterQuery(query, filters) {
  if (!filters) return query;

  if (filters.creators.size) {
    // Don't clobber an existing owner:$nin (e.g. HIDDEN_AUTHORS) — union them.
    const existing = Array.isArray(query.owner?.$nin) ? query.owner.$nin : [];
    query.owner = { $nin: [...new Set([...existing, ...filters.creators])] };
  }

  if (filters.videos.size) {
    const nor = [...filters.videos].map((k) => {
      const i = k.indexOf('/');
      return { owner: k.slice(0, i), permlink: k.slice(i + 1) };
    });
    query.$nor = (query.$nor || []).concat(nor);
  }
  return query;
}

/**
 * The creators `username` dismissed ("don't show this creator"), lowercased.
 * Empty when there is no viewer or the lookup fails (never breaks a feed).
 */
async function hiddenCreatorsOf(db, username) {
  if (!normUser(username)) return [];
  return [...(await getUserFilters(db, username)).creators];
}

/**
 * Drop a viewer's dismissed creators from a BROWSING query (audio, playlists,
 * shorts...), on `field` (default `owner`). Added as its own $and clause, so it
 * never clobbers an owner filter the route already has (warm-up caps, moderation).
 *
 * A dismissed creator disappears from every feed the viewer browses, whatever the
 * content type (owner, 2026-11-05). Callers skip it when the request names an
 * owner on purpose (their profile, one item): that is a visit, not a feed.
 */
async function excludeHiddenCreators(db, query, username, field = 'owner') {
  const creators = await hiddenCreatorsOf(db, username);
  if (creators.length) query.$and = [...(query.$and || []), { [field]: { $nin: creators } }];
  return query;
}

module.exports = {
  HIDDEN_VIDEOS, HIDDEN_CREATORS, MAX_HIDDEN_PER_LIST,
  normUser, ensureUserFilterIndexes, getUserFilters, applyUserFilters, applyUserFilterQuery,
  hiddenCreatorsOf, excludeHiddenCreators,
};
