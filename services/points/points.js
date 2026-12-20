/**
 * 3Speak Points: ONE balance per Hive account across every stream and the
 * site (not per channel). Not money: they cannot be bought, sold or paid out.
 * Ported from the hangouts server (the store half of lib/points.ts); the live
 * sampling (watching, chat, raids, battles) stays in hangouts, which sends what
 * was earned to POST /points/internal/earn (services/points/live.js).
 *
 * Where a balance starts: accounts that had points before 2026-11-30 started
 * with POINTS_START (1000), and their rows carry no `start` field. A new account
 * starts at POINTS_NEW_ACCOUNT_START (0, owner 2026-11-30) and its row records
 * that as `start` the moment it is created. accountStarts() tells them apart;
 * the mint gives the welcome grant only to an account that started above 0.
 *
 * A balance nobody touched for POINTS_TTL_DAYS (90, a quarter) goes back to
 * where that account started: the reset is a movement of its own (kind
 * `expire`), in the history and on the chain like any other.
 *
 * Every movement is also a ledger row and, batched, a custom_json on Hive
 * (ledger.js), so balances can be rebuilt from the chain.
 *
 * With POINTS_TOKEN_CONTRACT the points are also the 3SP token on Magi
 * (token.js): earnings are minted, spends burn on chain first, and nothing
 * expires.
 */
const { lazyCollections, ensureIndex } = require('./db');
const { ledgerStore, logPendingToChain, newRow } = require('./ledger');
const { baseOf, proAccounts, proBonusFor, withProBonus } = require('./pro');

const num = (name, fallback) => {
    const v = process.env[name];
    return v === undefined ? fallback : Number(v);
};

/** The start of every account from before 2026-11-30 (and of the log replay). */
const POINTS_START = Math.max(1, num('POINTS_START', 1000) || 1000);
/** Where an account without a row starts (it was POINTS_START until 2026-11-30). */
const POINTS_NEW_ACCOUNT_START = Math.max(0, Math.floor(num('POINTS_NEW_ACCOUNT_START', 0)) || 0);
// A row without `start` is an account from before; a missing row is a new one.
const rowStart = (doc) => (doc ? (typeof doc.start === 'number' ? doc.start : POINTS_START) : POINTS_NEW_ACCOUNT_START);
const POINTS_TTL_DAYS = Math.max(1, num('POINTS_TTL_DAYS', 90) || 90);
const POINTS_TTL_MS = POINTS_TTL_DAYS * 24 * 60 * 60 * 1000;

const WATCH_POINTS_PER_MIN = 10;
const STREAM_POINTS_PER_MIN = 100;
/** Watching and streaming stop paying for the day at these (an hour at the
 *  full rate), so a tab left open or a second account watching your own stream
 *  cannot farm points all day (owner 2026-11-28). A double-points window
 *  doubles what is paid (and the Pro bonus adds to it), the cap counts the
 *  minutes' base points. */
const WATCH_POINTS_PER_DAY = Math.max(0, num('POINTS_WATCH_PER_DAY', 1200) || 0);
const STREAM_POINTS_PER_DAY = Math.max(0, num('POINTS_STREAM_PER_DAY', 6000) || 0);
const CHAT_POINTS_PER_MESSAGE_MAX = 20;
const CHAT_POINTS_PER_MIN_MAX = 50;
const RAID_POINTS = 500;
const BATTLE_POINTS = 500;
/** One raid or battle reward per pair of streamers in this window. */
const PAIR_REWARD_GAP_MS = 60 * 60 * 1000;
const BOOST_POINTS_BASE = 100;
const BOOST_POINTS_PER_HBD = 100;
const BOOST_POINTS_MAX = 2000;
/** A points boost costs at least this (a bit over 4 hours of watching). */
const POINTS_BOOST_MIN = Math.max(1, num('POINTS_BOOST_MIN', 2500) || 2500);
const POINTS_BOOST_MAX = 1_000_000;
/** What a points boost is worth in HBD for the alert's size and how long it
 *  stays, and for the host's "minimum to show": 10,000 points like 1 HBD. */
const POINTS_PER_HBD = 10_000;
/** How often the writer logs to the chain and expires balances (minutes). */
const POINTS_BATCH_MIN = Math.max(1, num('POINTS_BATCH_MIN', 5) || 5);

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

/** A Hive account name, or null for guests, the OBS ingress and the rest. */
function pointsAccount(identity) {
    // The host's second device watches as `<host>~watch`: the same person.
    const id = String(identity ?? '').toLowerCase().replace(/~watch$/, '');
    // Guests (`guest-<id>`) and the OBS ingress/battle links (`obs-...`) would
    // pass for Hive names.
    if (id.startsWith('guest-') || id.startsWith('obs-')) return null;
    return ACCOUNT_RE.test(id) ? id : null;
}

/** Points for a boost worth `hbd`. */
function boostReward(hbd) {
    if (!Number.isFinite(hbd) || hbd <= 0) return 0;
    return Math.min(BOOST_POINTS_MAX, Math.round(BOOST_POINTS_BASE + BOOST_POINTS_PER_HBD * hbd));
}

/** Words in a chat line, as points (before the per-minute cap). */
function chatWords(text) {
    const words = String(text).trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
    return Math.min(CHAT_POINTS_PER_MESSAGE_MAX, words);
}

// ── double points (agent B's services/points/events.js) ──────────────────

let multiplierOverride = null;
/** Tests (or a caller) set what an earning is multiplied by; null: events.js. */
function setPointsMultiplier(fn) { multiplierOverride = fn || null; }

/** What an earning of `kind` at `at` is multiplied by (x2 in a double-points window). */
function pointsMultiplier(kind, at = Date.now()) {
    if (multiplierOverride) return multiplierOverride(kind, at);
    let events;
    try {
        events = require('./events');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && /['"]\.\/events['"]/.test(err.message)) return 1;
        throw err;
    }
    return typeof events.pointsMultiplier === 'function' ? events.pointsMultiplier(kind, at) : 1;
}

// ── store ─────────────────────────────────────────────────────────────────

/** In memory: tests, and a checker with no Mongo connected. */
function memoryPointsStore() {
    const balances = new Map();
    const expires = new Map();
    // Accounts created here record their start; a balance set straight into
    // `balances` (tests) counts as an account from before, like a row without it.
    const starts = new Map();
    const touch = (user) => expires.set(user, Date.now() + POINTS_TTL_MS);
    const startOf = (user) => (starts.has(user) ? starts.get(user) : (balances.has(user) ? POINTS_START : POINTS_NEW_ACCOUNT_START));
    const create = (user) => {
        if (!balances.has(user) && !starts.has(user)) starts.set(user, POINTS_NEW_ACCOUNT_START);
    };
    const current = (user) => balances.get(user) ?? startOf(user);
    return {
        balances,
        expires,
        starts,
        async get(user) { return current(user); },
        async details(user) {
            const at = expires.get(user);
            return { balance: current(user), expiresAt: balances.has(user) && at ? new Date(at) : null };
        },
        async startsOf(users) { return new Map(users.map((u) => [u, startOf(u)])); },
        async apply(deltas) {
            for (const [user, d] of deltas) {
                const cur = current(user);
                create(user);
                balances.set(user, Math.max(0, cur + d));
                touch(user);
            }
        },
        async spend(user, amount) {
            const cur = current(user);
            create(user);
            touch(user);
            if (cur < amount) return null;
            balances.set(user, cur - amount);
            return cur - amount;
        },
        async expire(now, limit) {
            const out = [];
            for (const [user, at] of expires) {
                if (out.length >= limit) break;
                if (at > now || !balances.has(user)) continue;
                const start = startOf(user);
                out.push({ user, balance: balances.get(user), start });
                // Back to its own start, and nothing due any more until it earns.
                starts.set(user, start);
                balances.set(user, start);
                expires.delete(user);
            }
            return out;
        },
    };
}

const collection = lazyCollections(async (db) => {
    // `points`, not the old per-channel `stream-points` (whose rows expire on
    // their own TTL). No TTL here: an expiry is a logged movement (expirePoints).
    const c = db.collection('points');
    await ensureIndex(c, { user: 1 }, { unique: true });
    await ensureIndex(c, { expiresAt: 1 });
    return c;
});

// In an update pipeline: is this the row's first write (an upsert creating it)?
const IS_NEW_ROW = { $eq: [{ $type: '$balance' }, 'missing'] };
// A new row records its start; an existing row keeps what it has (or nothing).
const START_FIELD = { $cond: [IS_NEW_ROW, POINTS_NEW_ACCOUNT_START, { $ifNull: ['$start', '$$REMOVE'] }] };
const CURRENT_BALANCE = { $ifNull: ['$balance', POINTS_NEW_ACCOUNT_START] };

const mongoStore = {
    async get(user) {
        const c = await collection();
        if (!c) return fallback.get(user);
        const doc = await c.findOne({ user }, { projection: { balance: 1 } });
        return doc ? doc.balance : POINTS_NEW_ACCOUNT_START;
    },
    async details(user) {
        const c = await collection();
        if (!c) return fallback.details(user);
        const doc = await c.findOne({ user }, { projection: { balance: 1, expiresAt: 1 } });
        return doc ? { balance: doc.balance, expiresAt: doc.expiresAt ?? null } : { balance: POINTS_NEW_ACCOUNT_START, expiresAt: null };
    },
    async startsOf(users) {
        const c = await collection();
        if (!c) return fallback.startsOf(users);
        const docs = await c.find({ user: { $in: users } }, { projection: { _id: 0, user: 1, start: 1 } }).toArray();
        const byUser = new Map(docs.map((d) => [d.user, d]));
        return new Map(users.map((u) => [u, rowStart(byUser.get(u))]));
    },
    async apply(deltas) {
        const c = await collection();
        if (!c) return fallback.apply(deltas);
        if (deltas.size === 0) return;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + POINTS_TTL_MS);
        // One bulk write. The pipeline update starts an account without a row at
        // POINTS_NEW_ACCOUNT_START (and records that) and never lets a balance
        // go below zero.
        await c.bulkWrite([...deltas].map(([user, delta]) => ({
            updateOne: {
                filter: { user },
                update: [{
                    $set: {
                        user, updatedAt: now, expiresAt,
                        start: START_FIELD,
                        balance: { $max: [0, { $add: [CURRENT_BALANCE, delta] }] },
                    },
                }],
                upsert: true,
            },
        })), { ordered: false });
    },
    async spend(user, amount) {
        const c = await collection();
        if (!c) return fallback.spend(user, amount);
        const now = new Date();
        // One atomic step, so two quick taps cannot both spend the same points:
        // take it only when the balance covers it, and read what it was before.
        const before = await c.findOneAndUpdate({ user }, [{
            $set: {
                user, updatedAt: now, expiresAt: new Date(now.getTime() + POINTS_TTL_MS),
                start: START_FIELD,
                balance: {
                    $let: {
                        vars: { cur: CURRENT_BALANCE },
                        in: { $cond: [{ $gte: ['$$cur', amount] }, { $subtract: ['$$cur', amount] }, '$$cur'] },
                    },
                },
            },
        }], { upsert: true, returnDocument: 'before', projection: { balance: 1 } });
        const had = before?.balance ?? POINTS_NEW_ACCOUNT_START;
        return had >= amount ? had - amount : null;
    },
    async expire(now, limit) {
        const c = await collection();
        if (!c) return fallback.expire(now, limit);
        const cutoff = new Date(now);
        const due = await c.find({ expiresAt: { $lte: cutoff } }, { projection: { user: 1 } }).limit(limit).toArray();
        const out = [];
        for (const { user } of due) {
            // Only if still untouched: an earning a moment ago moved its expiry on.
            // Back to where this account started (the row stays, so an account
            // from before keeps its start), with nothing due until it earns again.
            const gone = await c.findOneAndUpdate({ user, expiresAt: { $lte: cutoff } }, [
                { $set: { start: { $ifNull: ['$start', POINTS_START] }, updatedAt: cutoff } },
                { $set: { balance: '$start' } },
                { $unset: 'expiresAt' },
            ], { returnDocument: 'before', projection: { balance: 1, start: 1 } });
            if (gone) out.push({ user, balance: gone.balance, start: rowStart(gone) });
        }
        return out;
    },
};

const fallback = memoryPointsStore();
let store = mongoStore;

/** Tests swap the store (null: back to Mongo). */
function setPointsStore(next) { store = next || mongoStore; }
function pointsStore() { return store; }

let expiryOff = () => false;
/** token.js: no expiry while points are a token. */
function setPointsExpiryOff(fn) { expiryOff = fn; }
function pointsExpire() { return !expiryOff(); }

/** For the wallet: the balance and when it expires (public, like a profile stat). */
async function pointsDetails(user) {
    const d = await store.details(String(user).toLowerCase());
    return expiryOff() ? { ...d, expiresAt: null } : d;
}

/** Where each of these accounts started: POINTS_START for one from before
 *  2026-11-30, POINTS_NEW_ACCOUNT_START for a new one (token.js: the grant). */
function accountStarts(users) {
    return store.startsOf(users.map((u) => String(u).toLowerCase()));
}

function pointsBalance(user) {
    return store.get(String(user).toLowerCase());
}

/** A user's points history for the wallet, newest first. */
function pointsHistory(user, limit, before) {
    return ledgerStore().history(String(user).toLowerCase(), limit, before);
}

/** Spend points (Mongo only: no token). The balance left, or null when too
 *  few. The movement goes into the ledger right away. */
async function spendPoints(user, amount, ref) {
    const u = String(user).toLowerCase();
    const left = await store.spend(u, amount);
    if (left !== null) await ledgerStore().insert([newRow(u, -amount, 'spend', Date.now(), ref)]).catch(() => undefined);
    return left;
}

/**
 * Which of the accounts earning now get the Pro bonus, and its factor:
 * { factor, pro: Set }. Nothing is asked when the bonus is off or `kind` is
 * not an earning.
 */
async function proBonusOf(users, kind) {
    const factor = proBonusFor(kind);
    if (factor === 1 || !users.length) return { factor: 1, pro: new Set() };
    return { factor, pro: await proAccounts([...new Set(users)]) };
}

/** Move points now, with their ledger rows (a prediction's payouts, a refund,
 *  an award). An award is an earning, so it pays x2 inside a double-points
 *  window and the Pro bonus on top for a Pro member (services/points/pro.js);
 *  payouts and refunds never do. A row with the bonus records its factor
 *  (`proBonus`), so the wallet can say so. What was applied. */
async function applyPointsNow(deltas, kind, ref, at = Date.now()) {
    if (deltas.size === 0) return deltas;
    const x = pointsMultiplier(kind, at);
    const bonus = await proBonusOf([...deltas].filter(([, d]) => d > 0).map(([u]) => u), kind);
    const boosted = (u, d) => d > 0 && bonus.pro.has(u);
    const applied = x === 1 && bonus.pro.size === 0 ? deltas : new Map([...deltas].map(([u, d]) => {
        if (!(d > 0)) return [u, d];
        return [u, boosted(u, d) ? withProBonus(d * x, bonus.factor) : d * x];
    }));
    await store.apply(applied);
    await ledgerStore().insert([...applied].map(([u, d]) => ({
        ...newRow(u, d, kind, at, ref), ...(boosted(u, deltas.get(u)) ? { proBonus: bonus.factor } : {}),
    }))).catch(() => undefined);
    return applied;
}

/**
 * Reset the balances untouched for POINTS_TTL_DAYS to where each account
 * started, each as an `expire` movement (delta: what it takes to get back to
 * that start), so the wallet history and the chain both show it. A balance
 * already at its start just stops expiring, with nothing to log.
 */
async function expirePoints(now = Date.now(), limit = 500) {
    if (expiryOff()) return 0;
    const gone = await store.expire(now, limit);
    const rows = gone.filter((g) => g.balance !== g.start).map((g) => newRow(g.user, g.start - g.balance, 'expire', now));
    if (rows.length) await ledgerStore().insert(rows);
    return gone.length;
}

/** The writer's batch (every POINTS_BATCH_MIN): expire what is due, then log
 *  what is not on the chain yet. Earnings arrive already batched from hangouts
 *  (live.js), so unlike the hangouts server there is nothing pending in memory. */
async function flushPoints(now = Date.now(), { chain = true } = {}) {
    if (!chain) return;
    await expirePoints(now).catch(() => 0);
    await logPendingToChain().catch(() => 0);
}

// ── daily caps on watching and streaming ──────────────────────────────────

// What each account earned watching or streaming today (UTC), by `user|kind`.
// After a restart the day's total is read back from the ledger once.
const liveToday = new Map();
const liveDay = (at) => new Date(at).toISOString().slice(0, 10);

async function liveSoFar(user, kind, at) {
    const key = `${user}|${kind}`;
    const day = liveDay(at);
    const hit = liveToday.get(key);
    if (hit && hit.day === day) return hit;
    let points = 0;
    try {
        const midnight = Date.parse(`${day}T00:00:00Z`);
        // Newest first: today's rows come before anything older.
        for (const r of await ledgerStore().history(user, 500)) {
            if (r.at < midnight) break;
            // The ledger has what was paid (doubled in a window, the Pro bonus on
            // top): count the base, so a Pro member's cap is not reached early.
            if (r.kind === kind && r.delta > 0 && liveDay(r.at) === day) {
                points += baseOf(r.delta, pointsMultiplier(kind, r.at) * (r.proBonus > 1 ? r.proBonus : 1));
            }
        }
    } catch { /* unknown: count from now */ }
    const fresh = { day, points };
    liveToday.set(key, fresh);
    return fresh;
}

/** What of `points` (watching or streaming) `user` may still earn today: the rest up to the daily cap. */
async function liveAllowance(user, kind, points, at = Date.now()) {
    const cap = kind === 'watch' ? WATCH_POINTS_PER_DAY : STREAM_POINTS_PER_DAY;
    const t = await liveSoFar(user, kind, at);
    const allowed = Math.max(0, Math.min(points, cap - t.points));
    t.points += allowed;
    return allowed;
}

/** Give back an allowance that was not paid after all (a duplicate id, a failed write). */
async function returnLiveAllowance(user, kind, points, at = Date.now()) {
    const hit = liveToday.get(`${user}|${kind}`);
    if (hit && hit.day === liveDay(at)) hit.points = Math.max(0, hit.points - points);
}

const lastPairReward = new Map();
/** Once an hour per pair (and kind): two friends raiding each other back and forth earn it once. */
const pairKey = (kind, a, b, who) => `${kind}|${[a, b].sort().join('|')}${who ? `|${who}` : ''}`;
function pairDue(kind, a, b, now, who = '') {
    const k = pairKey(kind, a, b, who);
    const last = lastPairReward.get(k);
    if (last !== undefined && now - last < PAIR_REWARD_GAP_MS) return false;
    lastPairReward.set(k, now);
    return true;
}

/** Undo a pairDue that paid nothing after all (a duplicate id, a failed write). */
function pairForget(kind, a, b, who = '') { lastPairReward.delete(pairKey(kind, a, b, who)); }

/** Drop rate-limit memory older than its window (the 10-minute sweep). */
function sweepPoints(now = Date.now()) {
    for (const [k, at] of lastPairReward) if (now - at >= PAIR_REWARD_GAP_MS) lastPairReward.delete(k);
    const today = liveDay(now);
    for (const [k, t] of liveToday) if (t.day !== today) liveToday.delete(k);
}

function resetPointsEarning() {
    liveToday.clear();
    lastPairReward.clear();
}

module.exports = {
    POINTS_START, POINTS_NEW_ACCOUNT_START, POINTS_TTL_DAYS, WATCH_POINTS_PER_MIN, STREAM_POINTS_PER_MIN, WATCH_POINTS_PER_DAY, STREAM_POINTS_PER_DAY,
    CHAT_POINTS_PER_MESSAGE_MAX, CHAT_POINTS_PER_MIN_MAX, RAID_POINTS, BATTLE_POINTS, PAIR_REWARD_GAP_MS, BOOST_POINTS_BASE,
    BOOST_POINTS_PER_HBD, BOOST_POINTS_MAX, POINTS_BOOST_MIN, POINTS_BOOST_MAX, POINTS_PER_HBD, POINTS_BATCH_MIN,
    pointsAccount, boostReward, chatWords,
    setPointsMultiplier, pointsMultiplier, proBonusOf,
    memoryPointsStore, setPointsStore, pointsStore,
    setPointsExpiryOff, pointsExpire, pointsDetails, pointsBalance, pointsHistory, accountStarts,
    spendPoints, applyPointsNow, expirePoints, flushPoints,
    liveAllowance, returnLiveAllowance, pairDue, pairForget, sweepPoints, resetPointsEarning,
};
