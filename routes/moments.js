/**
 * Moments (utils/moments.js): parts of videos people saved into named stashes.
 *
 *   POST /moments/register { author, permlink, expect? }   (the moment's comment)
 *       Called by 3speak.tv right after it posts or edits the comment. Reads the
 *       comment and its video from Hive and indexes what they say. No signature:
 *       a row only repeats the comment's own claim, so forging one means posting
 *       as that account. 404 + retry while a fresh comment is not readable yet.
 *       A comment that is no moment (any more) loses its row. `expect: 'removed'`
 *       is sent after taking a moment out of a stash: 409 + retry while the node
 *       still answers with the comment from before.
 *
 *   GET /moments/user/:user                  { stashes: [{ key, name, count, followers, latest, covers }], saved }
 *       `saved`: how many moments other people saved from this account's videos.
 *   GET /moments/stash/:user/:key?page=&limit=   { stash, items, page, hasMore }
 *   GET /moments/saved/:user?page=&limit=    { items, page, hasMore }: those moments
 *       Public. Moments by, or from the videos of, hidden creators are left out,
 *       and NSFW videos unless ?nsfw=true.
 *
 *   GET /moments/recent?currentuser=         { stashes, quotes } of the last 30 days
 *       For the home page: one row per stash with its newest moment, and the quote
 *       cards (community snaps, lib/quoteCard.js on the site). The home feed's spam
 *       rule applies as in /snaps-feed: authors with SNAP_FEED_MIN_FOLLOWERS
 *       followers, the ones `currentuser` follows, and `currentuser` themselves.
 *
 *   PUT /moments/follow { user, owner, stash, follow }      (session vouch)
 *   GET /moments/following/:user                            (session vouch)
 *       { stashes: [...as above, with owner], items: the newest moments in them }
 */
const express = require('express');
const { getDb } = require('../utils/db');
const { hiveRpcBatch, fetchFollowerCounts, getFollowingList } = require('../utils/hive');
const { getCached, invalidate } = require('../utils/feedCache');
const { hiddenListSync, isHiddenSync } = require('../utils/hiddenCreators');
const { nsfwCreatorListSync } = require('../utils/nsfwCreators');
const { claimedUserOk } = require('../utils/claimedUser');
const { ENABLE_MONGO_WRITES, SNAP_FEED_MIN_FOLLOWERS, SNAP_FEED_ALWAYS_SHOW_FOLLOWED } = require('../utils/config');
const { ACCOUNT_RE, PERMLINK_RE } = require('../utils/derivedSource');
const {
  MOMENTS, FOLLOWS, momentOf, momentRow, videoRecord, stashKey, ensureIndexes,
} = require('../utils/moments');

const router = express.Router();

const PAGE_DEFAULT = 24;
const PAGE_MAX = 50;
const MAX_STASHES = 100;
const MAX_FOLLOWS = 300;
const FEED_ITEMS = 40;
const COVERS = 3;
const RECENT_KEY = 'moments:recent';
const RECENT_MS = 60 * 1000;
const RECENT_DAYS = 30;
const RECENT_ROWS = 24;

const name = (v) => String(v || '').trim().toLowerCase().replace(/^@/, '');
const fail = (res, status, error, extra = {}) => res.status(status).json({ success: false, error, ...extra });
const crash = (res, what, err) => {
  console.error(`[moments] ${what} failed:`, err);
  fail(res, 500, 'Internal server error');
};

/** What a reader may see: nothing by or from a hidden creator, no NSFW unless asked for. */
function visible(req) {
  const hidden = hiddenListSync();
  const allowNsfw = req.query.nsfw === 'true';
  const sources = allowNsfw ? hidden : [...hidden, ...nsfwCreatorListSync()];
  return {
    ...(allowNsfw ? {} : { nsfw: { $ne: true } }),
    ...(sources.length ? { source_author: { $nin: sources } } : {}),
  };
}

/** Moments other people saved from `user`'s videos, or null when this reader sees none of them. */
function savedFrom(req, user) {
  const allowNsfw = req.query.nsfw === 'true';
  if (isHiddenSync(user) || (!allowNsfw && nsfwCreatorListSync().includes(user))) return null;
  return { source_author: user, author: { $nin: [...hiddenListSync(), user] }, ...(allowNsfw ? {} : { nsfw: { $ne: true } }) };
}

function paging(req) {
  const limit = Math.min(PAGE_MAX, Math.max(1, parseInt(req.query.limit, 10) || PAGE_DEFAULT));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  return { page, limit, skip: (page - 1) * limit };
}

const ITEM_FIELDS = { _id: 0, updated_at: 0, nsfw: 0 };

/** One row per stash of the moments `match` finds, the one added to last first. */
async function stashesOf(db, match) {
  const rows = await db.collection(MOMENTS).aggregate([
    { $match: match },
    { $sort: { created: -1 } },
    {
      $group: {
        _id: { owner: '$author', key: '$stash_key' },
        // The newest moment's spelling: "creator tips" and "Creator tips" are one stash.
        name: { $first: '$stash' },
        latest: { $first: '$created' },
        count: { $sum: 1 },
        covers: { $push: '$video.thumbnail' },
      },
    },
    { $sort: { latest: -1, '_id.key': 1 } },
    { $limit: MAX_STASHES },
    { $project: { _id: 0, owner: '$_id.owner', key: '$_id.key', name: 1, latest: 1, count: 1, covers: { $slice: ['$covers', 12] } } },
  ]).toArray();
  if (!rows.length) return rows;
  const counts = await db.collection(FOLLOWS).aggregate([
    { $match: { $or: rows.map((r) => ({ owner: r.owner, stash_key: r.key })) } },
    { $group: { _id: { owner: '$owner', key: '$stash_key' }, n: { $sum: 1 } } },
  ]).toArray();
  const byKey = new Map(counts.map((f) => [`${f._id.owner}/${f._id.key}`, f.n]));
  return rows.map((r) => ({
    ...r,
    covers: [...new Set(r.covers.filter(Boolean))].slice(0, COVERS),
    followers: byKey.get(`${r.owner}/${r.key}`) || 0,
  }));
}

router.post('/moments/register', async (req, res) => {
  if (!ENABLE_MONGO_WRITES) return fail(res, 503, 'Writes disabled');
  const author = name(req.body?.author);
  const permlink = String(req.body?.permlink || '');
  if (!ACCOUNT_RE.test(author) || !PERMLINK_RE.test(permlink)) return fail(res, 400, 'invalid author or permlink');
  try {
    const content = (a, p) => ({ jsonrpc: '2.0', id: 0, method: 'condenser_api.get_content', params: [a, p] });
    const [r] = await hiveRpcBatch([content(author, permlink)]);
    const post = r?.result;
    const db = getDb();
    const key = { author, permlink };
    if (!post?.author) {
      // No answer at all is a node problem, not a missing comment.
      if (post && req.body?.expect === 'removed') {
        await db.collection(MOMENTS).deleteOne(key);
        return res.json({ success: true, removed: true });
      }
      return fail(res, 404, 'comment not found yet', { retry: true });
    }
    if (post.author !== author) return fail(res, 400, 'author mismatch');

    const isMoment = !!momentOf(post);
    if (isMoment && req.body?.expect === 'removed') return fail(res, 409, 'the edit is not readable yet', { retry: true });
    let row = null;
    if (isMoment) {
      const [s] = await hiveRpcBatch([content(post.parent_author, post.parent_permlink)]);
      if (!s?.result?.author) return fail(res, 404, 'video not found', { retry: true });
      row = momentRow(post, s.result, await videoRecord(db, post.parent_author, post.parent_permlink));
    }
    await ensureIndexes(db);
    invalidate(RECENT_KEY); // a new moment shows on the home page at once
    if (!row) {
      const { deletedCount } = await db.collection(MOMENTS).deleteOne(key);
      if (deletedCount || req.body?.expect === 'removed') return res.json({ success: true, removed: true });
      return fail(res, 400, 'not a moment');
    }
    await db.collection(MOMENTS).updateOne(key, { $set: { ...row, updated_at: new Date() } }, { upsert: true });
    return res.json({ success: true, moment: row });
  } catch (err) { return crash(res, 'register', err); }
});

router.get('/moments/user/:user', async (req, res) => {
  const user = name(req.params.user);
  if (!ACCOUNT_RE.test(user)) return fail(res, 400, 'invalid account');
  try {
    if (isHiddenSync(user)) return res.json({ success: true, stashes: [], saved: 0 });
    const db = getDb();
    await ensureIndexes(db);
    const from = savedFrom(req, user);
    const [stashes, saved] = await Promise.all([
      stashesOf(db, { author: user, ...visible(req) }),
      from ? db.collection(MOMENTS).countDocuments(from) : 0,
    ]);
    return res.json({ success: true, stashes, saved });
  } catch (err) { return crash(res, 'stashes', err); }
});

router.get('/moments/saved/:user', async (req, res) => {
  const user = name(req.params.user);
  if (!ACCOUNT_RE.test(user)) return fail(res, 400, 'invalid account');
  const { page, limit, skip } = paging(req);
  try {
    const db = getDb();
    await ensureIndexes(db);
    const match = savedFrom(req, user);
    const rows = match ? await db.collection(MOMENTS).find(match, { projection: ITEM_FIELDS })
      .sort({ created: -1, permlink: 1 }).skip(skip).limit(limit + 1).toArray() : [];
    return res.json({ success: true, items: rows.slice(0, limit), page, hasMore: rows.length > limit });
  } catch (err) { return crash(res, 'saved', err); }
});

/** The words of a quote card's snap: the line itself and what its poster wrote above the picture. */
function quoteText(body) {
  const lines = String(body || '').split('\n').map((l) => l.trim());
  const line = lines.find((l) => /^>\s*\S/.test(l));
  const words = lines.slice(0, Math.max(0, lines.findIndex((l) => l.startsWith('![')))).filter(Boolean).join(' ');
  return { line: line ? line.replace(/^>\s*/, '').slice(0, 300) : '', words: words.slice(0, 300) };
}

/** Everything new, for every viewer: hidden, NSFW and follower rules come after. */
async function loadRecent() {
  const db = getDb();
  await ensureIndexes(db);
  const since = new Date(Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000);
  const [rows, snaps] = await Promise.all([
    db.collection(MOMENTS).find({ created: { $gt: since } }, { projection: { _id: 0, updated_at: 0 } }).sort({ created: -1 }).limit(300).toArray(),
    db.collection('community-snaps').find(
      { created: { $gt: since }, tags: 'quote' },
      { projection: { owner: 1, permlink: 1, body: 1, image: 1, nsfw: 1, created: 1 } },
    ).sort({ created: -1 }).limit(60).toArray(),
  ]);
  const sources = snaps.length ? await db.collection('derived-content').find(
    { kind: 'quote', $or: snaps.map((s) => ({ author: s.owner, permlink: s.permlink })) },
    { projection: { _id: 0, author: 1, permlink: 1, source_author: 1, source_permlink: 1, start: 1 } },
  ).toArray() : [];
  const bySnap = new Map(sources.map((d) => [`${d.author}/${d.permlink}`, d]));
  const quotes = snaps.map((s) => {
    const d = bySnap.get(`${s.owner}/${s.permlink}`);
    const text = quoteText(s.body);
    if (!d || !text.line) return null;
    return {
      author: s.owner, permlink: s.permlink, ...text, image: s.image, created: s.created, nsfw: !!s.nsfw,
      source_author: d.source_author, source_permlink: d.source_permlink, start: d.start ?? null,
    };
  }).filter(Boolean);
  const authors = [...new Set([...rows, ...quotes].map((r) => r.author))];
  // A count Hive did not answer with is null and passes, as in the snaps feed.
  const followers = SNAP_FEED_MIN_FOLLOWERS && authors.length ? await fetchFollowerCounts(authors, { missing: null, staleOnFailure: true }) : new Map();
  const small = new Set(authors.filter((a) => followers.get(a) != null && followers.get(a) < SNAP_FEED_MIN_FOLLOWERS));
  return { rows, quotes, small };
}

router.get('/moments/recent', async (req, res) => {
  try {
    const viewer = ACCOUNT_RE.test(name(req.query.currentuser)) ? name(req.query.currentuser) : null;
    const { rows, quotes, small } = await getCached(RECENT_KEY, RECENT_MS, loadRecent, { rows: [], quotes: [], small: new Set() });
    const followed = new Set(small.size && viewer && SNAP_FEED_ALWAYS_SHOW_FOLLOWED ? (await getFollowingList(viewer).catch(() => null)) || [] : []);
    const allowNsfw = req.query.nsfw === 'true';
    const hidden = new Set(hiddenListSync());
    const adult = new Set(allowNsfw ? [] : nsfwCreatorListSync());
    const shown = (r) => !hidden.has(r.author) && !hidden.has(r.source_author)
      && (allowNsfw || (!r.nsfw && !adult.has(r.source_author)))
      && (!small.has(r.author) || r.author === viewer || followed.has(r.author));
    // One row per stash, so ten saves in a row are not ten rows.
    const stashes = new Map();
    for (const { nsfw: _n, ...m } of rows.filter(shown)) {
      const key = `${m.author}/${m.stash_key}`;
      const s = stashes.get(key);
      if (s) s.added += 1; else stashes.set(key, { owner: m.author, key: m.stash_key, name: m.stash, added: 1, moment: m });
    }
    return res.json({
      success: true,
      stashes: [...stashes.values()].slice(0, RECENT_ROWS),
      quotes: quotes.filter(shown).slice(0, RECENT_ROWS).map(({ nsfw: _n, ...q }) => q),
    });
  } catch (err) { return crash(res, 'recent', err); }
});

router.get('/moments/stash/:user/:key', async (req, res) => {
  const user = name(req.params.user);
  const key = stashKey(req.params.key);
  if (!ACCOUNT_RE.test(user) || !key) return fail(res, 400, 'invalid stash');
  const { page, limit, skip } = paging(req);
  try {
    const db = getDb();
    await ensureIndexes(db);
    const match = { author: user, stash_key: key, ...visible(req) };
    const [stash] = isHiddenSync(user) ? [] : await stashesOf(db, match);
    if (!stash) return fail(res, 404, 'no such stash');
    const items = await db.collection(MOMENTS).find(match, { projection: ITEM_FIELDS })
      .sort({ created: -1, permlink: 1 }).skip(skip).limit(limit).toArray();
    return res.json({ success: true, stash, items, page, hasMore: skip + items.length < stash.count });
  } catch (err) { return crash(res, 'stash', err); }
});

router.put('/moments/follow', async (req, res) => {
  if (!ENABLE_MONGO_WRITES) return fail(res, 503, 'Writes disabled');
  const user = name(req.body?.user);
  const owner = name(req.body?.owner);
  const key = stashKey(req.body?.stash);
  const follow = req.body?.follow;
  if (!ACCOUNT_RE.test(user) || !ACCOUNT_RE.test(owner) || !key || typeof follow !== 'boolean') return fail(res, 400, 'invalid request');
  if (user === owner) return fail(res, 400, 'this stash is yours');
  try {
    if (!(await claimedUserOk(req, res, user, { always: true }))) return undefined;
    const db = getDb();
    await ensureIndexes(db);
    const row = { user, owner, stash_key: key };
    if (!follow) {
      await db.collection(FOLLOWS).deleteOne(row);
    } else {
      if (isHiddenSync(owner) || !(await db.collection(MOMENTS).findOne({ author: owner, stash_key: key }, { projection: { _id: 1 } }))) {
        return fail(res, 404, 'no such stash');
      }
      if (await db.collection(FOLLOWS).countDocuments({ user }, { limit: MAX_FOLLOWS }) >= MAX_FOLLOWS) {
        return fail(res, 409, 'too many stashes followed', { code: 'limit' });
      }
      await db.collection(FOLLOWS).updateOne(row, { $setOnInsert: { at: new Date() } }, { upsert: true });
    }
    const followers = await db.collection(FOLLOWS).countDocuments({ owner, stash_key: key });
    return res.json({ success: true, following: follow, followers });
  } catch (err) { return crash(res, 'follow', err); }
});

router.get('/moments/following/:user', async (req, res) => {
  const user = name(req.params.user);
  if (!ACCOUNT_RE.test(user)) return fail(res, 400, 'invalid account');
  try {
    if (!(await claimedUserOk(req, res, user, { always: true }))) return undefined;
    const db = getDb();
    await ensureIndexes(db);
    const follows = (await db.collection(FOLLOWS).find({ user }).sort({ at: -1 }).limit(MAX_FOLLOWS).toArray())
      .filter((f) => !isHiddenSync(f.owner));
    if (!follows.length) return res.json({ success: true, stashes: [], items: [] });
    const match = { $or: follows.map((f) => ({ author: f.owner, stash_key: f.stash_key })), ...visible(req) };
    const [stashes, items] = await Promise.all([
      stashesOf(db, match),
      db.collection(MOMENTS).find(match, { projection: ITEM_FIELDS }).sort({ created: -1, permlink: 1 }).limit(FEED_ITEMS).toArray(),
    ]);
    return res.json({ success: true, stashes, items });
  } catch (err) { return crash(res, 'following', err); }
});

module.exports = router;
