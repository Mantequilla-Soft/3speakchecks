/**
 * Per-user feed suppression API — "not interested" and "don't show this creator".
 *
 * The caller names its own account (`username`). These lists only ever remove
 * content from that account's own feeds, but they are that account's own state:
 * reading or changing them needs proof of the account (utils/claimedUser.js, the
 * site's session vouch). CLAIMED_USER_PROOF=log still takes an unproven request
 * and logs it; enforce refuses it.
 *
 * Each list holds at most MAX_HIDDEN_PER_LIST rows per account, so a feed never
 * reads more than that for one viewer.
 *
 * Route names deliberately avoid words ad-blockers filter on (no "ads", "track",
 * "analytics"). Everything is idempotent so a double-tap is harmless.
 */
const express = require('express');
const router = express.Router();
const { getDb } = require('../utils/db');
const {
  HIDDEN_VIDEOS, HIDDEN_CREATORS, MAX_HIDDEN_PER_LIST, normUser,
} = require('../utils/userFilters');
const { claimedUserOk } = require('../utils/claimedUser');

const bad = (res, msg) => res.status(400).json({ success: false, error: msg });

// An account (a `~handle` too: warm-up accounts), and a video's permlink.
const NAME_RE = /^~?[a-z0-9][a-z0-9.-]{1,31}$/;
const PERMLINK_RE = /^[a-z0-9][a-z0-9._-]{0,254}$/i;
const namesOk = (...names) => names.every((n) => NAME_RE.test(n));

/**
 * Upsert one row of `username`'s list unless the list is full. False (and a
 * 409 sent) when it is full and the row is new.
 */
async function addCapped(res, coll, username, _id, doc) {
  const col = getDb().collection(coll);
  const held = await col.countDocuments({ username }, { limit: MAX_HIDDEN_PER_LIST });
  if (held >= MAX_HIDDEN_PER_LIST && !(await col.findOne({ _id }, { projection: { _id: 1 } }))) {
    res.status(409).json({ success: false, error: `You can hide at most ${MAX_HIDDEN_PER_LIST} here. Unhide some first.`, code: 'limit' });
    return false;
  }
  await col.updateOne({ _id }, { $set: doc, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
  return true;
}

// ── "Not interested" — hide ONE video from every feed ────────────────────────
router.post('/user/hide-video', async (req, res) => {
  try {
    const username = normUser(req.body.username);
    const owner = normUser(req.body.owner || req.body.author);
    const permlink = String(req.body.permlink || '').trim();
    if (!username || !owner || !permlink) return bad(res, 'username, owner and permlink are required');
    if (!namesOk(username, owner) || !PERMLINK_RE.test(permlink)) return bad(res, 'invalid username, owner or permlink');
    if (!(await claimedUserOk(req, res, username))) return undefined;

    if (!(await addCapped(res, HIDDEN_VIDEOS, username, `${username}:${owner}:${permlink}`, { username, owner, permlink }))) return undefined;
    res.json({ success: true, hidden: true });
  } catch (e) {
    console.error('hide-video failed:', e && e.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

router.delete('/user/hide-video', async (req, res) => {
  try {
    const username = normUser(req.body.username);
    const owner = normUser(req.body.owner || req.body.author);
    const permlink = String(req.body.permlink || '').trim();
    if (!username || !owner || !permlink) return bad(res, 'username, owner and permlink are required');
    if (!(await claimedUserOk(req, res, username))) return undefined;

    await getDb().collection(HIDDEN_VIDEOS).deleteOne({ _id: `${username}:${owner}:${permlink}` });
    res.json({ success: true, hidden: false });
  } catch (e) {
    console.error('unhide-video failed:', e && e.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ── "Don't show this creator" — hide EVERY video by an author ────────────────
router.post('/user/hide-creator', async (req, res) => {
  try {
    const username = normUser(req.body.username);
    const creator = normUser(req.body.creator);
    if (!username || !creator) return bad(res, 'username and creator are required');
    if (username === creator) return bad(res, 'you cannot hide yourself');
    if (!namesOk(username, creator)) return bad(res, 'invalid username or creator');
    if (!(await claimedUserOk(req, res, username))) return undefined;

    if (!(await addCapped(res, HIDDEN_CREATORS, username, `${username}:${creator}`, { username, creator }))) return undefined;
    res.json({ success: true, hidden: true });
  } catch (e) {
    console.error('hide-creator failed:', e && e.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

router.delete('/user/hide-creator', async (req, res) => {
  try {
    const username = normUser(req.body.username);
    const creator = normUser(req.body.creator);
    if (!username || !creator) return bad(res, 'username and creator are required');
    if (!(await claimedUserOk(req, res, username))) return undefined;

    await getDb().collection(HIDDEN_CREATORS).deleteOne({ _id: `${username}:${creator}` });
    res.json({ success: true, hidden: false });
  } catch (e) {
    console.error('unhide-creator failed:', e && e.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ── Everything this user has dismissed (for a manage/undo UI) ────────────────
router.get('/user/hidden/:username', async (req, res) => {
  try {
    const db = getDb();
    const username = normUser(req.params.username);
    if (!username) return bad(res, 'username is required');
    if (!(await claimedUserOk(req, res, username))) return undefined;

    const [vids, creators] = await Promise.all([
      db.collection(HIDDEN_VIDEOS).find({ username }, { projection: { owner: 1, permlink: 1, createdAt: 1 } })
        .sort({ createdAt: -1 }).limit(500).toArray(),
      db.collection(HIDDEN_CREATORS).find({ username }, { projection: { creator: 1, createdAt: 1 } })
        .sort({ createdAt: -1 }).limit(500).toArray(),
    ]);
    res.json({
      success: true,
      videos: vids.map((v) => ({ owner: v.owner, permlink: v.permlink, createdAt: v.createdAt })),
      creators: creators.map((c) => ({ creator: c.creator, createdAt: c.createdAt })),
    });
  } catch (e) {
    console.error('get hidden failed:', e && e.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

module.exports = router;
