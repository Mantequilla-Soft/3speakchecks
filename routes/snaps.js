// Community "snaps" — short WRITTEN posts a creator publishes to their followers.
//
// The snap is a real Hive comment (published client-side under @peak.snaps, the same
// container 3Speak shorts use). We index its permlink here so the profile's Community
// tab loads fast from Mongo instead of walking the chain.
//
// The post itself is the proof of authorship: POST /snaps just names a permlink, and
// we RE-FETCH it from Hive and store OUR read of it — so nobody can index a snap onto
// someone else's profile, and we never trust client-supplied body/title.

const express = require('express');
const dhive = require('@hiveio/dhive');
const { getDb } = require('../utils/db');
const { HIVE_RPC_ENDPOINTS } = require('../utils/config');
const { getFollowingList, fetchFollowerCounts } = require('../utils/hive');
const { parsePoll } = require('../utils/polls');

const { claimedUserOk } = require('../utils/claimedUser');

const router = express.Router();
const client = new dhive.Client(HIVE_RPC_ENDPOINTS);

const COLLECTION = 'community-snaps';
const HIDDEN_COLLECTION = 'snap-hidden';         // per-user hides — SEPARATE from video hides
const INTERACT_COLLECTION = 'snap-interactions';  // snaps a user has voted/commented on
const SNAP_APP = '3speak/snap'; // json_metadata.app our composer stamps on a snap
// Community posts only surface in the home feed while they're fresh.
const SNAP_FEED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const { getCached, invalidate: dropCache } = require('../utils/feedCache');
const { getHiddenSet } = require('../utils/hiddenCreators');
const { isNsfwEntry } = require('../utils/nsfwCreators');
const { SNAP_FEED_CACHE_MS, SNAP_FEED_MIN_FOLLOWERS, SNAP_FEED_ALWAYS_SHOW_FOLLOWED } = require('../utils/config');

// ── Caches ────────────────────────────────────────────────────────────────────
// Mongo is not in this datacentre and the round trip costs 110-390ms, which was the
// entire cost of this feed. The fresh snaps are cached whole. A signed-in viewer's
// hides and interactions are read for that viewer only (indexed on `user`, capped
// and projected) and cached per viewer, at most VIEWER_CACHE_MAX viewers at a time,
// so what one account writes never makes another viewer's request read more.
// Writes below drop the writer's own entry, so hiding a snap or interacting with one
// still takes effect on the very NEXT request; the TTL only bounds how stale a
// write made by another process can be.
const SNAPS_KEY = 'snaps:recent';
const VIEWER_CACHE_MAX = 2000;

// Bounds per account. Interactions and post hides only matter while the snap can
// be in the feed (7 days), so both expire a day after that (TTL on `at`); an
// interaction is only kept for a snap we index that is still in that window.
const MAX_INTERACTIONS_PER_USER = 1000;
const MAX_HIDES_PER_USER = 1000; // per type: posts, creators
const SNAP_ROW_KEEP_S = Math.round((7 + 1) * 24 * 60 * 60);

// An account (a `~handle` too) and a Hive permlink, so a row stays small.
const NAME_RE = /^~?[a-z0-9][a-z0-9.-]{0,31}$/;
const PERMLINK_RE = /^[a-z0-9][a-z0-9._-]{0,254}$/i;

// Widened by the TTL so a set built a minute ago still covers a window requested
// now; the exact cutoff is applied per request.
const loadSnaps = (db) => getCached(SNAPS_KEY, SNAP_FEED_CACHE_MS, () => db
  .collection(COLLECTION)
  .find({ created: { $gt: new Date(Date.now() - SNAP_FEED_MAX_AGE_MS - SNAP_FEED_CACHE_MS) } })
  .sort({ created: -1 })
  .toArray(), []);

// feedCache keys of the viewers cached now, oldest first.
const viewerKeys = new Set();
const viewerKey = (user) => `snaps:viewer:${user}`;

/** One viewer's hides and interactions: { hides: [{ type, owner, permlink }], keys: [] }. */
function loadViewer(db, user) {
  const key = viewerKey(user);
  if (!viewerKeys.has(key)) {
    if (viewerKeys.size >= VIEWER_CACHE_MAX) {
      const oldest = viewerKeys.values().next().value;
      viewerKeys.delete(oldest);
      dropCache(oldest);
    }
    viewerKeys.add(key);
  }
  return getCached(key, SNAP_FEED_CACHE_MS, async () => {
    const [hides, interactions] = await Promise.all([
      db.collection(HIDDEN_COLLECTION)
        .find({ user }, { projection: { _id: 0, type: 1, owner: 1, permlink: 1 }, limit: 2 * MAX_HIDES_PER_USER }).toArray(),
      db.collection(INTERACT_COLLECTION)
        .find({ user }, { projection: { _id: 0, key: 1 }, limit: MAX_INTERACTIONS_PER_USER }).toArray(),
    ]);
    return { hides, keys: interactions.map((i) => i.key) };
  }, { hides: [], keys: [] });
}
const dropViewer = (user) => dropCache(viewerKey(user));

// Callers may ask for a TIGHTER window than the default (Discover only wants the
// last few days, so stale posts don't pad a browse surface). Clamped so a caller
// can narrow but never widen past the default.
function maxAgeMsFrom(req, defaultMs) {
  const h = parseFloat(req.query.maxAgeHours);
  if (!Number.isFinite(h) || h <= 0) return defaultMs;
  return Math.min(h * 60 * 60 * 1000, defaultMs);
}
const norm = (s) => String(s || '').trim().toLowerCase();

let _indexed = false;
async function ensureIndex() {
  if (_indexed) return;
  _indexed = true;
  const db = getDb();
  try { await db.collection(COLLECTION).createIndex({ owner: 1, created: -1 }); } catch (_) { /* best effort */ }
  try { await db.collection(COLLECTION).createIndex({ created: -1 }); } catch (_) { /* feed order */ }
  try { await db.collection(COLLECTION).createIndex({ community: 1, created: -1 }, { sparse: true }); } catch (_) { /* community tab */ }
  try { await db.collection(INTERACT_COLLECTION).createIndex({ user: 1 }); } catch (_) { /* per-user lookup */ }
  try { await db.collection(HIDDEN_COLLECTION).createIndex({ user: 1 }); } catch (_) { /* per-user lookup */ }
  try { await db.collection(INTERACT_COLLECTION).createIndex({ at: 1 }, { expireAfterSeconds: SNAP_ROW_KEEP_S }); } catch (_) { /* expiry */ }
  try {
    await db.collection(HIDDEN_COLLECTION).createIndex(
      { at: 1 },
      { expireAfterSeconds: SNAP_ROW_KEEP_S, partialFilterExpression: { type: 'post' } },
    );
  } catch (_) { /* expiry of post hides; creator hides stay */ }
}

function parseMeta(post) {
  try {
    return typeof post.json_metadata === 'string'
      ? JSON.parse(post.json_metadata || '{}')
      : (post.json_metadata || {});
  } catch (_) { return {}; }
}

// A snap is broadcast, then indexed a beat later — the RPC may not have it yet, so
// retry across the block time before giving up.
async function fetchPost(author, permlink, tries = 6, delayMs = 1500) {
  for (let i = 0; i < tries; i++) {
    try {
      const post = await client.database.call('get_content', [author, permlink]);
      if (post && post.author && String(post.permlink) === permlink) return post;
    } catch (_) { /* transient RPC error — retry */ }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}

/**
 * POST /snaps  { author, permlink }
 * Verify the on-chain snap and index it. Idempotent (re-index = refresh from chain).
 */
router.post('/snaps', async (req, res) => {
  try {
    const owner = norm(req.body?.author || req.body?.owner);
    const permlink = String(req.body?.permlink || '').trim();
    if (!owner || !permlink) {
      return res.status(400).json({ success: false, error: 'author and permlink are required' });
    }

    const post = await fetchPost(owner, permlink);
    if (!post || !post.author) {
      return res.status(404).json({ success: false, error: 'post not found on-chain (try again in a moment)' });
    }
    if (norm(post.author) !== owner) {
      return res.status(403).json({ success: false, error: 'author mismatch' });
    }
    const meta = parseMeta(post);
    if (String(meta.app || '') !== SNAP_APP) {
      return res.status(400).json({ success: false, error: 'not a 3Speak snap' });
    }

    await ensureIndex();
    const _id = `${owner}/${permlink}`;
    const doc = {
      owner,
      permlink,
      title: String(post.title || '').slice(0, 300),
      body: String(post.body || '').slice(0, 60000),
      tags: Array.isArray(meta.tags) ? meta.tags.filter((t) => typeof t === 'string').slice(0, 12) : [],
      image: Array.isArray(meta.image) && meta.image[0] ? String(meta.image[0]) : null,
      nsfw: Array.isArray(meta.tags) && meta.tags.includes('nsfw'),
      // Filed under a Hive community's Discussion tab. Read from OUR chain fetch,
      // like everything else here, so the client cannot file it anywhere else.
      community: /^hive-\d+$/.test(String(meta.community || '')) ? String(meta.community) : null,
      parentAuthor: post.parent_author || null,
      parentPermlink: post.parent_permlink || null,
      // Hive timestamps are UTC without a zone suffix.
      created: post.created ? new Date(`${post.created}Z`) : new Date(),
      indexedAt: new Date(),
    };
    // A poll (utils/polls.js) is fixed when the snap is first indexed: an edit
    // that changes the options after people voted must not move their votes.
    const poll = parsePoll(meta, doc.created);
    const update = poll ? { $set: doc, $setOnInsert: { poll } } : { $set: doc };
    await getDb().collection(COLLECTION).updateOne({ _id }, update, { upsert: true });
    if (poll) {
      const stored = await getDb().collection(COLLECTION).findOne({ _id }, { projection: { poll: 1 } });
      if (stored && stored.poll) doc.poll = stored.poll;
    }
    dropCache(SNAPS_KEY);      // a new snap must appear immediately, not in a minute
    res.json({ success: true, snap: { _id, ...doc } });
  } catch (err) {
    console.error('POST /snaps failed:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

/**
 * GET /snaps/community/:id?page=&limit=  — snaps filed under one Hive community
 * (the community page's Discussion tab), newest first, from every author.
 */
router.get('/snaps/community/:id', async (req, res) => {
  try {
    const community = String(req.params.id || '').trim();
    if (!/^hive-\d+$/.test(community)) {
      return res.status(400).json({ success: false, error: 'community id must look like "hive-<digits>"' });
    }
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    await ensureIndex();
    const col = getDb().collection(COLLECTION);
    const [snaps, total] = await Promise.all([
      col.find({ community }).sort({ created: -1 }).skip(skip).limit(limit).toArray(),
      col.countDocuments({ community }),
    ]);
    res.json({ success: true, snaps, page, limit, total, hasMore: skip + snaps.length < total });
  } catch (err) {
    console.error('GET /snaps/community/:id failed:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

/**
 * GET /snaps/:owner?page=&limit=  — the owner's snaps, newest first, for the tab.
 */
router.get('/snaps/:owner', async (req, res) => {
  try {
    const owner = norm(req.params.owner);
    if (!owner) return res.status(400).json({ success: false, error: 'owner required' });

    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    await ensureIndex();
    const col = getDb().collection(COLLECTION);
    const [snaps, total] = await Promise.all([
      col.find({ owner }).sort({ created: -1 }).skip(skip).limit(limit).toArray(),
      col.countDocuments({ owner }),
    ]);
    res.json({ success: true, snaps, page, limit, total, hasMore: skip + snaps.length < total });
  } catch (err) {
    console.error('GET /snaps/:owner failed:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// Spam filter for scope=all (Discover + New on the home page): snaps from accounts
// under SNAP_FEED_MIN_FOLLOWERS Hive followers stay off the main feed. They still
// show on the author's profile and community pages, which use other routes.
// scope=following needs no filter: the viewer chose to follow every author in it.
// Returns the owners to DROP, or null when nothing is filtered.
// Fails OPEN: an author whose count can't be read (Hive node down) is kept, so an
// RPC hiccup can't empty the feed.
async function ownersBelowFollowerThreshold(snaps, currentuser) {
  if (!SNAP_FEED_MIN_FOLLOWERS || !snaps.length) return null;
  const owners = [...new Set(snaps.map((sn) => sn.owner))];
  const [counts, followed] = await Promise.all([
    fetchFollowerCounts(owners, { missing: null, staleOnFailure: true }),
    SNAP_FEED_ALWAYS_SHOW_FOLLOWED && currentuser
      ? getFollowingList(currentuser).catch(() => null)
      : null,
  ]);
  const followedSet = new Set(followed || []);
  const drop = new Set(owners.filter((o) => {
    const n = counts.get(o);
    return n != null && n < SNAP_FEED_MIN_FOLLOWERS && !followedSet.has(o);
  }));
  return drop.size ? drop : null;
}

/**
 * GET /snaps-feed?scope=all|following&currentuser=&page=&limit=&nsfw=
 * Cross-author community-post feed for the home feed. Fresh (<7d) only.
 *   scope=following → only people `currentuser` follows (Interests + Follow sections)
 *   scope=all       → anyone with >= SNAP_FEED_MIN_FOLLOWERS followers, plus
 *                     people the viewer follows (Discover + New sections)
 * Excludes the viewer's snap-hidden posts/creators and the snaps they've already
 * voted/commented on (see POST /snaps/interaction). These filters are SEPARATE from
 * the video hide lists — a snap-hidden creator's videos are unaffected.
 */
router.get('/snaps-feed', async (req, res) => {
  try {
    const currentuser = norm(req.query.currentuser);
    const scope = req.query.scope === 'following' ? 'following' : 'all';
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;
    const db = getDb();
    await ensureIndex();

    let following = null;
    if (scope === 'following') {
      if (!currentuser) return res.json({ success: true, snaps: [], page, limit, hasMore: false });
      const list = await getFollowingList(currentuser);
      if (!list || !list.length) return res.json({ success: true, snaps: [], page, limit, hasMore: false });
      following = new Set(list);
    }

    // Per-viewer exclusions: hidden creators/posts + already-engaged snaps + the
    // viewer's OWN snaps (you see those on your profile's Community tab, not in
    // your own home feed).
    let hiddenCreators = null;
    let excludedKeys = null;
    if (currentuser) {
      const { hides, keys } = await loadViewer(db, currentuser);
      hiddenCreators = new Set([...hides.filter((h) => h.type === 'creator').map((h) => h.owner), currentuser]);
      excludedKeys = new Set([
        ...hides.filter((h) => h.type === 'post').map((h) => `${h.owner}/${h.permlink}`),
        ...keys,
      ]);
    }

    const cutoff = Date.now() - maxAgeMsFrom(req, SNAP_FEED_MAX_AGE_MS);
    const allowNsfw = req.query.nsfw === 'true';
    const all = await loadSnaps(db);
    // Moderation-hidden creators (contentcreators.hidden) are off every feed.
    const modHidden = await getHiddenSet(db);
    const candidates = all.filter((sn) => (
      new Date(sn.created).getTime() > cutoff
      && !modHidden.has(String(sn.owner || '').toLowerCase())
      && (allowNsfw || !isNsfwEntry(sn))
      && (!following || following.has(sn.owner))
      && (!hiddenCreators || !hiddenCreators.has(sn.owner))
      && (!excludedKeys || !excludedKeys.has(sn._id))
    ));
    const belowThreshold = scope === 'all'
      ? await ownersBelowFollowerThreshold(candidates, currentuser)
      : null;
    const matching = belowThreshold
      ? candidates.filter((sn) => !belowThreshold.has(sn.owner))
      : candidates;

    res.json({
      success: true,
      // An NSFW creator's snaps carry nsfw: true, whatever their tags say.
      snaps: matching.slice(skip, skip + limit).map((sn) => (sn.nsfw !== true && isNsfwEntry(sn) ? { ...sn, nsfw: true } : sn)),
      page,
      limit,
      hasMore: matching.length > skip + limit,
    });
  } catch (err) {
    console.error('GET /snaps-feed failed:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

const atCap = (res) => res.status(409).json({ success: false, error: 'Too many saved here. Undo some first.', code: 'limit' });

/** Is a new row under `filter` over `cap`? (An existing row `_id` is always fine.) */
async function overCap(col, filter, cap, _id) {
  const held = await col.countDocuments(filter, { limit: cap });
  return held >= cap && !(await col.findOne({ _id }, { projection: { _id: 1 } }));
}

/**
 * POST /snaps/interaction { user, author, permlink }
 * Record that `user` voted or commented on a snap, so it stops surfacing in their
 * home feed. Idempotent; fire-and-forget from the client. Only for a snap we index
 * that can still be in the feed (else `recorded: false`, nothing stored); the row
 * expires with the feed window. Acts for `user` (utils/claimedUser.js).
 */
router.post('/snaps/interaction', async (req, res) => {
  try {
    const user = norm(req.body?.user);
    const owner = norm(req.body?.author || req.body?.owner);
    const permlink = String(req.body?.permlink || '').trim();
    if (!user || !owner || !permlink) {
      return res.status(400).json({ success: false, error: 'user, author and permlink are required' });
    }
    if (!NAME_RE.test(user) || !NAME_RE.test(owner) || !PERMLINK_RE.test(permlink)) {
      return res.status(400).json({ success: false, error: 'invalid user, author or permlink' });
    }
    if (!(await claimedUserOk(req, res, user))) return undefined;
    const key = `${owner}/${permlink}`;
    const db = getDb();
    const indexed = await db.collection(COLLECTION).findOne({ _id: key }, { projection: { created: 1 } });
    if (!indexed || !(new Date(indexed.created).getTime() > Date.now() - SNAP_FEED_MAX_AGE_MS)) {
      return res.json({ success: true, recorded: false });
    }
    const _id = `${user}:${key}`;
    const col = db.collection(INTERACT_COLLECTION);
    if (await overCap(col, { user }, MAX_INTERACTIONS_PER_USER, _id)) return atCap(res);
    await col.updateOne({ _id }, { $set: { user, key, at: new Date() } }, { upsert: true });
    dropViewer(user);   // the snap must stop surfacing on the NEXT request
    res.json({ success: true });
  } catch (err) {
    console.error('POST /snaps/interaction failed:', err);
    res.status(500).json({ success: false, error: 'internal error' });
  }
});

// ── Per-user snap hides (community posts only; separate from video hides) ──────
// Acts for `user` (utils/claimedUser.js). Post hides expire with the feed window;
// at most MAX_HIDES_PER_USER of each type per account.
async function setHide(req, res, { user, owner, permlink, type, remove }) {
  if (!user || !owner || (type === 'post' && !permlink)) {
    return res.status(400).json({ success: false, error: 'missing fields' });
  }
  if (!NAME_RE.test(user) || !NAME_RE.test(owner) || (type === 'post' && !PERMLINK_RE.test(permlink))) {
    return res.status(400).json({ success: false, error: 'invalid fields' });
  }
  if (!(await claimedUserOk(req, res, user))) return undefined;
  const _id = type === 'post' ? `${user}:post:${owner}/${permlink}` : `${user}:creator:${owner}`;
  try {
    const col = getDb().collection(HIDDEN_COLLECTION);
    if (remove) await col.deleteOne({ _id });
    else {
      if (await overCap(col, { user, type }, MAX_HIDES_PER_USER, _id)) return atCap(res);
      await col.updateOne({ _id }, { $set: { user, type, owner, permlink: type === 'post' ? permlink : null, at: new Date() } }, { upsert: true });
    }
  } catch (err) {
    console.error('snap hide failed:', err);
    return res.status(500).json({ success: false, error: 'internal error' });
  }
  dropViewer(user);       // hiding must take effect on the NEXT request
  return res.json({ success: true });
}

router.post('/snaps/hide', (req, res) =>
  setHide(req, res, { user: norm(req.body?.user), owner: norm(req.body?.author || req.body?.owner), permlink: String(req.body?.permlink || '').trim(), type: 'post', remove: false }));
router.delete('/snaps/hide', (req, res) =>
  setHide(req, res, { user: norm(req.body?.user), owner: norm(req.body?.author || req.body?.owner), permlink: String(req.body?.permlink || '').trim(), type: 'post', remove: true }));
router.post('/snaps/hide-creator', (req, res) =>
  setHide(req, res, { user: norm(req.body?.user), owner: norm(req.body?.author || req.body?.owner), type: 'creator', remove: false }));
router.delete('/snaps/hide-creator', (req, res) =>
  setHide(req, res, { user: norm(req.body?.user), owner: norm(req.body?.author || req.body?.owner), type: 'creator', remove: true }));

module.exports = router;
