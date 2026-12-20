/**
 * The account reads and the one write the points shop needs on `embed-users`
 * (ported from the parts of hangouts lib/users.ts it used): Pro status, the Pro
 * day pass bought with points. (The ban check of the buy routes is
 * utils/pointsAuth.js checkPointsBan.)
 *
 * A Pro day pass is `premium: true, premium_source: 'points'` with a
 * `premium_expires_at`; services/premiumSubsSync.js switches it off once it
 * passes, and a real subscription takes the row over. A pass never touches Pro
 * from a subscription or given by hand; it adds to a trial or a gifted Pro day
 * (services/proGift.js) still running, like to a pass.
 */
const dbModule = require('../../utils/db');

const USERS = process.env.PREMIUM_USERS_COLLECTION || 'embed-users';
const normalise = (username) => String(username || '').trim().toLowerCase();

const users = () => {
    const db = dbModule.getDb();
    if (!db) throw new Error('users: no database');
    return db.collection(USERS);
};

const toIso = (value) => {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string') return value;
    return null;
};

async function getUser(username) {
    return users().findOne({ username: normalise(username) }, {
        projection: { _id: 0, username: 1, premium: 1, premium_source: 1, premium_expires_at: 1, testing_started: 1 },
    });
}

/** False on a database error: the Pro-only refusals then do not stand in the way. */
async function isUserPremium(username) {
    try { return (await getUser(username))?.premium === true; } catch (_) { return false; }
}

/** { username, premium, premium_source, premium_expires_at, testing_started }. Throws on a database error. */
async function getPremiumStatus(username) {
    const name = normalise(username);
    const user = await getUser(name);
    return {
        username: name,
        premium: !!user && user.premium === true,
        premium_source: (user && user.premium_source) || null,
        premium_expires_at: toIso(user && user.premium_expires_at),
        testing_started: toIso(user && user.testing_started),
    };
}

/**
 * Pro right now, from a getPremiumStatus answer: `premium` and no end date, or
 * one still ahead (an expired pass is switched off by the sync a minute later;
 * a perk does not wait for that).
 */
function isProNow(status, now = Date.now()) {
    if (!status || !status.premium) return false;
    const exp = status.premium_expires_at ? Date.parse(status.premium_expires_at) : NaN;
    return !status.premium_expires_at || !Number.isFinite(exp) || exp > now;
}

/** Pro with an end of its own that a pass may add to: a points pass, a trial, a gifted day. */
const PASS_SOURCES = ['points', 'testing', 'gift'];

/** Pro from a subscription or given by hand (no end date, or not a pass): a pass must not touch it. */
function passCannotExtend(u, now = Date.now()) {
    if (!u.premium) return false;
    const exp = u.premium_expires_at ? Date.parse(u.premium_expires_at) : NaN;
    if (!Number.isFinite(exp) || exp <= now) return !Number.isFinite(exp);
    return !PASS_SOURCES.includes(u.premium_source);
}

/**
 * `hours` more of Pro, from now or from the end of a pass or trial still
 * running: { ok: true, expiresAt } or { ok: false, reason: 'unavailable' |
 * 'already_premium' }. The filter only matches a row that is not premium, or
 * whose premium is a pass or a trial (the race-safe check).
 */
async function grantProPass(username, hours, now = new Date()) {
    const name = normalise(username);
    try {
        const cur = await getPremiumStatus(name);
        if (passCannotExtend(cur, now.getTime())) return { ok: false, reason: 'already_premium' };
        const curExp = cur.premium && cur.premium_expires_at ? Date.parse(cur.premium_expires_at) : NaN;
        const from = Number.isFinite(curExp) && curExp > now.getTime() ? curExp : now.getTime();
        const expiresAt = new Date(from + hours * 60 * 60 * 1000);
        const set = { premium: true, premium_source: 'points', premium_expires_at: expiresAt, premium_synced_at: now };
        const col = users();
        if (await col.findOne({ username: name }, { projection: { _id: 1 } })) {
            const res = await col.updateOne({
                username: name,
                $or: [
                    { premium: { $ne: true } },
                    { premium_source: { $in: PASS_SOURCES }, premium_expires_at: { $type: 'date' } },
                ],
            }, { $set: set, $unset: { premium_gift_from: '' } });
            if (res.matchedCount === 0) return { ok: false, reason: 'already_premium' };
        } else {
            await col.insertOne({ username: name, banned: false, ...set });
        }
        return { ok: true, expiresAt: expiresAt.toISOString() };
    } catch (err) {
        // A duplicate key: the insert raced into a row that is premium another way.
        if (err && err.code === 11000) return { ok: false, reason: 'already_premium' };
        console.error('[points] grantProPass failed:', err && err.message);
        return { ok: false, reason: 'unavailable' };
    }
}

module.exports = { isUserPremium, getPremiumStatus, isProNow, passCannotExtend, grantProPass };
