/**
 * GET /points/:channel: older clients ask per channel; points are global now,
 * the channel is ignored ({ channel, balance }). Its own router because the
 * parameter would shadow every other GET /points/<word> route (events, shop,
 * quests, ...): server.js mounts it AFTER every other points router.
 */
const express = require('express');
const { pointsGate, pointsLimiter, requirePointsUser } = require('../utils/pointsAuth');
const { pointsBalance } = require('../services/points/points');

const router = express.Router();

router.get('/points/:channel', pointsGate, pointsLimiter(30), requirePointsUser, async (req, res) => {
    const { channel } = req.params;
    if (channel.length > 32) return res.status(400).json({ message: 'channel is too long' });
    res.set('Cache-Control', 'no-store');
    return res.json({ channel, balance: await pointsBalance(req.pointsUser) });
});

module.exports = router;
