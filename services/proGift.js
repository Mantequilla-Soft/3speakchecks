/**
 * Gift a Pro day pass: every paying 3Speak Pro member may give PRO_GIFTS_PER_MONTH
 * (1) passes of PRO_GIFT_HOURS (24) a UTC calendar month to accounts that are not
 * Pro (routes/proGift.js, GET/POST /points/pro/gift).
 *
 *   giver     Pro now, from a subscription or a one-time pass paid through
 *             Okinoko (`premium_source: 'subs'`) or given by hand (no source).
 *             A trial, a points day pass or a gift cannot be passed on.
 *   receiver  a Hive account (utils/hive.js), not banned (embed-users or
 *             contentcreators), not Pro now from any source.
 *   grant     the receiver's embed-users row: `premium: true, premium_source:
 *             'gift', premium_expires_at, premium_gift_from: <giver>`; a new
 *             row also gets `username` and `banned: false`.
 *             services/premiumSubsSync.js switches it off once it passes, and a
 *             real subscription takes the row over (like the points day pass).
 *   record    `pro_gifts` { giver, to, month: 'YYYY-MM', slot, at, expiresAt },
 *             one row per gift, unique on { giver, month, slot }: two gifts at
 *             once both want the same slot and only one gets it (race safe).
 *             The row is written first and taken back when the grant fails.
 *
 * The receiver sees it in the bell (giftSource, routes/notify.js).
 */
const { getDb } = require('../utils/db');
const { ENABLE_MONGO_WRITES } = require('../utils/config');
const users = require('./points/users');

const GIFTS = 'pro_gifts';
const USERS = process.env.PREMIUM_USERS_COLLECTION || 'embed-users';
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long a gift stays in the receiver's bell. */
const GIFT_FEED_DAYS = 14;
/** Sources a giver may give from: a paid subscription or pass, or Pro given by hand (none). */
const GIVING_SOURCES = new Set([null, 'subs']);

const envNumber = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
};

/** Gifts per giver and UTC month (0 = the feature is off). Read per call. */
function giftsPerMonth() {
    return Math.max(0, Math.floor(envNumber('PRO_GIFTS_PER_MONTH', 1)));
}

/** How long a gifted pass lasts (hours). */
function giftHours() {
    const h = envNumber('PRO_GIFT_HOURS', 24);
    return h > 0 ? h : 24;
}

const monthOf = (now) => new Date(now).toISOString().slice(0, 7);
/** The first ms of the UTC month after `now`. */
const nextMonthStart = (now) => {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

class GiftError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

const unavailable = () => new GiftError(503, 'unavailable', 'Pro gifts cannot be given right now. Try again in a minute.');

function database() {
    const db = getDb();
    if (!db) throw unavailable();
    return db;
}

let indexesEnsured = false;
async function gifts(db) {
    const c = db.collection(GIFTS);
    if (!indexesEnsured) {
        // The unique slot is the once-a-month rule; the others serve the reads
        // below. One that exists differently (or a read replica) never fails a request.
        const ensure = (spec, opts) => c.createIndex(spec, opts).catch(() => undefined);
        await ensure({ giver: 1, month: 1, slot: 1 }, { unique: true });
        await ensure({ giver: 1, at: -1 });
        await ensure({ to: 1, at: -1 });
        indexesEnsured = true;
    }
    return c;
}

// ── checks ────────────────────────────────────────────────────────────────

/** Does this Hive account exist? true / false, or null when no node answered. Tests swap it. */
const defaultAccountExists = async (name) => {
    // Loaded here: utils/hive.js reads the node list.
    const { hiveRpcCall } = require('../utils/hive');
    const found = await hiveRpcCall('condenser_api.get_accounts', [[name]]);
    if (!Array.isArray(found)) return null;
    return found.some((a) => a && a.name === name);
};
let accountExists = defaultAccountExists;
function setGiftAccountCheck(fn) { accountExists = fn || defaultAccountExists; }

/** Banned on embed-users or contentcreators (as services/points/awards.js checks it). */
async function isBanned(db, name) {
    const q = { username: name, banned: true };
    const [a, b] = await Promise.all([
        db.collection(USERS).countDocuments(q, { limit: 1 }),
        db.collection('contentcreators').countDocuments(q, { limit: 1 }),
    ]);
    return a + b > 0;
}

/** Why `giver` cannot give (null: they can, if a gift is left this month). Throws 503. */
async function giverRefusal(giver, now) {
    let status;
    try { status = await users.getPremiumStatus(giver); } catch (_) { throw unavailable(); }
    if (!users.isProNow(status, now)) return 'not_pro';
    return GIVING_SOURCES.has(status.premium_source) ? null : 'not_subscriber';
}

async function usedThisMonth(c, giver, now) {
    return c.countDocuments({ giver, month: monthOf(now) });
}

async function lastGift(c, giver) {
    const row = await c.findOne({ giver }, { sort: { at: -1 }, projection: { _id: 0, to: 1, at: 1 } });
    return row ? { to: row.to, at: new Date(row.at).getTime() } : null;
}

// ── reading ───────────────────────────────────────────────────────────────

/**
 * GET /points/pro/gift: { canGift, reason: null|'not_pro'|'not_subscriber'|'used',
 * nextAt (ms, with 'used': the next UTC month), last: { to, at }|null }.
 */
async function giftState(giver, now = Date.now()) {
    const g = String(giver).toLowerCase();
    const reason = await giverRefusal(g, now);
    let c;
    let last;
    let used;
    try {
        c = await gifts(database());
        [last, used] = await Promise.all([lastGift(c, g), usedThisMonth(c, g, now)]);
    } catch (err) {
        if (err instanceof GiftError) throw err;
        throw unavailable();
    }
    if (reason) return { canGift: false, reason, nextAt: null, last };
    if (used >= giftsPerMonth()) return { canGift: false, reason: 'used', nextAt: nextMonthStart(now), last };
    return { canGift: true, reason: null, nextAt: null, last };
}

// ── giving ────────────────────────────────────────────────────────────────

/**
 * Switch Pro on for `to` as a gift: only a row that is not Pro now (or whose
 * pass ran out and was not swept yet) is touched, so a gift never cuts a
 * subscription or a longer pass short. { ok: true } or { ok: false } (Pro).
 */
async function grantGift(db, to, giver, expiresAt, now) {
    const col = db.collection(USERS);
    const set = {
        premium: true, premium_source: 'gift', premium_expires_at: expiresAt, premium_gift_from: giver,
        premium_synced_at: new Date(now),
    };
    const notPro = { $or: [{ premium: { $ne: true } }, { premium_expires_at: { $lte: new Date(now) } }] };
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if ((await col.updateOne({ username: to, ...notPro }, { $set: set })).matchedCount > 0) return { ok: true };
        if (await col.findOne({ username: to }, { projection: { _id: 1 } })) return { ok: false };
        // No row yet: a new one, the way premiumSubsSync and the points day pass write it.
        const up = await col.updateOne({ username: to }, { $setOnInsert: { username: to, banned: false, ...set } }, { upsert: true });
        if (up.upsertedCount > 0) return { ok: true };
        // A row appeared in between: once more against it.
    }
    return { ok: false };
}

/** Take the row of a gift whose grant failed back, so the giver still has it. */
async function releaseSlot(c, doc) {
    await c.deleteOne({ giver: doc.giver, month: doc.month, slot: doc.slot }).catch(() => undefined);
}

/**
 * POST /points/pro/gift { to }: { to, expiresAt (ms) }. Throws GiftError with
 * the route's status and code: 400 invalid / self, 403 not_pro /
 * not_subscriber / banned, 404 no_account, 409 used (+ nextAt) / already_pro,
 * 503 unavailable.
 */
async function giveProDay(giverRaw, toRaw, now = Date.now()) {
    const giver = String(giverRaw).toLowerCase();
    const to = typeof toRaw === 'string' ? toRaw.trim().toLowerCase().replace(/^@/, '') : '';
    if (!ACCOUNT_RE.test(to)) throw new GiftError(400, 'invalid', 'That is not a Hive account name.');
    if (to === giver) throw new GiftError(400, 'self', 'You cannot gift Pro to yourself.');
    if (!ENABLE_MONGO_WRITES) throw unavailable();

    const reason = await giverRefusal(giver, now);
    if (reason === 'not_pro') throw new GiftError(403, 'not_pro', 'Gifting a Pro day is a 3Speak Pro perk.');
    if (reason === 'not_subscriber') throw new GiftError(403, 'not_subscriber', 'Only a paid Pro subscription can gift a Pro day.');

    const perMonth = giftsPerMonth();
    const used = () => new GiftError(409, 'used', 'You gave your Pro day this month already.', { nextAt: nextMonthStart(now) });
    const db = database();
    let c;
    let receiver;
    try {
        c = await gifts(db);
        if (await usedThisMonth(c, giver, now) >= perMonth) throw used();
        if (await isBanned(db, to)) throw new GiftError(403, 'banned', `@${to} cannot be given Pro.`);
        receiver = await users.getPremiumStatus(to);
    } catch (err) {
        if (err instanceof GiftError) throw err;
        throw unavailable();
    }
    let exists;
    try { exists = await accountExists(to); } catch (_) { exists = null; }
    if (exists === null) throw new GiftError(503, 'unavailable', 'Hive cannot be asked right now. Try again in a minute.');
    if (!exists) throw new GiftError(404, 'no_account', `There is no Hive account @${to}.`);
    if (users.isProNow(receiver, now)) throw new GiftError(409, 'already_pro', `@${to} has Pro already.`);

    // Claim a slot of this month first: two gifts at once cannot both have it.
    const expiresAt = new Date(now + giftHours() * HOUR_MS);
    const month = monthOf(now);
    let doc = null;
    try {
        for (let slot = 1; slot <= perMonth && !doc; slot += 1) {
            const row = { giver, to, month, slot, at: new Date(now), expiresAt };
            try {
                await c.insertOne(row);
                doc = row;
            } catch (err) {
                if (!err || err.code !== 11000) throw err;
            }
        }
    } catch (_) {
        throw unavailable();
    }
    if (!doc) throw used();

    let granted;
    try {
        granted = await grantGift(db, to, giver, expiresAt, now);
    } catch (_) {
        await releaseSlot(c, doc);
        throw unavailable();
    }
    if (!granted.ok) {
        await releaseSlot(c, doc);
        throw new GiftError(409, 'already_pro', `@${to} has Pro already.`);
    }
    console.log(`[pro-gift] @${giver} gave @${to} a Pro day until ${expiresAt.toISOString()}`);
    return { to, expiresAt: expiresAt.getTime() };
}

// ── the receiver's bell ───────────────────────────────────────────────────

/** routes/notify.js source: the Pro days given to `user` in the last GIFT_FEED_DAYS. */
async function giftSource({ user, now = Date.now() }) {
    const db = getDb();
    if (!db || giftsPerMonth() === 0) return [];
    const rows = await db.collection(GIFTS).find({ to: user, at: { $gte: new Date(now - GIFT_FEED_DAYS * DAY_MS) } })
        .sort({ at: -1 }).limit(10).toArray();
    return rows.map((r) => ({
        id: `pro-gift:${r._id}`,
        type: 'pro_gift',
        actor: r.giver,
        title: `@${r.giver} gave you a 3Speak Pro day`,
        url: '/wallet',
        thumbnail: null,
        at: new Date(r.at).toISOString(),
        expiresAt: new Date(r.expiresAt).toISOString(),
    }));
}

/** Tests: indexes again on a fresh database. */
function resetProGift() { indexesEnsured = false; accountExists = defaultAccountExists; }

module.exports = {
    GIFTS, GiftError, giftsPerMonth, giftHours, nextMonthStart, giftState, giveProDay, giftSource, setGiftAccountCheck, resetProGift,
};
