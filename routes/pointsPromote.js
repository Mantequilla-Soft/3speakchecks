/**
 * Promote a 3Speak video with points (services/points/promote.js). Ported from the
 * hangouts server's routes/promotePoints.ts: same paths, bodies and answers.
 *
 *   GET  /points/promote/quote   { per24h, maxDays, enabled } (public, cached 300 s)
 *   GET  /points/promote/free    { pro, available, nextAt, days: 1 } (user, 30/min): the free
 *                                24 h promotion of a Pro member, one per POINTS_PRO_FREE_PROMOTE_DAYS
 *                                (7) rolling; nextAt (ms) when the next one is allowed, null when
 *                                it is available or the account is not Pro. Perk off (0): never
 *                                available, nextAt null.
 *   POST /points/promote         { author, permlink, days: 1..7, burnTx?, free? } (user + ban, 10/min)
 *        201 { promotedUntil, balance }; 202 { pending, spendId } (poll GET /points/spends/:id)
 *        free: true  days must be 1 (else 400 free_days); no points spent:
 *                    201 { promotedUntil, balance, free: true }; 403 pro_required (not Pro);
 *                    409 free_used (+ nextAt); 403 free_off (the perk is off). Every
 *                    error of a paid promotion still applies.
 */
const express = require('express');
const {
    pointsGate, requirePointsUser, requirePointsSpender, checkPointsBan, pointsLimiter,
} = require('../utils/pointsAuth');
const { sendSpendError, sendSpendPending } = require('../services/points/http');
const { PointsSpendError } = require('../services/points/token');
const {
    PROMOTE_MAX_DAYS, PromoteError, freePromoteState, promoteFree, promoteQuote, promoteWithPoints,
} = require('../services/points/promote');

const router = express.Router();

// What a day costs, for the 3Speak promote dialog.
router.get('/points/promote/quote', pointsGate, (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(promoteQuote());
});

const promoteFailed = (res, err) => {
    if (err instanceof PromoteError) return res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
    if (err instanceof PointsSpendError) return sendSpendError(res, err);
    throw err;
};

// The free promotion of a Pro member: may they have one now, and if not, when.
router.get('/points/promote/free', pointsGate, pointsLimiter(30), requirePointsUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        return res.json(await freePromoteState(req.pointsUser));
    } catch (err) { return promoteFailed(res, err); }
});

router.post('/points/promote', pointsGate, pointsLimiter(10), requirePointsSpender, checkPointsBan, async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof b.author !== 'string' || !/^[a-z][a-z0-9.-]{2,15}$/.test(b.author)) return res.status(400).json({ message: 'author must be a Hive account' });
    if (typeof b.permlink !== 'string' || !/^[a-z0-9-]{1,255}$/.test(b.permlink)) return res.status(400).json({ message: 'permlink is not a permlink' });
    if (b.free !== undefined && typeof b.free !== 'boolean') return res.status(400).json({ message: 'free must be true or false' });
    if (b.free === true) {
        if (b.days !== 1) return res.status(400).json({ message: 'A free promotion runs 1 day.', code: 'free_days' });
        try {
            return res.status(201).json(await promoteFree({ user: req.pointsUser, author: b.author, permlink: b.permlink, days: b.days }));
        } catch (err) { return promoteFailed(res, err); }
    }
    if (!Number.isInteger(b.days) || b.days < 1 || b.days > PROMOTE_MAX_DAYS) return res.status(400).json({ message: `days must be 1 to ${PROMOTE_MAX_DAYS}` });
    if (b.burnTx !== undefined && (typeof b.burnTx !== 'string' || !/^[0-9a-fA-F]{40}$/.test(b.burnTx))) return res.status(400).json({ message: 'burnTx must be a transaction id' });
    try {
        const out = await promoteWithPoints({ user: req.pointsUser, author: b.author, permlink: b.permlink, days: b.days, burnTx: b.burnTx });
        if (out.pending) return sendSpendPending(res, out.spendId);
        return res.status(201).json({ promotedUntil: out.promotedUntil, balance: out.balance });
    } catch (err) { return promoteFailed(res, err); }
});

module.exports = router;
