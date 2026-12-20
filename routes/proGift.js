/**
 * Gift a 3Speak Pro day pass (services/proGift.js): a paying Pro member gives
 * one 24 h pass a UTC month to an account that is not Pro.
 *
 *   GET  /points/pro/gift   user, 30/min
 *        200 { canGift, reason: null|'not_pro'|'not_subscriber'|'used', nextAt, last: { to, at }|null }
 *            nextAt (ms): with 'used', the first moment of the next UTC month; else null
 *   POST /points/pro/gift   { to } user + ban, 10/min
 *        201 { to, expiresAt (ms) }
 *        errors { message, code }: 400 invalid, 400 self, 403 not_pro, 403 not_subscriber,
 *        409 used (+ nextAt), 404 no_account, 409 already_pro, 403 banned, 503 unavailable
 *
 * The receiver finds it in the bell (POST /notify/feed): { id, type: 'pro_gift', actor: <giver>,
 * title, url: '/wallet', thumbnail: null, at, expiresAt }, 14 days long.
 *
 * Both are 404 while POINTS_ENABLED is off (mounted with the points routers),
 * and 404 { code: 'off' } while PRO_GIFTS_PER_MONTH is 0. Mounted at '/' before
 * the streamStats gate and before GET /points/:channel (server.js).
 */
const express = require('express');
const { pointsGate, requirePointsUser, requirePointsSpender, checkPointsBan, pointsLimiter } = require('../utils/pointsAuth');
const { GiftError, giftSource, giftsPerMonth, giftState, giveProDay } = require('../services/proGift');

const router = express.Router();

/** PRO_GIFTS_PER_MONTH=0: the feature is not there. */
function giftsOn(_req, res, next) {
    if (giftsPerMonth() === 0) return res.status(404).json({ message: 'Not found', code: 'off' });
    return next();
}

const failed = (res, err) => {
    if (err instanceof GiftError) return res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
    throw err;
};

router.get('/points/pro/gift', pointsGate, giftsOn, pointsLimiter(30), requirePointsUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        return res.json(await giftState(req.pointsUser));
    } catch (err) { return failed(res, err); }
});

// Giving changes another account's Pro: the short spend vouch, like a points spend.
router.post('/points/pro/gift', pointsGate, giftsOn, pointsLimiter(10), requirePointsSpender, checkPointsBan, async (req, res) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
        return res.status(201).json(await giveProDay(req.pointsUser, b.to));
    } catch (err) { return failed(res, err); }
});

// The receiver's bell: "@giver gave you a 3Speak Pro day" (type 'pro_gift').
require('./notify').addSource(giftSource);

module.exports = router;
