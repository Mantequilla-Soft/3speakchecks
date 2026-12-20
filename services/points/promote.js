/**
 * Promote a 3Speak video (Discover #1) with points, PROMOTE_POINTS_PER_24H a day
 * (ported from hangouts lib/promotePoints.ts). The checker owns the promotion:
 * utils/promoted.js says whether a video can be promoted and for how many days,
 * and utils/promoteCredit.js books it, once per spend id. In hangouts both were
 * HTTP calls to the checker (GET /promote/eligible, PUT /promote/points); here
 * they are in process.
 *
 *   token on   the user burns the points first (spendOnChain); the 'promote'
 *              completer below books it once Magi confirms the burn.
 *   token off  the Mongo balance pays, the booking follows at once, and the
 *              points come back when it is turned down.
 *
 * The spend's ledger ref is 'promote:<author>/<permlink>', so the wallet history
 * can say which video it was for.
 *
 * Pro perk: one free 24 h promotion every POINTS_PRO_FREE_PROMOTE_DAYS (7),
 * rolling from the last free one (promoteFree, `free: true` on the route). It
 * spends no points and is booked as a payment row of its own
 * (utils/promoteCredit.js bookFreePromotion), which is also what the limit reads.
 */
const crypto = require('crypto');
const dbModule = require('../../utils/db');
const { ENABLE_MONGO_WRITES } = require('../../utils/config');
const { promotionEligibility } = require('../../utils/promoted');
const promoteCredit = require('../../utils/promoteCredit');
const { applyPointsNow, pointsBalance, spendPoints } = require('./points');
const { PointsSpendError, registerSpendCompleter, registerSpendUndo, spendOnChain, tokenLive } = require('./token');
const { proFreePromoteDays } = require('./pro');
const users = require('./users');

const PROMOTE_MAX_DAYS = 7;
/** A free Pro promotion runs this long, no more. */
const FREE_PROMOTE_DAYS = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

const perDay = () => {
    const n = Math.floor(Number(process.env.PROMOTE_POINTS_PER_24H || 5000));
    return Number.isFinite(n) && n >= 1 ? n : 5000;
};

/** Waits between booking attempts: a thrown database error is tried again. */
let retryDelays = [1000, 3000, 6000];
/** Tests: no waiting. */
function setPromoteRetryDelays(ms) { retryDelays = ms; }

class PromoteError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

/** Promotions are booked in process: on wherever points are (POINTS_ENABLED, the routes' gate). */
function promoteEnabled() { return true; }

function promoteQuote() {
    return { per24h: perDay(), maxDays: PROMOTE_MAX_DAYS, enabled: promoteEnabled() };
}

const promoteRef = (author, permlink) => `promote:${author}/${permlink}`;
const unavailable = () => new PromoteError(503, 'unavailable', 'Promotions cannot be booked right now. Try again in a minute.');

/** { eligible, reason?, promotedUntil, maxDays } for this video. Throws 503 when the database does not answer. */
async function promoteEligibility(author, permlink) {
    let e;
    try {
        const db = dbModule.getDb();
        if (!db) throw new Error('no database');
        e = await promotionEligibility(db, author, permlink);
    } catch (_) {
        throw unavailable();
    }
    return {
        eligible: !e.reason, ...(e.reason ? { reason: String(e.reason) } : {}),
        promotedUntil: e.untilMs > Date.now() ? promoteCredit.isoOrNull(e.untilMs) : null,
        maxDays: Math.max(0, Math.floor(Number(e.maxDays) || 0)),
    };
}

/** Turned down for good (or kept failing): the points come back. */
class PromoteCreditError extends Error {
    constructor(message, transient) {
        super(message);
        this.transient = transient;
    }
}

const refusals = {
    not_found: 'That video cannot be found.',
    ineligible: 'That video cannot be promoted.',
    too_long: 'That runs longer than a promotion can.',
};

/**
 * Book `days` for the video under `spendId`. A spend id is credited once, so a
 * retry is safe: a thrown (database) error is tried again; a refusal is final.
 * Returns { promotedUntil }.
 */
async function creditPromotion(input) {
    if (!ENABLE_MONGO_WRITES) throw new PromoteCreditError('The promotion could not be booked.', true);
    for (let attempt = 0; ; attempt += 1) {
        let out;
        try {
            const db = dbModule.getDb();
            if (!db) throw new Error('no database');
            out = await promoteCredit.bookPointsPromotion(db, {
                author: input.author, permlink: input.permlink, days: input.days, spendId: input.spendId, user: input.user, points: input.points,
            });
        } catch (_) {
            if (attempt >= retryDelays.length) throw new PromoteCreditError('The promotion could not be booked.', true);
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
        }
        if (out.status === 200 && out.body.promotedUntil !== undefined) return { promotedUntil: out.body.promotedUntil };
        throw new PromoteCreditError(refusals[out.body.code] || 'The promotion was turned down.', false);
    }
}

/**
 * Spend the user's points on promoting author/permlink for `days`
 * ({ user, author, permlink, days, burnTx? }): { promotedUntil, balance }, or
 * { pending: true, spendId }. Checks the video first, so a video that cannot be
 * promoted costs nothing. Throws PromoteError (route shapes) or PointsSpendError.
 */
async function promoteWithPoints(input) {
    if (!promoteEnabled()) throw new PromoteError(404, 'not_found', 'Not found');
    const user = String(input.user).toLowerCase();
    const author = String(input.author).toLowerCase();
    const permlink = input.permlink;
    const days = Math.floor(Number(input.days));
    if (!Number.isInteger(days) || days < 1 || days > PROMOTE_MAX_DAYS) {
        throw new PromoteError(400, 'invalid', `A promotion runs 1 to ${PROMOTE_MAX_DAYS} days.`);
    }

    const e = await promoteEligibility(author, permlink);
    if (!e.eligible) throw new PromoteError(409, 'ineligible', 'This video cannot be promoted.', { reason: e.reason || 'unavailable' });
    if (days > e.maxDays) {
        throw new PromoteError(400, 'too_long', e.maxDays > 0
            ? `This video can be promoted for ${e.maxDays} more day${e.maxDays === 1 ? '' : 's'} at most.`
            : 'This video is already promoted for as long as it can be.', { maxDays: e.maxDays });
    }

    const amount = perDay() * days;
    const ref = promoteRef(author, permlink);

    // The token: burn first, booked by the 'promote' completer once confirmed.
    if (await tokenLive()) {
        const purpose = { type: 'promote', room: ref, author, permlink, days };
        const res = await spendOnChain(user, amount, purpose, { burnTx: input.burnTx, fast: true });
        if (res.state === 'pending') return { pending: true, spendId: res.spend.id };
        return { promotedUntil: (res.result && res.result.promotedUntil) || null, balance: res.balance };
    }

    const balance = await spendPoints(user, amount, ref);
    if (balance === null) throw new PointsSpendError(400, 'insufficient', 'You do not have that many points.');
    try {
        const { promotedUntil } = await creditPromotion({ spendId: `m-${crypto.randomBytes(8).toString('hex')}`, user, author, permlink, days, points: amount });
        return { promotedUntil, balance };
    } catch (err) {
        // Not booked: give the points back.
        await applyPointsNow(new Map([[user, amount]]), 'refund', ref).catch(() => undefined);
        const transient = !(err instanceof PromoteCreditError) || err.transient;
        const why = err instanceof Error ? err.message : 'The promotion could not be booked.';
        if (transient) throw new PointsSpendError(503, 'unavailable', `${why} Your points are back.`);
        throw new PointsSpendError(409, 'failed', `${why} Your points are back.`);
    }
}

// ── the free Pro promotion ────────────────────────────────────────────────

/** Is `user` Pro now (a fresh read: a decision, not a feed)? Throws 503 when the database does not answer. */
async function proNow(user) {
    try {
        return users.isProNow(await users.getPremiumStatus(user));
    } catch (_) {
        throw unavailable();
    }
}

/** When `user` may have the next free promotion (ms), or null when it is free now. */
async function freeNextAt(user, intervalMs, now) {
    let last;
    try {
        const db = dbModule.getDb();
        if (!db) throw new Error('no database');
        last = await promoteCredit.lastFreePromotion(db, user);
    } catch (_) {
        throw unavailable();
    }
    const at = last ? new Date(last.processedAt).getTime() + intervalMs : null;
    return at !== null && at > now ? at : null;
}

/**
 * GET /points/promote/free: { pro, available, nextAt, days }. With the perk
 * off (POINTS_PRO_FREE_PROMOTE_DAYS=0) nothing is available, nextAt null.
 */
async function freePromoteState(user, now = Date.now()) {
    const u = String(user).toLowerCase();
    const pro = await proNow(u);
    const days = proFreePromoteDays();
    if (!pro || days === 0) return { pro, available: false, nextAt: null, days: FREE_PROMOTE_DAYS };
    const nextAt = await freeNextAt(u, days * DAY_MS, now);
    return { pro, available: nextAt === null, nextAt, days: FREE_PROMOTE_DAYS };
}

/**
 * The free Pro promotion ({ user, author, permlink, days }): { promotedUntil,
 * balance, free: true }, the balance untouched. Every check of a paid one
 * still applies. Throws PromoteError: 400 free_days (not 1 day), 403
 * pro_required, 403 free_off (the perk is off), 409 free_used (+ nextAt), and
 * the paid one's ineligible / too_long / unavailable.
 */
async function promoteFree(input, now = Date.now()) {
    if (!promoteEnabled()) throw new PromoteError(404, 'not_found', 'Not found');
    const user = String(input.user).toLowerCase();
    const author = String(input.author).toLowerCase();
    const permlink = input.permlink;
    if (input.days !== FREE_PROMOTE_DAYS) {
        throw new PromoteError(400, 'free_days', `A free promotion runs ${FREE_PROMOTE_DAYS} day.`);
    }
    const intervalDays = proFreePromoteDays();
    if (intervalDays === 0) throw new PromoteError(403, 'free_off', 'Free promotions are switched off right now.');
    if (!(await proNow(user))) throw new PromoteError(403, 'pro_required', 'A free promotion comes with 3Speak Pro.');
    const intervalMs = intervalDays * DAY_MS;
    const nextAt = await freeNextAt(user, intervalMs, now);
    if (nextAt !== null) throw new PromoteError(409, 'free_used', 'You used your free promotion already.', { nextAt });

    const e = await promoteEligibility(author, permlink);
    if (!e.eligible) throw new PromoteError(409, 'ineligible', 'This video cannot be promoted.', { reason: e.reason || 'unavailable' });
    if (FREE_PROMOTE_DAYS > e.maxDays) {
        throw new PromoteError(400, 'too_long', 'This video is already promoted for as long as it can be.', { maxDays: e.maxDays });
    }
    if (!ENABLE_MONGO_WRITES) throw unavailable();

    let out;
    try {
        const db = dbModule.getDb();
        if (!db) throw new Error('no database');
        out = await promoteCredit.bookFreePromotion(db, { user, author, permlink, days: FREE_PROMOTE_DAYS, intervalMs, now });
    } catch (_) {
        throw unavailable();
    }
    const b = out.body;
    if (out.status === 200) return { promotedUntil: b.promotedUntil, balance: await pointsBalance(user), free: true };
    // Lost the race to another request of the same account, or the video changed meanwhile.
    if (b.code === 'free_used') throw new PromoteError(409, 'free_used', 'You used your free promotion already.', { nextAt: b.nextAt });
    if (b.code === 'too_long') throw new PromoteError(400, 'too_long', 'This video is already promoted for as long as it can be.', { maxDays: b.maxDays });
    if (b.code === 'not_found') throw new PromoteError(409, 'ineligible', 'This video cannot be promoted.', { reason: 'not_found' });
    throw new PromoteError(409, 'ineligible', 'This video cannot be promoted.', { reason: b.reason || 'unavailable' });
}

// A confirmed promote burn: book it under the spend id. A throw (turned down, or
// failing after the retries) refunds the points.
registerSpendCompleter('promote', async (spend) => {
    const p = spend.purpose;
    if (p.type !== 'promote') throw new Error('Not a promotion.');
    return creditPromotion({ spendId: spend.id, user: spend.user, author: p.author, permlink: p.permlink, days: p.days, points: spend.amount });
});

// A fast promotion whose burn failed on chain: the days it added go again.
registerSpendUndo('promote', async (spend) => {
    const db = dbModule.getDb();
    if (!db) throw new Error('no database');
    await promoteCredit.unbookPointsPromotion(db, { spendId: spend.id });
});

module.exports = {
    PROMOTE_MAX_DAYS, FREE_PROMOTE_DAYS, PromoteError, PromoteCreditError, promoteEnabled, promoteQuote, promoteRef,
    promoteEligibility, creditPromotion, promoteWithPoints, setPromoteRetryDelays, freePromoteState, promoteFree,
};
