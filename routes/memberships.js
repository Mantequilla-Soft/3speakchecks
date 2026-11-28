/**
 * Channel memberships (utils/memberships.js has the model, the sync is
 * services/channelMembershipsSync.js). Every route answers 404 while
 * MEMBERSHIPS_ENABLED is not 'true'.
 *
 * Public reads (Cache-Control 60s):
 *   GET /memberships/check?channel=&user=          is `user` a member of `channel`
 *   GET /memberships/looks?channel=&users=a,b,c    member colour + badge for chat and comments (max 100)
 *   GET /memberships/by/:user                       channels `user` is a member of
 *   GET /memberships/events?since=<iso>             new members, for the live room alert
 *   GET /memberships/entitled?user=&channel=&video=&playlist=   for the gate
 *   GET /memberships/channels                       enabled channels + their offers (collect keeper)
 *   GET /memberships/purchases?user=[&channel=]     posts and playlists `user` bought (no-store)
 *   GET /memberships/posts/:author/:permlink        a members-only post's one-time unlock price
 *   GET /memberships/:channel                       the channel's settings (no member list)
 *   GET /memberships/:channel/members?limit=        the members wall (only with perks.wall)
 *
 * Signed writes (the creator, or @threespeak under the posting authority they granted):
 *   PUT /memberships/:channel/settings              { settings, signature, timestamp }
 *   PUT /memberships/:channel/playlists/:playlistId { playlist, signature, timestamp }
 *   PUT /memberships/:channel/posts/:permlink       { post, signature, timestamp }
 * The signed message is
 *   3speak-memberships|settings|<channel>|<sha256 hex of canonical JSON of settings>|<ts>
 *   3speak-memberships|playlist|<channel>|<sha256 hex of canonical JSON of playlist>|<ts>
 *   3speak-memberships|post|<channel>|<sha256 hex of canonical JSON of post>|<ts>
 * (canonical JSON: keys sorted at every level, utils/memberships.js canonicalJson).
 */
const express = require('express');
const { getDb } = require('../utils/db');
const { verifyHiveAuthority } = require('../utils/hiveAuth');
const { SIGNATURE_TIMESTAMP_TOLERANCE_MS, AD_SIGNING_DELEGATES, ENABLE_MONGO_WRITES } = require('../utils/config');
const M = require('../utils/memberships');

const router = express.Router();

const MAX_LOOKS = 100;
const MAX_WALL = 200;
const EVENTS_MAX = 200;
const EVENTS_LOOKBACK_MS = 24 * 60 * 60 * 1000;
// A row activated long after its chain start is an old member seen for the first
// time (a channel listing an offer that already had subscribers): no alert.
const EVENT_FRESH_MS = 24 * 60 * 60 * 1000;

const publicCache = (res, seconds = 60) => res.set('Cache-Control', `public, max-age=${seconds}`);

router.use('/memberships', (req, res, next) => {
    if (!M.membershipsEnabled()) return res.status(404).json({ success: false, error: 'memberships are not enabled' });
    return next();
});

const channelParam = (v) => {
    const c = M.normUser(v);
    return M.ACCOUNT_RE.test(c) ? c : null;
};

async function settingsDoc(db, channel) {
    return db.collection(M.SETTINGS).findOne({ channel }, { projection: { _id: 0 } });
}

const memberView = (row, settings, now = new Date()) => ({
    since: row.since || null,
    months: M.monthsBetween(row.since, now),
    paidUntil: row.paidUntil || null,
    color: settings.color,
    badgeName: settings.badgeName,
});

// ─── GET /memberships/check ─────────────────────────────────────────────────
router.get('/memberships/check', async (req, res) => {
    const channel = channelParam(req.query.channel);
    const user = channelParam(req.query.user);
    if (!channel || !user) return res.status(400).json({ success: false, error: 'channel and user required' });
    const db = getDb();
    const [row, doc] = await Promise.all([
        db.collection(M.MEMBERSHIPS).findOne({ channel, member: user, active: true }),
        settingsDoc(db, channel),
    ]);
    publicCache(res);
    if (!row) {
        return res.json({ success: true, channel, user, member: false, since: null, months: 0, paidUntil: null, color: null, badgeName: null });
    }
    return res.json({ success: true, channel, user, member: true, ...memberView(row, M.publicSettings(channel, doc)) });
});

// ─── GET /memberships/looks ─────────────────────────────────────────────────
router.get('/memberships/looks', async (req, res) => {
    const channel = channelParam(req.query.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'channel required' });
    const users = [...new Set(String(req.query.users || '').split(',').map(M.normUser).filter((u) => M.ACCOUNT_RE.test(u)))];
    if (users.length > MAX_LOOKS) return res.status(400).json({ success: false, error: `at most ${MAX_LOOKS} users` });
    const out = {};
    if (users.length) {
        const db = getDb();
        const [rows, doc] = await Promise.all([
            db.collection(M.MEMBERSHIPS).find({ channel, member: { $in: users }, active: true },
                { projection: { _id: 0, member: 1, since: 1 } }).toArray(),
            settingsDoc(db, channel),
        ]);
        const s = M.publicSettings(channel, doc);
        const now = new Date();
        for (const r of rows) out[r.member] = { color: s.color, badgeName: s.badgeName, months: M.monthsBetween(r.since, now) };
    }
    publicCache(res);
    return res.json({ success: true, channel, users: out });
});

// ─── GET /memberships/by/:user ──────────────────────────────────────────────
router.get('/memberships/by/:user', async (req, res) => {
    const user = channelParam(req.params.user);
    if (!user) return res.status(400).json({ success: false, error: 'invalid user' });
    const db = getDb();
    const rows = await db.collection(M.MEMBERSHIPS).find({ member: user, active: true })
        .sort({ since: 1 }).limit(500).toArray();
    const docs = rows.length
        ? await db.collection(M.SETTINGS).find({ channel: { $in: rows.map((r) => r.channel) } }, { projection: { _id: 0 } }).toArray()
        : [];
    const byChannel = new Map(docs.map((d) => [d.channel, d]));
    const now = new Date();
    publicCache(res);
    return res.json({
        success: true,
        user,
        channels: rows.map((r) => ({ channel: r.channel, ...memberView(r, M.publicSettings(r.channel, byChannel.get(r.channel)), now) })),
    });
});

// ─── GET /memberships/events ────────────────────────────────────────────────
router.get('/memberships/events', async (req, res) => {
    const now = Date.now();
    const raw = req.query.since ? Date.parse(String(req.query.since)) : NaN;
    if (req.query.since && !Number.isFinite(raw)) return res.status(400).json({ success: false, error: 'since must be an ISO date' });
    const since = new Date(Math.max(Number.isFinite(raw) ? raw : now - 10 * 60 * 1000, now - EVENTS_LOOKBACK_MS));
    const q = { activatedAt: { $gt: since }, active: true };
    const channel = req.query.channel ? channelParam(req.query.channel) : null;
    if (req.query.channel && !channel) return res.status(400).json({ success: false, error: 'invalid channel' });
    if (channel) q.channel = channel;
    const rows = await getDb().collection(M.MEMBERSHIPS).find(q, { projection: { _id: 0, channel: 1, member: 1, activatedAt: 1, since: 1 } })
        .sort({ activatedAt: 1 }).limit(EVENTS_MAX).toArray();
    const events = rows
        .filter((r) => !r.since || new Date(r.activatedAt) - new Date(r.since) <= EVENT_FRESH_MS)
        .map((r) => ({ channel: r.channel, member: r.member, at: r.activatedAt }));
    const next = rows.length ? rows[rows.length - 1].activatedAt : since;
    publicCache(res, 15);
    return res.json({ success: true, events, next });
});

// ─── GET /memberships/entitled ──────────────────────────────────────────────
// The video a paid playlist unlocks must be the channel's own: a creator can only
// sell access to their own videos.
async function videoKeys(db, channel, video) {
    const raw = String(video || '').replace(/^@/, '');
    const [a, p] = raw.includes('/') ? raw.split('/', 2) : [channel, raw];
    if (M.normUser(a) !== channel || !/^[a-z0-9-]{1,255}$/i.test(p)) return null;
    const keys = new Set([p]);
    const doc = await db.collection('embed-video').findOne(
        { owner: channel, $or: [{ permlink: p }, { hive_permlink: p }] },
        { projection: { permlink: 1, hive_permlink: 1 } },
    );
    if (doc) { if (doc.permlink) keys.add(doc.permlink); if (doc.hive_permlink) keys.add(doc.hive_permlink); }
    return keys;
}

router.get('/memberships/entitled', async (req, res) => {
    const key = process.env.MEMBERSHIPS_INTERNAL_KEY;
    if (key && req.get('x-api-key') !== key) return res.status(401).json({ success: false, error: 'unauthorized' });
    const user = channelParam(req.query.user);
    const channel = channelParam(req.query.channel);
    if (!user || !channel) return res.status(400).json({ success: false, error: 'user and channel required' });
    res.set('Cache-Control', 'no-store');
    const db = getDb();

    if (await db.collection(M.MEMBERSHIPS).findOne({ channel, member: user, active: true }, { projection: { _id: 1 } })) {
        return res.json({ success: true, allowed: true, via: 'member' });
    }

    // A one-time unlock of this very post (no membership needed).
    const keys = req.query.video ? await videoKeys(db, channel, req.query.video) : null;
    if (keys && await db.collection(M.POST_PURCHASES).findOne(
        { buyer: user, channel, videoId: { $in: [...keys] } }, { projection: { _id: 1 } },
    )) {
        return res.json({ success: true, allowed: true, via: 'post' });
    }

    const bought = await db.collection(M.PURCHASES).find({ buyer: user, channel }, { projection: { _id: 0, playlistId: 1 } }).toArray();
    if (bought.length) {
        const ids = new Set(bought.map((b) => b.playlistId));
        // Paid playlists the gate already knows the video belongs to (GatedVideo.playlistIds).
        const asked = String(req.query.playlist || '').split(',').map((s) => s.trim()).filter((s) => M.PLAYLIST_ID_RE.test(s));
        if (asked.some((id) => ids.has(id))) {
            const owned = await db.collection(M.PAID_PLAYLISTS).countDocuments({ channel, playlistId: { $in: asked.filter((id) => ids.has(id)) } });
            if (owned) return res.json({ success: true, allowed: true, via: 'playlist' });
        }
        // Or a bought playlist of this channel that holds the video right now.
        if (keys) {
            const hit = await db.collection('playlists').findOne({
                _id: { $in: [...ids] }, owner: channel,
                items: { $elemMatch: { author: channel, permlink: { $in: [...keys] } } },
            }, { projection: { _id: 1 } });
            if (hit) return res.json({ success: true, allowed: true, via: 'playlist' });
        }
    }
    return res.json({ success: true, allowed: false, via: null });
});

// ─── GET /memberships/channels ──────────────────────────────────────────────
// Every channel with memberships switched on and the subscription offers it
// lists, for the hangouts collect keeper. Public: each channel's settings are
// public at /memberships/:channel already. One-time offers (paid posts and
// playlists) are left out, they need no collect.
router.get('/memberships/channels', async (_req, res) => {
    const rows = await getDb().collection(M.SETTINGS)
        .find({ enabled: true }, { projection: { _id: 0, channel: 1, offers: 1 } })
        .sort({ channel: 1 }).limit(5000).toArray();
    publicCache(res);
    return res.json({
        success: true,
        channels: rows
            .filter((r) => typeof r.channel === 'string')
            .map((r) => ({ channel: r.channel, offers: (r.offers || []).map((o) => ({ offerId: o.offerId, asset: o.asset })) })),
    });
});

// ─── GET /memberships/purchases ─────────────────────────────────────────────
// What `user` bought once (posts, playlists), optionally for one channel. Hangouts
// reads it to refuse a second payment; the frontend shows "Bought". Declared
// before /memberships/:channel, which would otherwise take 'purchases'.
router.get('/memberships/purchases', async (req, res) => {
    const user = channelParam(req.query.user);
    if (!user) return res.status(400).json({ success: false, error: 'user required' });
    const q = { buyer: user };
    if (req.query.channel) {
        const channel = channelParam(req.query.channel);
        if (!channel) return res.status(400).json({ success: false, error: 'invalid channel' });
        q.channel = channel;
    }
    const db = getDb();
    const [postRows, playlistRows] = await Promise.all([
        db.collection(M.POST_PURCHASES).find(q, { projection: { _id: 0, videoId: 1, channel: 1, at: 1 } }).sort({ at: -1 }).limit(1000).toArray(),
        db.collection(M.PURCHASES).find(q, { projection: { _id: 0, playlistId: 1, channel: 1, at: 1 } }).sort({ at: -1 }).limit(1000).toArray(),
    ]);
    const posts = postRows.length
        ? await db.collection(M.PAID_POSTS).find({ videoId: { $in: postRows.map((r) => r.videoId) } },
            { projection: { _id: 0, videoId: 1, author: 1, permlink: 1 } }).toArray()
        : [];
    const byVideo = new Map(posts.map((p) => [p.videoId, p]));
    res.set('Cache-Control', 'no-store');
    return res.json({
        success: true,
        user,
        posts: postRows.map((r) => ({
            videoId: r.videoId,
            author: byVideo.get(r.videoId)?.author || r.channel,
            permlink: byVideo.get(r.videoId)?.permlink || null,
            channel: r.channel,
            at: r.at,
        })),
        playlists: playlistRows.map((r) => ({ playlistId: r.playlistId, channel: r.channel, at: r.at })),
    });
});

// ─── GET /memberships/posts/:author/:permlink ───────────────────────────────
// `permlink`: the Hive permlink or the embed asset permlink (the gate videoId).
router.get('/memberships/posts/:author/:permlink', async (req, res) => {
    const author = channelParam(req.params.author);
    const permlink = String(req.params.permlink || '');
    if (!author || !M.PERMLINK_RE.test(permlink)) return res.status(400).json({ success: false, error: 'invalid author or permlink' });
    const row = await getDb().collection(M.PAID_POSTS).findOne(
        { author, enabled: { $ne: false }, $or: [{ permlink }, { videoId: permlink }] },
        { projection: { _id: 0, videoId: 1, permlink: 1, offerId: 1, asset: 1, price: 1 } },
    );
    publicCache(res);
    if (!row) return res.json({ success: true, oneTime: false });
    return res.json({ success: true, oneTime: true, author, permlink: row.permlink, videoId: row.videoId, offerId: row.offerId, asset: row.asset, price: row.price });
});

// ─── GET /memberships/:channel ──────────────────────────────────────────────
router.get('/memberships/:channel', async (req, res) => {
    const channel = channelParam(req.params.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'invalid channel' });
    const db = getDb();
    const [doc, playlists] = await Promise.all([
        settingsDoc(db, channel),
        db.collection(M.PAID_PLAYLISTS).find({ channel, enabled: { $ne: false } }, { projection: { _id: 0, playlistId: 1, offerId: 1, asset: 1, price: 1 } }).toArray(),
    ]);
    publicCache(res);
    return res.json({ success: true, ...M.publicSettings(channel, doc), paidPlaylists: playlists });
});

// ─── GET /memberships/:channel/members ──────────────────────────────────────
router.get('/memberships/:channel/members', async (req, res) => {
    const channel = channelParam(req.params.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'invalid channel' });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), MAX_WALL);
    const db = getDb();
    const s = M.publicSettings(channel, await settingsDoc(db, channel));
    publicCache(res);
    if (!s.perks.wall) return res.json({ success: true, channel, wall: false, members: [] });
    const rows = await db.collection(M.MEMBERSHIPS).find({ channel, active: true }, { projection: { _id: 0, member: 1, since: 1 } })
        .sort({ since: 1 }).limit(limit).toArray();
    const now = new Date();
    return res.json({ success: true, channel, wall: true, members: rows.map((r) => ({ member: r.member, since: r.since, months: M.monthsBetween(r.since, now) })) });
});

// ─── Signed writes ──────────────────────────────────────────────────────────
/**
 * Verify `{ <field>, signature, timestamp }` for `channel`. Sends the error and
 * returns null, or returns the signer.
 */
async function verifySigned(req, res, kind, channel, payload) {
    const b = req.body || {};
    const signature = typeof b.signature === 'string' ? b.signature.slice(0, 200) : '';
    const timestamp = parseInt(b.timestamp, 10);
    const hash = M.bodyHash(payload);
    if (!signature || !Number.isFinite(timestamp)) {
        res.status(401).json({ success: false, error: 'Signature required', expected_message: M.signedMessage(kind, channel, hash, '<ms>') });
        return null;
    }
    if (Math.abs(Date.now() - timestamp) > SIGNATURE_TIMESTAMP_TOLERANCE_MS) {
        res.status(401).json({ success: false, error: 'timestamp out of tolerance' });
        return null;
    }
    let verdict = { ok: false, signer: null };
    try {
        verdict = await verifyHiveAuthority({
            message: M.signedMessage(kind, channel, hash, timestamp),
            signature,
            username: channel,
            allowedDelegates: AD_SIGNING_DELEGATES,
        });
    } catch (err) {
        if (err && err.code === 'HIVE_ACCOUNT_NOT_FOUND') {
            res.status(404).json({ success: false, error: 'Hive account not found' });
            return null;
        }
    }
    if (!verdict.ok) {
        res.status(401).json({ success: false, error: 'Invalid signature' });
        return null;
    }
    return verdict.signer || channel;
}

const jsonSmall = express.json({ limit: '16kb' });

// One one-time offer sells exactly one thing: a playlist or a post.
async function offerTaken(db, offerId, { playlistId = null, videoId = null } = {}) {
    const [pl, post] = await Promise.all([
        db.collection(M.PAID_PLAYLISTS).findOne({ offerId, ...(playlistId ? { playlistId: { $ne: playlistId } } : {}) }, { projection: { _id: 1 } }),
        db.collection(M.PAID_POSTS).findOne({ offerId, ...(videoId ? { videoId: { $ne: videoId } } : {}) }, { projection: { _id: 1 } }),
    ]);
    return !!(pl || post);
}

const proOk = async (db, channel) => !M.requirePro()
    || !!(await db.collection('embed-users').findOne({ username: channel, premium: true }, { projection: { _id: 1 } }));

// PUT /memberships/:channel/settings { settings, signature, timestamp }
router.put('/memberships/:channel/settings', jsonSmall, async (req, res) => {
    if (!ENABLE_MONGO_WRITES) return res.status(503).json({ success: false, error: 'Writes disabled' });
    const channel = channelParam(req.params.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'invalid channel' });
    const raw = req.body && req.body.settings;
    const parsed = M.normalizeSettings(raw);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });

    // The hash covers the settings exactly as sent, so a tampered body fails here.
    const signer = await verifySigned(req, res, 'settings', channel, raw);
    if (!signer) return undefined;

    const db = getDb();
    if (parsed.value.enabled && !(await proOk(db, channel))) return res.status(403).json({ success: false, error: 'pro_required' });
    const now = new Date();
    await db.collection(M.SETTINGS).updateOne(
        { channel },
        { $set: { ...parsed.value, channel, updatedAt: now, updatedBy: signer }, $setOnInsert: { createdAt: now } },
        { upsert: true },
    );
    return res.json({ success: true, settings: M.publicSettings(channel, { ...parsed.value, updatedAt: now }) });
});

// PUT /memberships/:channel/playlists/:playlistId { playlist, signature, timestamp }
router.put('/memberships/:channel/playlists/:playlistId', jsonSmall, async (req, res) => {
    if (!ENABLE_MONGO_WRITES) return res.status(503).json({ success: false, error: 'Writes disabled' });
    const channel = channelParam(req.params.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'invalid channel' });
    const raw = req.body && req.body.playlist;
    const parsed = M.normalizePaidPlaylist(raw);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    if (parsed.value.playlistId !== req.params.playlistId) {
        return res.status(400).json({ success: false, error: 'playlistId does not match the path' });
    }

    const signer = await verifySigned(req, res, 'playlist', channel, raw);
    if (!signer) return undefined;

    const db = getDb();
    const { playlistId, offerId } = parsed.value;
    const playlist = await db.collection('playlists').findOne({ _id: playlistId }, { projection: { owner: 1 } });
    if (!playlist || playlist.owner !== channel) return res.status(404).json({ success: false, error: 'playlist not found' });
    if (await offerTaken(db, offerId, { playlistId })) return res.status(409).json({ success: false, error: 'offer already sells another playlist or post' });

    const now = new Date();
    await db.collection(M.PAID_PLAYLISTS).updateOne(
        { playlistId },
        { $set: { ...parsed.value, channel, updatedAt: now, updatedBy: signer }, $setOnInsert: { createdAt: now } },
        { upsert: true },
    );
    return res.json({ success: true, playlist: { ...parsed.value, channel } });
});

// PUT /memberships/:channel/posts/:permlink { post, signature, timestamp }
// `permlink` (path and body alike): the post's Hive permlink or its embed asset
// permlink. Only the post's own author can sell it.
router.put('/memberships/:channel/posts/:permlink', jsonSmall, async (req, res) => {
    if (!ENABLE_MONGO_WRITES) return res.status(503).json({ success: false, error: 'Writes disabled' });
    const channel = channelParam(req.params.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'invalid channel' });
    const raw = req.body && req.body.post;
    const parsed = M.normalizePaidPost(raw);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    if (parsed.value.permlink !== req.params.permlink) {
        return res.status(400).json({ success: false, error: 'permlink does not match the path' });
    }

    const signer = await verifySigned(req, res, 'post', channel, raw);
    if (!signer) return undefined;

    const db = getDb();
    const { permlink, offerId } = parsed.value;
    const video = await db.collection('embed-video').findOne(
        { owner: channel, $or: [{ permlink }, { hive_permlink: permlink }] },
        { projection: { permlink: 1, hive_permlink: 1 } },
    );
    if (!video) return res.status(404).json({ success: false, error: 'post not found' });
    if (parsed.value.enabled && !(await proOk(db, channel))) return res.status(403).json({ success: false, error: 'pro_required' });
    const videoId = video.permlink;
    if (await offerTaken(db, offerId, { videoId })) return res.status(409).json({ success: false, error: 'offer already sells another playlist or post' });

    const now = new Date();
    const doc = {
        videoId, author: channel, permlink: video.hive_permlink || permlink, channel,
        offerId, asset: parsed.value.asset, price: parsed.value.price, enabled: parsed.value.enabled,
    };
    await db.collection(M.PAID_POSTS).updateOne(
        { videoId },
        { $set: { ...doc, updatedAt: now, updatedBy: signer }, $setOnInsert: { createdAt: now } },
        { upsert: true },
    );
    return res.json({ success: true, post: doc });
});

module.exports = router;
