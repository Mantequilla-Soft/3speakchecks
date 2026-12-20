/**
 * 3Speak Points, the core routes (services/points/*): balances, history,
 * sending points, a spend's status, and the internal routes the live server
 * (hangouts) uses to pay what was earned in a room and to spend for a room
 * effect. Moved from the hangouts server with the same paths and answers
 * (its routes/polls.ts and routes/pointsToken.ts), so clients only change the
 * base URL and how they say who they are (utils/pointsAuth.js).
 *
 * Public:
 *   GET  /points                          user          { balance }
 *   GET  /users/:account/points           none          { account, balance, expiresAt, start, ttlDays, earn, boostMin, token? }
 *   GET  /users/:account/points/history   none          { account, items, next }   ?before=<ms>&limit=
 *                                                         (an item: { id, delta, kind, ref?, at, tx, proBonus? })
 *   POST /points/transfer                 user + ban    201 { balance, to, amount } | 202 | 400 | 428 | 503
 *   GET  /points/spends/:id               user          the spend (a pending one is polled here)
 *   GET  /points/:channel                 user          { channel, balance }  (routes/pointsChannel.js, mounted last)
 * Internal (x-points-internal: POINTS_INTERNAL_SECRET):
 *   POST /points/internal/earn            { rows } -> { results }
 *   POST /points/internal/spend           a room effect paid with points
 *   POST /points/internal/complete        the effect played: what the spend shows
 *   POST /points/internal/refund          the effect could not happen
 *   POST /points/internal/settle          a prediction ended
 *   POST /points/internal/apply           points moved by the live side (token off predictions)
 *   POST /points/internal/polls-live      the running predictions (orphan stakes)
 *   GET  /points/internal/spends/:id      ?user= a spend's raw state (never completes it)
 *   GET  /points/internal/balance         ?user=
 *   GET  /points/internal/member          ?channel=&user=
 *
 * Every route is 404 while POINTS_ENABLED is off. Mounted before the
 * streamStats auth gate (see server.js).
 */
const express = require('express');
const { getDb } = require('../utils/db');
const {
    checkPointsBan, pointsGate, pointsLimiter, requirePointsInternal, requirePointsUser, requirePointsSpender,
} = require('../utils/pointsAuth');
const {
    BATTLE_POINTS, BOOST_POINTS_BASE, BOOST_POINTS_MAX, BOOST_POINTS_PER_HBD, CHAT_POINTS_PER_MIN_MAX, POINTS_BOOST_MIN,
    POINTS_TTL_DAYS, RAID_POINTS, STREAM_POINTS_PER_DAY, STREAM_POINTS_PER_MIN, WATCH_POINTS_PER_DAY,
    WATCH_POINTS_PER_MIN, accountStarts, pointsAccount, pointsBalance, pointsDetails, pointsHistory, pointsStore,
} = require('../services/points/points');
const { ledgerStore, newRow } = require('../services/points/ledger');
const {
    PointsSpendError, chainBalance, completeLiveSpend, refundSpend, setLivePolls, settlePrediction, spendNow, spendStatus,
    tokenInfo, tokenLive, tokenStore,
} = require('../services/points/token');
const { TRANSFER_MAX, transferPoints } = require('../services/points/transfer');
const { earnLive, EARN_ROWS_MAX } = require('../services/points/live');
const { sendSpendError, sendSpendPending } = require('../services/points/http');

const router = express.Router();

const ACCOUNT_PARAM_RE = /^[A-Za-z][A-Za-z0-9.-]{2,15}$/;
const TO_RE = /^@?[a-z][a-z0-9.-]{2,15}$/;
const POST_RE = /^[a-z][a-z0-9.-]{2,15}\/[a-z0-9-]{1,255}$/;
const TX_RE = /^[0-9a-fA-F]{40}$/;
const ID_RE = /^[A-Za-z0-9_:.@|/~+=-]{1,200}$/;
/** Longer than the 'promote' completer can take with its retries. */
const PROMOTE_BOOKING_MS = 2 * 60 * 1000;
const LIVE_SPEND_KINDS = new Set(['boost', 'stake', 'shop']);
const APPLY_KINDS = new Set(['prediction', 'refund', 'payout']);

const bad = (res, message) => res.status(400).json({ message });
const noStore = (res) => res.set('Cache-Control', 'no-store');
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/** Mongo writes are switched off on this instance (ENABLE_MONGO_WRITES=false). */
const writesOff = () => String(process.env.ENABLE_MONGO_WRITES || '').toLowerCase() === 'false';
function writable(_req, res, next) {
    if (writesOff()) return res.status(503).json({ message: 'Writes disabled', code: 'unavailable' });
    return next();
}

/** Agent B's awards module for the wallet's "what earns points" numbers (defaults until it is there). */
function awardNumbers() {
    try {
        const a = require('../services/points/awards');
        return { login: a.LOGIN_POINTS, rank: a.RANK_POINTS, remix: a.REMIX_POINTS, remixPerDay: a.REMIX_PER_DAY };
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && err.message.includes('services/points/awards')) {
            return { login: 1, rank: 100, remix: 100, remixPerDay: 3 };
        }
        throw err;
    }
}

/** Agent C's membership pays (spend ids `mp-`), or null while that module is not there. */
function memberPays() {
    try {
        return require('../services/points/membershipPay');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && err.message.includes('services/points/membershipPay')) return null;
        throw err;
    }
}

async function tokenBalances(account) {
    const [onChain, unminted] = await Promise.all([
        chainBalance(account).catch(() => null),
        ledgerStore().unmintedTotal(account).catch(() => 0),
    ]);
    return { onChain, unminted };
}

// Each route carries the gate itself (not a router-wide '/points' prefix), so
// PUT /points/grant (routes/pointsGrant.js, live today) keeps working with points off.
// ── public ────────────────────────────────────────────────────────────────

// The signed-in account's points (one balance across all streams).
router.get('/points', pointsGate, pointsLimiter(30), requirePointsUser, async (req, res) => {
    noStore(res);
    res.json({ balance: await pointsBalance(req.pointsUser) });
});

// Anyone's balance by account name (the 3Speak wallet shows it), with when
// it expires and what earns points, so the page needs no session here.
router.get('/users/:account/points', pointsGate, pointsLimiter(60), async (req, res) => {
    if (!ACCOUNT_PARAM_RE.test(req.params.account)) return bad(res, 'account must be a Hive account');
    const account = req.params.account.toLowerCase();
    const [{ balance, expiresAt }, starts] = await Promise.all([pointsDetails(account), accountStarts([account])]);
    const awards = awardNumbers();
    noStore(res);
    return res.json({
        account,
        balance,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        // Where this account started: 1000 from before 2026-11-30, 0 since.
        start: starts.get(account) ?? 0,
        ttlDays: POINTS_TTL_DAYS,
        earn: {
            watchPerMin: WATCH_POINTS_PER_MIN,
            watchPerDay: WATCH_POINTS_PER_DAY,
            chatPerWord: 1,
            chatPerMinMax: CHAT_POINTS_PER_MIN_MAX,
            streamPerMin: STREAM_POINTS_PER_MIN,
            streamPerDay: STREAM_POINTS_PER_DAY,
            raid: RAID_POINTS,
            battle: BATTLE_POINTS,
            boostBase: BOOST_POINTS_BASE,
            boostPerHbd: BOOST_POINTS_PER_HBD,
            boostMax: BOOST_POINTS_MAX,
            login: awards.login,
            rank: awards.rank,
            remix: awards.remix,
            remixPerDay: awards.remixPerDay,
        },
        boostMin: POINTS_BOOST_MIN,
        // 3SP: what is on Magi now, and the earnings not minted yet.
        ...(await tokenLive() ? { token: { ...tokenInfo(), ...(await tokenBalances(account)) } } : {}),
    });
});

// The wallet's points history: newest first, `before` (ms) pages back. Public
// like the chain log it mirrors (watching and chat rows name no stream).
router.get('/users/:account/points/history', pointsGate, pointsLimiter(60), async (req, res) => {
    if (!ACCOUNT_PARAM_RE.test(req.params.account)) return bad(res, 'account must be a Hive account');
    const account = req.params.account.toLowerCase();
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    const limit = req.query.limit === undefined ? 30 : Number(req.query.limit);
    if (before !== undefined && !isInt(before, 0, Number.MAX_SAFE_INTEGER)) return bad(res, 'before must be a time in ms');
    if (!isInt(limit, 1, 100)) return bad(res, 'limit must be 1 to 100');
    const rows = await pointsHistory(account, limit, before);
    noStore(res);
    return res.json({
        account,
        items: rows.map((r) => ({
            id: r.id, delta: r.delta, kind: r.kind, ...(r.ref ? { ref: r.ref } : {}), at: new Date(r.at).toISOString(), tx: r.tx,
            // An earning that got the Pro bonus: its factor (1.25).
            ...(r.proBonus ? { proBonus: r.proBonus } : {}),
        })),
        next: rows.length === limit ? rows[rows.length - 1].at : null,
    });
});

// Send points to another account (services/points/transfer.js): from the
// wallet, or as a points tip on one of the receiver's posts (`post`).
router.post('/points/transfer', pointsGate, pointsLimiter(10), requirePointsSpender, checkPointsBan, writable, async (req, res) => {
    const from = pointsAccount(req.pointsUser);
    if (!from) return bad(res, 'Not a Hive account.');
    const b = plainObject(req.body) || {};
    if (typeof b.to !== 'string' || !TO_RE.test(b.to)) return bad(res, 'to must be a Hive account');
    if (!isInt(b.amount, 1, TRANSFER_MAX)) return bad(res, `amount must be a whole number from 1 to ${TRANSFER_MAX}`);
    if (b.post !== undefined && (typeof b.post !== 'string' || !POST_RE.test(b.post))) return bad(res, 'post must be <author>/<permlink>');
    if (b.burnTx !== undefined && (typeof b.burnTx !== 'string' || !TX_RE.test(b.burnTx))) return bad(res, 'burnTx must be a transaction id');
    try {
        const out = await transferPoints({ from, to: b.to, amount: b.amount, ...(b.post ? { post: b.post } : {}), ...(b.burnTx ? { burnTx: b.burnTx } : {}) });
        if (out.pending) return sendSpendPending(res, out.spendId);
        return res.status(201).json(out);
    } catch (err) {
        if (err instanceof PointsSpendError) return sendSpendError(res, err);
        throw err;
    }
});

/** A spend as its owner sees it (GET /points/spends/:id). */
function spendView(s, balance, now = Date.now()) {
    // A promotion or a shop order is 'ok' once its burn is, but done only when
    // the completer's result is saved (it may still retry the checker, or end
    // refunded): until then it reads as still pending. A live spend likewise
    // until hangouts completed it (POST /points/internal/complete).
    const booking = s.status === 'ok' && s.result === undefined && (
        s.live || ((s.purpose.type === 'promote' || s.purpose.type === 'shop') && now - (s.doneAt ?? 0) < PROMOTE_BOOKING_MS)
    );
    return {
        id: s.id,
        status: booking ? 'sent' : s.status,
        amount: s.amount,
        type: s.purpose.type,
        tx: s.tx,
        ...(s.error ? { message: s.error } : {}),
        ...(s.status === 'ok' && s.purpose.type === 'boost' && s.result ? { boost: s.result } : {}),
        ...(s.status === 'ok' && s.purpose.type === 'promote' && s.result ? { promotedUntil: s.result.promotedUntil ?? null } : {}),
        ...(s.status === 'ok' && s.purpose.type === 'shop' && s.result ? { order: s.result.order ?? null } : {}),
        balance,
    };
}

// A spend of the signed-in account (a pending points boost, stake, promotion,
// shop order or membership pay).
router.get('/points/spends/:id', pointsGate, pointsLimiter(60), requirePointsUser, async (req, res) => {
    const { id } = req.params;
    if (id.length > 64) return bad(res, 'id is too long');
    noStore(res);
    // A membership or paid playlist paid with points (agent C's membershipPay.js).
    if (id.startsWith('mp-')) {
        const mp = memberPays();
        const d = mp ? await mp.memberPayStatus(req.pointsUser, id) : null;
        if (!d) return res.status(404).json({ message: 'No such spend.' });
        return res.json({ ...mp.payView(d), balance: await pointsBalance(req.pointsUser) });
    }
    const s = await spendStatus(req.pointsUser, id);
    if (!s) return res.status(404).json({ message: 'No such spend.' });
    return res.json(spendView(s, await pointsBalance(req.pointsUser)));
});

// ── internal (hangouts) ───────────────────────────────────────────────────

const internal = express.Router();
internal.use(pointsGate, requirePointsInternal);

// What was earned in the live rooms, in batches (services/points/live.js).
internal.post('/earn', writable, async (req, res) => {
    const rows = plainObject(req.body)?.rows;
    if (!Array.isArray(rows) || rows.length > EARN_ROWS_MAX) return bad(res, `rows must be a list of at most ${EARN_ROWS_MAX}`);
    noStore(res);
    return res.json({ results: await earnLive(rows) });
});

/** The answer for a spend that exists already (a repeat of the same client id). */
async function sendExisting(res, s) {
    if (s.status === 'sent') return sendSpendPending(res, s.id);
    if (s.status === 'ok') return res.status(201).json({ spendId: s.id, status: s.status, balance: await pointsBalance(s.user) });
    return res.status(409).json({ message: s.error || 'The spend did not go through.', code: 'failed', spendId: s.id, status: s.status });
}

// A room effect paid with points: a points boost, a prediction stake, a live
// shop item. Burn first while the token is live (428 with the op when the
// user's wallet must sign), the Mongo balance otherwise. Hangouts plays the
// effect, then completes the spend (or refunds it).
internal.post('/spend', writable, async (req, res) => {
    const b = plainObject(req.body) || {};
    const user = pointsAccount(b.user);
    if (!user || user !== String(b.user).toLowerCase()) return bad(res, 'user must be a Hive account');
    if (!isInt(b.amount, 1, TRANSFER_MAX)) return bad(res, 'amount must be a whole number of points');
    if (typeof b.kind !== 'string' || !LIVE_SPEND_KINDS.has(b.kind)) return bad(res, `kind must be one of ${[...LIVE_SPEND_KINDS].join(', ')}`);
    if (b.id !== undefined && (typeof b.id !== 'string' || !ID_RE.test(b.id))) return bad(res, 'id must be a short id');
    if (b.burnTx !== undefined && (typeof b.burnTx !== 'string' || !TX_RE.test(b.burnTx))) return bad(res, 'burnTx must be a transaction id');
    const ref = typeof b.ref === 'string' ? b.ref.slice(0, 300) : '';
    const room = typeof b.room === 'string' ? b.room.slice(0, 300) : '';
    const extra = plainObject(b.purpose) || {};
    const purpose = { ...extra, type: b.kind, room: room || ref };
    if (b.kind === 'stake') {
        purpose.poll = typeof extra.poll === 'string' ? extra.poll : ref;
        const option = Number.isInteger(b.option) ? b.option : extra.option;
        if (!purpose.poll || !isInt(option, 0, 9)) return bad(res, 'a stake needs its poll (ref) and option');
        purpose.option = option;
    }
    if (b.item !== undefined) purpose.item = String(b.item).slice(0, 64);
    if (plainObject(b.data)) purpose.data = b.data;
    const channel = pointsAccount(b.channel) || pointsAccount(extra.recipient) || undefined;
    if (!purpose.room) return bad(res, 'ref or room is required');

    if (b.id) {
        const seen = await tokenStore().spendByClientId(b.id);
        if (seen) return sendExisting(res, seen);
    }
    const db = getDb();
    if (db && await db.collection('embed-users').findOne({ username: user, banned: true }, { projection: { _id: 1 } })) {
        return res.status(403).json({ message: 'Your account has been suspended.', code: 'banned' });
    }
    try {
        const out = await spendNow(user, b.amount, purpose, {
            ...(b.burnTx ? { burnTx: b.burnTx } : {}),
            doc: { live: true, ...(b.id ? { clientId: b.id } : {}), ...(channel ? { channel } : {}) },
        });
        if (out.state === 'pending') return sendSpendPending(res, out.spend.id);
        return res.status(201).json({ spendId: out.spend.id, status: out.spend.status, balance: out.balance });
    } catch (err) {
        if (err instanceof PointsSpendError) {
            if (err.code === 'used' && b.id) {
                const seen = await tokenStore().spendByClientId(b.id);
                if (seen) return sendExisting(res, seen);
            }
            return sendSpendError(res, err);
        }
        throw err;
    }
});

// The room effect played: keep what the SDK should see on the spend.
internal.post('/complete', writable, async (req, res) => {
    const b = plainObject(req.body) || {};
    if (typeof b.spendId !== 'string' || b.spendId.length > 64) return bad(res, 'spendId is required');
    const s = await completeLiveSpend(b.spendId, b.result === undefined ? null : b.result);
    if (!s) return res.status(404).json({ message: 'No such spend.' });
    // Not paid, or a refund claimed it first (settled, never completed).
    if (s.status !== 'ok' || s.completedAt === undefined) {
        return res.status(409).json({ message: 'That spend is not paid.', code: 'not_paid', status: s.status === 'ok' ? 'refunded' : s.status });
    }
    return res.json({ completed: true, spendId: s.id });
});

// The room effect could not happen: the points come back (once, and never
// after hangouts completed the spend).
internal.post('/refund', writable, async (req, res) => {
    const b = plainObject(req.body) || {};
    if (typeof b.spendId !== 'string' || b.spendId.length > 64) return bad(res, 'spendId is required');
    const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 300) : undefined;
    const r = await refundSpend(b.spendId, reason);
    if (!r) return res.status(404).json({ message: 'No such spend.' });
    const { outcome, spend: s } = r;
    if (outcome === 'completed') {
        return res.status(409).json({ message: 'That spend was completed: its effect played.', code: 'not_refundable', reason: 'completed', status: s.status });
    }
    if (outcome === 'not_refundable') return res.status(409).json({ message: 'That spend cannot be refunded.', code: 'not_refundable', status: s.status });
    // `already`: refunded before, nothing changed now.
    return res.json({ refunded: true, ...(outcome === 'already' ? { already: true } : {}), spendId: s.id, balance: await pointsBalance(s.user) });
});

// A prediction ended: the winners split the pot of its stakes; null gives every stake back.
internal.post('/settle', writable, async (req, res) => {
    const b = plainObject(req.body) || {};
    if (typeof b.poll !== 'string' || !b.poll || b.poll.length > 100) return bad(res, 'poll is required');
    if (!(b.winner === null || isInt(b.winner, 0, 9))) return bad(res, 'winner must be an option or null');
    const out = await settlePrediction(b.poll, b.winner);
    return res.json({ payouts: Object.fromEntries(out) });
});

// Points the live side moves itself (a token-off prediction's payouts, a
// refund it worked out): once per id and account.
internal.post('/apply', writable, async (req, res) => {
    const b = plainObject(req.body) || {};
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad(res, 'id is required');
    if (typeof b.kind !== 'string' || !APPLY_KINDS.has(b.kind)) return bad(res, `kind must be one of ${[...APPLY_KINDS].join(', ')}`);
    if (!Array.isArray(b.deltas) || b.deltas.length === 0 || b.deltas.length > 500) return bad(res, 'deltas must be a list');
    const ref = typeof b.ref === 'string' && b.ref ? b.ref.slice(0, 300) : undefined;
    const rows = [];
    for (const d of b.deltas) {
        const user = pointsAccount(d?.user);
        if (!user || !Number.isInteger(d.delta) || d.delta === 0 || Math.abs(d.delta) > TRANSFER_MAX) return bad(res, 'each delta needs a user and a whole number');
        rows.push({ ...newRow(user, d.delta, b.kind, Date.now(), ref), id: `ap:${b.id}:${user}` });
    }
    const ledger = ledgerStore();
    const inserted = new Set(await ledger.insertNew(rows));
    const won = rows.filter((r) => inserted.has(r.id));
    const deltas = new Map();
    for (const r of won) deltas.set(r.user, (deltas.get(r.user) ?? 0) + r.delta);
    try {
        await pointsStore().apply(deltas);
    } catch (err) {
        await ledger.remove(won.map((r) => r.id)).catch(() => undefined);
        throw err;
    }
    return res.json({ applied: won.map((r) => r.user), already: rows.filter((r) => !inserted.has(r.id)).map((r) => r.user) });
});

// The predictions running in hangouts now (every minute): a stake whose
// prediction is gone comes back (services/points/token.js refundOrphanStakes).
internal.post('/polls-live', writable, async (req, res) => {
    const polls = plainObject(req.body)?.polls;
    if (!Array.isArray(polls) || polls.length > 1000 || polls.some((p) => typeof p !== 'string' || p.length > 100)) {
        return bad(res, 'polls must be a list of poll ids');
    }
    await setLivePolls(polls);
    return res.json({ ok: true, polls: polls.length });
});

// A spend's raw state for hangouts' follower (it never completes anything):
// sent, ok, failed, refunded, unknown; `completed` once hangouts completed a live spend.
internal.get('/spends/:id', async (req, res) => {
    const user = pointsAccount(req.query.user);
    if (!user) return bad(res, 'user must be a Hive account');
    if (req.params.id.length > 64) return bad(res, 'id is too long');
    const s = await tokenStore().getSpend(req.params.id);
    noStore(res);
    if (!s || s.user !== user) return res.status(404).json({ message: 'No such spend.', code: 'not_found' });
    return res.json({
        id: s.id, status: s.status, user: s.user, amount: s.amount, type: s.purpose.type,
        completed: s.result !== undefined, ...(s.error ? { message: s.error } : {}),
    });
});

internal.get('/balance', async (req, res) => {
    const user = pointsAccount(req.query.user);
    if (!user) return bad(res, 'user must be a Hive account');
    const { balance, expiresAt } = await pointsDetails(user);
    noStore(res);
    return res.json({
        user, balance, expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        ...(await tokenLive() ? await tokenBalances(user) : {}),
    });
});

// Is `user` an active member of `channel` (utils/memberships.js)?
internal.get('/member', async (req, res) => {
    const user = pointsAccount(req.query.user);
    const channel = pointsAccount(req.query.channel);
    if (!user || !channel) return bad(res, 'channel and user must be Hive accounts');
    const db = getDb();
    if (!db) return res.status(503).json({ message: 'Unavailable' });
    const { activeChannelsOf } = require('../utils/memberships');
    const member = (await activeChannelsOf(db, user, [channel])).has(channel);
    noStore(res);
    return res.json({ channel, user, member });
});

router.use('/points/internal', internal);

module.exports = router;
module.exports.spendView = spendView;
