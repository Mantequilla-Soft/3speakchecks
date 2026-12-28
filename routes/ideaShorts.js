const express = require('express');
const router = express.Router();
const { getDb } = require('../utils/db');
const { IDEA_SHORTS_COLLECTION, IDEA_SHORTS_SEEN_COLLECTION, IDEA_SHORTS_CACHE_MS } = require('../utils/config');
const { proveProgressUser } = require('../utils/progressVouch');
const { ideaAssetUrl } = require('../utils/adGateways');

/* ────────────────────────────────────────────────────────────────────
 * Ideas: short videos of practical ideas (how to, try this, a better way),
 * made from Wikipedia articles by the 3speak-idea-shiller pipeline and stored
 * in IDEA_SHORTS_COLLECTION. There is no Hive post behind one: no author, no
 * votes, no comments, no payout. The script is written by AI and checked
 * against its article; the video says so itself. They are NOT AI-flagged
 * content (owner, 2026-12-27), so no `aiGenerated` flag goes out with them.
 *
 * GET  /idea-shorts?limit=&exclude=a,b&interests=x,y
 *      Live ideas for the shorts feed to mix in. Ideas matching one of
 *      `interests` come first, then the newest. `exclude` drops ids the page
 *      already has or has seen.
 * GET  /idea-shorts/:id
 *      One live idea, seen or not: the shared link to an idea
 *      (3speak.tv/shorts?idea=<id>), which "Record your take" posts carry.
 * POST /idea-shorts/unseen  { user?, signature?, timestamp?, exclude?, limit? }
 *      The Ideas tab: live ideas this viewer has not seen yet. With the session
 *      vouch, the ideas recorded as seen for that account are left out too
 *      (`synced: true`); without it only `exclude` (the page's own list) counts.
 * POST /idea-shorts/seen    { user, signature, timestamp, id }
 *      Remembers that this account saw an idea, so the Ideas tab skips it on
 *      every device. The site only sends it for viewers who left watch history
 *      on; it is part of their watch history (GDPR scope `watch_history`).
 * ──────────────────────────────────────────────────────────────────── */

const ID_RE = /^idea-[a-z0-9-]{3,90}$/;
const MAX_LIMIT = 30;
const MAX_EXCLUDE = 500;
const POOL_SIZE = 300;

const clampLimit = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_LIMIT) : d;
};
const idList = (v) => {
  const raw = Array.isArray(v) ? v : String(v || '').split(',');
  return [...new Set(raw.map((s) => String(s).trim()).filter((s) => ID_RE.test(s)))].slice(0, MAX_EXCLUDE);
};
const wordList = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9-]{2,40}$/.test(s)).slice(0, 20);

/** A stored idea as the page uses it. Asset urls are built here, never stored. */
function card(doc) {
  const cid = doc.video && doc.video.manifestCid;
  if (!cid) return null;
  return {
    id: doc._id,
    title: doc.title || '',
    kind: doc.kind || '',
    kicker: doc.kicker || '',
    interests: Array.isArray(doc.interests) ? doc.interests : [],
    durationSec: (doc.video && doc.video.durationSec) || null,
    manifestUrl: ideaAssetUrl(cid, 'manifest.m3u8'),
    thumbnailUrl: ideaAssetUrl(cid, 'thumb.jpg'),
    posterUrl: ideaAssetUrl(cid, 'poster.jpg'),
    subtitlesUrl: ideaAssetUrl(cid, 'subtitles.vtt'),
    source: doc.source ? {
      title: doc.source.title || '',
      url: doc.source.permalink || doc.source.url || '',
      license: doc.source.license || '',
    } : null,
    license: doc.license || '',
    credit: Array.isArray(doc.credit) ? doc.credit : [],
    publishedAt: doc.publishedAt || null,
  };
}

// The live list changes a few times a day at most, so one read serves everyone
// for IDEA_SHORTS_CACHE_MS.
let pool = { at: 0, items: [] };
const LIVE = { status: 'live', 'video.manifestCid': { $type: 'string' } };
const PROJECTION = { title: 1, kind: 1, kicker: 1, interests: 1, video: 1, source: 1, license: 1, credit: 1, publishedAt: 1 };
async function livePool() {
  if (Date.now() - pool.at < IDEA_SHORTS_CACHE_MS) return pool.items;
  const docs = await getDb().collection(IDEA_SHORTS_COLLECTION)
    .find(LIVE, { projection: PROJECTION })
    .sort({ publishedAt: -1 })
    .limit(POOL_SIZE)
    .toArray();
  pool = { at: Date.now(), items: docs.map(card).filter(Boolean) };
  return pool.items;
}

/** Interest matches first (most matches first), then newest; order otherwise kept. */
function rank(items, interests) {
  if (!interests.length) return items;
  const want = new Set(interests);
  const score = (it) => it.interests.filter((i) => want.has(i)).length;
  return items.map((it, i) => ({ it, i, s: score(it) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.it);
}

router.get('/idea-shorts', async (req, res) => {
  const limit = clampLimit(req.query.limit, 12);
  const skip = new Set(idList(req.query.exclude));
  const items = rank((await livePool()).filter((it) => !skip.has(it.id)), wordList(req.query.interests));
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ success: true, ideas: items.slice(0, limit) });
});

// One idea by id, for a shared link. The pool holds the newest ones; an older
// idea is read on its own. `unseen` and `seen` never reach here: they are POST
// routes, and the id pattern turns a GET for either away.
router.get('/idea-shorts/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id)) return res.status(400).json({ success: false, error: 'Bad id' });
  let it = (await livePool()).find((x) => x.id === id) || null;
  if (!it) {
    const doc = await getDb().collection(IDEA_SHORTS_COLLECTION).findOne({ _id: id, ...LIVE }, { projection: PROJECTION });
    it = doc ? card(doc) : null;
  }
  if (!it) return res.status(404).json({ success: false, error: 'No such idea' });
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ success: true, idea: it });
});

async function seenIds(user) {
  const rows = await getDb().collection(IDEA_SHORTS_SEEN_COLLECTION)
    .find({ user }, { projection: { idea: 1 } })
    .sort({ at: -1 })
    .limit(5000)
    .toArray();
  return rows.map((r) => r.idea);
}

router.post('/idea-shorts/unseen', express.json({ limit: '24kb' }), async (req, res) => {
  const b = req.body || {};
  res.set('Cache-Control', 'no-store');
  const limit = clampLimit(b.limit, 20);
  const skip = new Set(idList(b.exclude));
  const user = b.user ? await proveProgressUser(b) : null;
  if (user) for (const id of await seenIds(user)) skip.add(id);
  const items = rank((await livePool()).filter((it) => !skip.has(it.id)), wordList(b.interests));
  res.json({ success: true, synced: !!user, ideas: items.slice(0, limit), more: items.length > limit });
});

// A page cannot record more than this many ideas an hour for one account.
const seenBrake = new Map();
function tooManySeen(user) {
  const now = Date.now();
  const list = (seenBrake.get(user) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (list.length >= 600) return true;
  list.push(now);
  seenBrake.set(user, list);
  if (seenBrake.size > 5000) seenBrake.delete(seenBrake.keys().next().value);
  return false;
}

let indexed = false;
async function ensureIndexes(coll) {
  if (indexed) return;
  indexed = true;
  // A seen mark is only useful for so long: after a year an idea may be worth seeing again.
  await Promise.all([
    coll.createIndex({ user: 1, at: -1 }),
    coll.createIndex({ at: 1 }, { expireAfterSeconds: 365 * 24 * 3600 }),
  ]).catch((err) => { indexed = false; console.error('[idea-shorts] index:', err && err.message); });
}

router.post('/idea-shorts/seen', express.json({ limit: '2kb' }), async (req, res) => {
  const b = req.body || {};
  const user = await proveProgressUser(b);
  if (!user) return res.status(401).json({ success: false, error: 'Invalid signature' });
  const id = String(b.id || '');
  if (!ID_RE.test(id)) return res.status(400).json({ success: false, error: 'Bad id' });
  if (tooManySeen(user)) return res.status(429).json({ success: false, error: 'Too many' });
  res.set('Cache-Control', 'no-store');
  const exists = (await livePool()).some((it) => it.id === id)
    || !!(await getDb().collection(IDEA_SHORTS_COLLECTION).findOne({ _id: id, status: 'live' }, { projection: { _id: 1 } }));
  if (!exists) return res.status(404).json({ success: false, error: 'No such idea' });
  const coll = getDb().collection(IDEA_SHORTS_SEEN_COLLECTION);
  await ensureIndexes(coll);
  await coll.updateOne(
    { _id: `${user}:${id}` },
    { $set: { user, idea: id, at: new Date() } },
    { upsert: true },
  );
  res.json({ success: true });
});

/** For tests: forget the cached pool. */
router._resetPool = () => { pool = { at: 0, items: [] }; indexed = false; seenBrake.clear(); };

module.exports = router;
