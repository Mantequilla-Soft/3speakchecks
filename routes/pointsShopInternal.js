/**
 * The points shop for the hangouts server's room routes (they stay there: they
 * need the room's metadata, its host and mods, and its polls). Hangouts only, with
 * `x-points-internal: <POINTS_INTERNAL_SECRET>` (utils/pointsAuth.js
 * requirePointsInternal); 404 while POINTS_ENABLED is off or the secret is unset.
 *
 *   GET  /points/internal/shop/poll-suggestions?room=   { suggestions }, held suggestpoll orders
 *   GET  /points/internal/shop/rewards-queue?host=      { queue }, held reward redemptions
 *   GET  /points/internal/shop/bounties?room=           { bounties }, open ones
 *   GET  /points/internal/shop/orders/:id               { order } (any user's)
 *   POST /points/internal/shop/resolve                  { id, item?, room?, host?, done?: true, payTo?, result?, refund?: true, reason? }
 *        -> { order }; 404 { code: 'not_found' } unless it is a held order matching item/room/host
 *   POST /points/internal/shop/bounties/:id/close       { room, host, done } -> { bounty }
 *   POST /points/internal/shop/rooms-ended              { activeRooms: [names] } -> { refunded }
 *   GET  /points/internal/stream-extra?user=            { user, extraMs }
 *   POST /points/internal/support                       { user, channel, points } -> { ok }: points spent on a
 *        channel outside the shop (a points boost) count toward its supporters
 */
const express = require('express');
const { pointsGate, requirePointsInternal } = require('../utils/pointsAuth');
const { resolveOrder, shopStores, recordSupport, ShopError } = require('../services/points/shopItems');
const { closeBounty, pollSuggestions, rewardQueue, roomBounties, streamExtraMs, sweepShopRooms } = require('../services/points/shopLive');

const router = express.Router();
const internal = [pointsGate, requirePointsInternal];

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const ROOM_RE = /^[a-z0-9._-]{1,128}$/i;
const acct = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : '');
const bad = (res, message) => res.status(400).json({ message });
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const notFound = (res, message = 'That order is handled already.') => res.status(404).json({ message, code: 'not_found' });

router.get('/points/internal/shop/poll-suggestions', internal, async (req, res) => {
    const room = String(req.query.room || '');
    if (!ROOM_RE.test(room)) return bad(res, 'room is required');
    res.set('Cache-Control', 'no-store');
    return res.json({ suggestions: await pollSuggestions(room) });
});

router.get('/points/internal/shop/rewards-queue', internal, async (req, res) => {
    const host = acct(req.query.host);
    if (!ACCOUNT_RE.test(host)) return bad(res, 'host is required');
    res.set('Cache-Control', 'no-store');
    return res.json({ queue: await rewardQueue(host) });
});

router.get('/points/internal/shop/bounties', internal, async (req, res) => {
    const room = String(req.query.room || '');
    if (!ROOM_RE.test(room)) return bad(res, 'room is required');
    res.set('Cache-Control', 'no-store');
    return res.json({ bounties: await roomBounties(room) });
});

router.get('/points/internal/shop/orders/:id', internal, async (req, res) => {
    const o = await shopStores().orders.findOne({ id: String(req.params.id) });
    if (!o) return notFound(res, 'No such order');
    res.set('Cache-Control', 'no-store');
    return res.json({ order: o });
});

router.post('/points/internal/shop/resolve', internal, async (req, res) => {
    const b = body(req);
    const id = typeof b.id === 'string' ? b.id : '';
    if (!id || id.length > 128) return bad(res, 'id is required');
    if (b.done !== true && b.refund !== true) return bad(res, 'done or refund is required');
    const filter = { id, status: 'held' };
    if (typeof b.item === 'string') filter.item = b.item;
    if (typeof b.room === 'string') filter['data.room'] = b.room;
    if (typeof b.host === 'string') filter['data.host'] = acct(b.host);
    if (!(await shopStores().orders.findOne(filter))) return notFound(res);
    const payTo = acct(b.payTo);
    if (b.payTo !== undefined && !ACCOUNT_RE.test(payTo)) return bad(res, 'payTo must be a Hive account');
    const how = b.refund === true
        ? { refund: true, reason: typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 200) : 'Refunded.' }
        : { done: true, ...(payTo ? { payTo } : {}), ...(b.result !== undefined ? { result: b.result } : {}) };
    const order = await resolveOrder(id, how);
    if (!order) return notFound(res);
    return res.json({ order });
});

router.post('/points/internal/shop/bounties/:id/close', internal, async (req, res) => {
    const b = body(req);
    const room = typeof b.room === 'string' ? b.room : '';
    const host = acct(b.host);
    if (!ROOM_RE.test(room) || !ACCOUNT_RE.test(host) || typeof b.done !== 'boolean') return bad(res, 'room, host and done are required');
    try {
        return res.json({ bounty: await closeBounty(room, host, String(req.params.id), b.done) });
    } catch (err) {
        if (err instanceof ShopError) return res.status(err.status).json({ message: err.message, code: err.code });
        throw err;
    }
});

router.post('/points/internal/shop/rooms-ended', internal, async (req, res) => {
    const { activeRooms } = body(req);
    if (!Array.isArray(activeRooms) || activeRooms.length > 10000) return bad(res, 'activeRooms must be a list');
    return res.json({ refunded: await sweepShopRooms(new Set(activeRooms.map(String))) });
});

router.get('/points/internal/stream-extra', internal, async (req, res) => {
    const user = acct(req.query.user);
    if (!ACCOUNT_RE.test(user)) return bad(res, 'user is required');
    res.set('Cache-Control', 'no-store');
    return res.json({ user, extraMs: await streamExtraMs(user) });
});

router.post('/points/internal/support', internal, async (req, res) => {
    const b = body(req);
    const user = acct(b.user);
    const channel = acct(b.channel);
    const points = Math.floor(Number(b.points));
    if (!ACCOUNT_RE.test(user) || !ACCOUNT_RE.test(channel) || !(points > 0)) return bad(res, 'user, channel and points are required');
    await recordSupport(user, channel, points);
    return res.json({ ok: true });
});

module.exports = router;
