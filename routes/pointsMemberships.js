/**
 * Paying channel memberships with points (services/points/membershipPay.js), and
 * what a channel offers (services/points/memberships.js). Ported from the hangouts
 * server's routes/memberships.ts: same paths, bodies and answers. (PUT
 * /rooms/:name/members-only stays on hangouts: it changes the live room.)
 *
 *   GET  /channels/:owner/membership   what the channel offers and, signed in, whether
 *                                      you are a member (your look, your shop discount)
 *   POST /points/memberships/join      { channel, offerId, interval, approveTx?, payTx? }
 *   POST /points/playlists/buy         { channel, playlistId, approveTx?, payTx? } (members only)
 *   POST /points/posts/buy             { author, permlink, approveTx?, payTx? }
 * The three POSTs: user + ban, 10/min; 201 { payment, balance, message }, 202 { pending,
 * spendId, message } (poll GET /points/spends/:id), 428 { code: 'sign', op, txField, step }.
 * Paying needs the 3SP token live (409 token_required) and memberships on (404 off).
 */
const express = require('express');
const { pointsGate, requirePointsSpender, optionalPointsUser, checkPointsBan, pointsLimiter } = require('../utils/pointsAuth');
const { sendSpendError } = require('../services/points/http');
const { PointsSpendError, tokenLive } = require('../services/points/token');
const { activeSettings, memberDiscountPct, memberLook, membershipsEnabled } = require('../services/points/memberships');
const { MemberPayError, payView, payWithPoints, planJoin, planPlaylist, planPost, pointsAsset } = require('../services/points/membershipPay');

const router = express.Router();

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const AT_ACCOUNT_RE = /^@?[a-z][a-z0-9.-]{2,15}$/;
const TX_RE = /^[0-9a-fA-F]{40}$/;

const bad = (res, message) => res.status(400).json({ message, code: 'invalid' });
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

function fail(res, err) {
    if (err instanceof MemberPayError) return res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
    if (err instanceof PointsSpendError) return sendSpendError(res, err);
    throw err;
}

/** The token must be live: memberships with points are paid on Magi only. */
async function payGate(res) {
    if (!membershipsEnabled()) return res.status(404).json({ message: 'Memberships are not available here.', code: 'off' });
    if (!(await tokenLive())) {
        return res.status(409).json({ message: 'Paying a membership with points needs the 3SP token, which is not live yet.', code: 'token_required' });
    }
    return null;
}

/** The wallet's signatures after a 428 (`txField` names which one comes next). */
const txOk = (b) => [b.approveTx, b.payTx].every((t) => t === undefined || (typeof t === 'string' && TX_RE.test(t)));

router.get('/channels/:owner/membership', pointsGate, pointsLimiter(60), optionalPointsUser, async (req, res) => {
    const owner = String(req.params.owner || '');
    if (!ACCOUNT_RE.test(owner)) return bad(res, 'owner must be a Hive account');
    const user = req.pointsUser;
    res.set('Cache-Control', user ? 'no-store' : 'public, max-age=60');
    const s = await activeSettings(owner).catch(() => null);
    if (!s) return res.json({ enabled: false, channel: owner });
    const asset = pointsAsset();
    let you = null;
    if (user && user !== owner) {
        const look = await memberLook(owner, user).catch(() => null);
        you = { member: !!look, look, discountPct: await memberDiscountPct(owner, user).catch(() => 0) };
    } else if (user) {
        you = { member: false, look: null, discountPct: 0, owner: true };
    }
    return res.json({
        enabled: true,
        channel: owner,
        color: s.color,
        badgeName: s.badgeName,
        perks: s.perks,
        shopDiscountPct: s.shopDiscountPct,
        // The offers, and which of them points pay (asset `token:<3SP contract>`).
        offers: s.offers.map((o) => ({ ...o, points: o.asset === asset })),
        you,
    });
});

/** One of the three payments: check the body, plan it, pay it, answer. */
const payRoute = (check, plan, messages) => [pointsGate, pointsLimiter(10), requirePointsSpender, checkPointsBan, async (req, res) => {
    const b = body(req);
    const why = check(b);
    if (why) return bad(res, why);
    if (!txOk(b)) return bad(res, 'approveTx and payTx must be transaction ids');
    const gated = await payGate(res);
    if (gated) return gated;
    try {
        const p = await plan(req.pointsUser, b);
        const out = await payWithPoints(req.pointsUser, p, { approveTx: b.approveTx, payTx: b.payTx });
        if (out.state === 'pending') return res.status(202).json({ pending: true, spendId: out.payment.id, message: messages.pending });
        return res.status(201).json({ payment: payView(out.payment), balance: out.balance, message: messages.done(p) });
    } catch (err) { return fail(res, err); }
}];

router.post('/points/memberships/join', ...payRoute(
    (b) => {
        if (typeof b.channel !== 'string' || !AT_ACCOUNT_RE.test(b.channel)) return 'channel must be a Hive account';
        if (!Number.isInteger(b.offerId) || b.offerId < 0) return 'offerId must be a whole number';
        if (typeof b.interval !== 'string' || !b.interval || b.interval.length > 32) return 'interval is required';
        return null;
    },
    planJoin,
    {
        pending: 'Your membership is being paid. It goes through as soon as that is confirmed.',
        done: (p) => `You are a member of @${p.channel}. Your perks start within a few minutes.`,
    },
));

router.post('/points/playlists/buy', ...payRoute(
    (b) => {
        // The playlist's channel: paid playlists are listed per channel.
        if (typeof b.channel !== 'string' || !AT_ACCOUNT_RE.test(b.channel)) return 'channel must be a Hive account';
        if (typeof b.playlistId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(b.playlistId)) return 'playlistId is required';
        return null;
    },
    planPlaylist,
    {
        pending: 'Your playlist is being paid. It goes through as soon as that is confirmed.',
        done: () => 'The playlist is yours. It unlocks within a few minutes.',
    },
));

// One members-only post its author sells once (anyone but the author).
router.post('/points/posts/buy', ...payRoute(
    (b) => {
        if (typeof b.author !== 'string' || !AT_ACCOUNT_RE.test(b.author)) return 'author must be a Hive account';
        if (typeof b.permlink !== 'string' || !/^[a-z0-9-]{1,255}$/.test(b.permlink)) return 'permlink is not a permlink';
        return null;
    },
    planPost,
    {
        pending: 'Your video is being paid. It goes through as soon as that is confirmed.',
        done: () => 'The video is yours. It unlocks within a few minutes.',
    },
));

module.exports = router;
