/**
 * The points shop (services/points/shop.js and its items in shopLive, shopAccount
 * and shopChecker): the catalog, buying, and what creators and buyers do with
 * what was bought. Ported from the hangouts server's routes/pointsShop.ts: same
 * paths, bodies and answers. The room routes (poll suggestions, the reward queue,
 * bounties) stay on hangouts and use routes/pointsShopInternal.js.
 *
 * Auth: utils/pointsAuth.js (the site's session vouch, or hangouts with the
 * internal secret and the user). Every route answers 404 while POINTS_ENABLED is
 * off. Mounted at '/' before the streamStats gate (server.js).
 *
 *   GET  /points/shop                       the catalog (public, cached 300 s): { items, stickers,
 *                                           cosmetics, supporterMin, proDiscountPct }; a badge or
 *                                           frame carries `proPrice` while the Pro discount is on
 *   POST /points/shop/buy                   { item, burnTx?, ...the item's fields } (user + ban, 20/min)
 *                                           201 { order, balance, price }; 202 { pending, spendId,
 *                                           orderId, price, message }. `price`: what was charged
 *                                           (a Pro buyer's badge or frame: its proPrice)
 *   GET  /points/shop/orders[?item=]        your last 50 orders
 *   GET  /points/shop/orders/:id            one of yours
 *   GET  /channels/:owner/rewards           the channel's rewards (public, cached 30 s)
 *   PUT  /channels/rewards                  { rewards } your channel's, saved whole (user + ban, 20/min)
 *   GET  /points/stream-extra               { extraMs } bought for today's streams
 *   GET  /points/audio-grants               { grants } your longer audio uploads
 *   GET  /users/:account/cosmetics          { owned, equipped, stickers } (public, cached 60 s)
 *   GET  /points/cosmetics/worn             { worn: { <user>: { color?, badge?, frame? } } } (public, cached 60 s)
 *   PUT  /points/cosmetics                  { color?, badge?, frame? } (user + ban, 30/min)
 *   GET  /channels/:owner/supporters        ?month=YYYY-MM (public, cached 60 s)
 *   GET  /points/supporters                 ?month=YYYY-MM (public, cached 300 s)
 *   GET  /points/requests                   ?role=from|creator
 *   GET  /channels/:owner/requests          open and delivered ones (public, cached 60 s)
 *   POST /points/requests/:id/:action       deliver|decline|approve|cancel { permlink } (user + ban, 30/min)
 *   GET  /points/spotlight                  the auction (optional user)
 */
const express = require('express');
const {
    pointsGate, requirePointsUser, requirePointsSpender, optionalPointsUser, checkPointsBan, pointsLimiter,
} = require('../utils/pointsAuth');
const { sendSpendError } = require('../services/points/http');
const { PointsSpendError } = require('../services/points/token');
const { buy, monthOf, orderFor, shopCatalog, shopStores, ShopError } = require('../services/points/shopItems');
const { proShopDiscountPct } = require('../services/points/pro');
const { STICKERS, channelRewards, saveChannelRewards, streamExtraMs } = require('../services/points/shopLive');
const {
    actOnRequest, audioGrants, channelSupporters, cosmeticsCatalog, cosmeticsOf, equipCosmetics, wornRoster,
    listRequests, spotlightState, supporterBadges, topSupporters, SUPPORTER_MIN,
} = require('../services/points/shopAccount');
require('../services/points/commerce'); // the writer's timers

const router = express.Router();

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const ITEM_RE = /^[a-z0-9]{2,20}$/;
const TX_RE = /^[0-9a-fA-F]{40}$/;
const ID_MAX = 128;

const bad = (res, message) => res.status(400).json({ message });

function fail(res, err) {
    if (err instanceof ShopError) return res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
    if (err instanceof PointsSpendError) return sendSpendError(res, err);
    throw err;
}

const month = (q) => (q && typeof q.month === 'string' && MONTH_RE.test(q.month) ? q.month : monthOf());

/** An account path parameter, or a 400. */
const accountParam = (key) => (req, res, next) => (ACCOUNT_RE.test(String(req.params[key] || '')) ? next() : bad(res, `${key} must be a Hive account`));

const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

// ── the catalog and buying ──────────────────────────────────────────────────

router.get('/points/shop', pointsGate, (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    // The same for everyone (a public cache): what a Pro member pays is decided at the buy.
    return res.json({
        items: shopCatalog(), stickers: STICKERS, cosmetics: cosmeticsCatalog(), supporterMin: SUPPORTER_MIN(),
        proDiscountPct: proShopDiscountPct(),
    });
});

router.post('/points/shop/buy', pointsGate, pointsLimiter(20), requirePointsSpender, checkPointsBan, async (req, res) => {
    const b = body(req);
    if (typeof b.item !== 'string' || !ITEM_RE.test(b.item)) return bad(res, 'item is required');
    if (b.burnTx !== undefined && (typeof b.burnTx !== 'string' || !TX_RE.test(b.burnTx))) return bad(res, 'burnTx must be a transaction id');
    try {
        const out = await buy(req.pointsUser, b.item, b);
        if (out.pending) {
            return res.status(202).json({
                pending: true, spendId: out.spendId, orderId: out.orderId, price: out.price,
                message: 'Your points are being spent. It goes through as soon as that is confirmed.',
            });
        }
        return res.status(201).json({ order: out.order, balance: out.balance, price: out.order.price });
    } catch (err) { return fail(res, err); }
});

// One of your orders (a pending one is followed here, or at /points/spends/:id).
router.get('/points/shop/orders/:id', pointsGate, requirePointsUser, async (req, res) => {
    const id = String(req.params.id || '');
    if (id.length > ID_MAX) return bad(res, 'id is too long');
    const o = await orderFor(req.pointsUser, id);
    if (!o) return res.status(404).json({ message: 'No such order' });
    res.set('Cache-Control', 'no-store');
    return res.json({ order: o });
});

router.get('/points/shop/orders', pointsGate, requirePointsUser, async (req, res) => {
    const filter = { user: req.pointsUser };
    const item = req.query && req.query.item;
    if (typeof item === 'string' && ITEM_RE.test(item)) filter.item = item;
    res.set('Cache-Control', 'no-store');
    return res.json({ orders: await shopStores().orders.find(filter, { sort: { createdAt: -1 }, limit: 50 }) });
});

// ── channel rewards ─────────────────────────────────────────────────────────

router.get('/channels/:owner/rewards', pointsGate, accountParam('owner'), async (req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    return res.json({ rewards: await channelRewards(req.params.owner) });
});

router.put('/channels/rewards', pointsGate, pointsLimiter(20), requirePointsUser, checkPointsBan, async (req, res) => {
    const { rewards } = body(req);
    if (!Array.isArray(rewards) || rewards.length > 50) return bad(res, 'rewards must be a list');
    try {
        return res.json({ rewards: await saveChannelRewards(req.pointsUser, rewards) });
    } catch (err) { return fail(res, err); }
});

// ── stream time, longer audio ───────────────────────────────────────────────

// The OBS dock reads it too (through hangouts).
router.get('/points/stream-extra', pointsGate, requirePointsUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json({ extraMs: await streamExtraMs(req.pointsUser) });
});

router.get('/points/audio-grants', pointsGate, requirePointsUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const grants = await audioGrants(req.pointsUser);
    return res.json({ grants: grants.map((g) => ({ extraSeconds: g.extraSeconds, expiresAt: g.expiresAt })) });
});

// ── cosmetics ───────────────────────────────────────────────────────────────

router.get('/users/:account/cosmetics', pointsGate, accountParam('account'), async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    return res.json(await cosmeticsOf(req.params.account));
});

// Everyone who wears something, in one read: the site shows the badge on
// every avatar from it (like the Pro roster) instead of asking per account.
router.get('/points/cosmetics/worn', pointsGate, async (_req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=60');
        return res.json({ worn: await wornRoster() });
    } catch (err) { return fail(res, err); }
});

router.put('/points/cosmetics', pointsGate, pointsLimiter(30), requirePointsUser, checkPointsBan, async (req, res) => {
    try {
        return res.json(await equipCosmetics(req.pointsUser, body(req)));
    } catch (err) { return fail(res, err); }
});

// ── supporters ──────────────────────────────────────────────────────────────

router.get('/channels/:owner/supporters', pointsGate, accountParam('owner'), async (req, res) => {
    const m = month(req.query);
    const [top, badges] = await Promise.all([channelSupporters(req.params.owner, m), supporterBadges(req.params.owner)]);
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ month: m, top, badges, min: SUPPORTER_MIN() });
});

router.get('/points/supporters', pointsGate, async (req, res) => {
    const m = month(req.query);
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({ month: m, top: await topSupporters(m) });
});

// ── content requests ────────────────────────────────────────────────────────

router.get('/points/requests', pointsGate, requirePointsUser, async (req, res) => {
    const role = req.query && req.query.role === 'creator' ? 'creator' : 'from';
    res.set('Cache-Control', 'no-store');
    return res.json({ requests: await listRequests(req.pointsUser, role) });
});

// Public: what creators were asked for (open ones), for their channel page.
router.get('/channels/:owner/requests', pointsGate, accountParam('owner'), async (req, res) => {
    const open = (await listRequests(req.params.owner.toLowerCase(), 'creator')).filter((r) => r.state === 'open' || r.state === 'delivered');
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ requests: open });
});

const REQUEST_ACTIONS = ['deliver', 'decline', 'approve', 'cancel'];
router.post('/points/requests/:id/:action', pointsGate, pointsLimiter(30), requirePointsSpender, checkPointsBan, async (req, res) => {
    const { id, action } = req.params;
    if (String(id).length > ID_MAX || !REQUEST_ACTIONS.includes(action)) return res.status(404).json({ message: 'Not found' });
    const { permlink } = body(req);
    if (permlink !== undefined && (typeof permlink !== 'string' || !/^[a-z0-9-]{1,255}$/.test(permlink))) return bad(res, 'permlink is not a permlink');
    try {
        return res.json({ request: await actOnRequest(req.pointsUser, id, action, permlink) });
    } catch (err) { return fail(res, err); }
});

// ── home spotlight auction ──────────────────────────────────────────────────

router.get('/points/spotlight', pointsGate, optionalPointsUser, async (req, res) => {
    const s = await spotlightState();
    // Bidders see their own name; others only the video and the bid.
    const me = req.pointsUser;
    res.set('Cache-Control', 'no-store');
    return res.json({ ...s, top: s.top ? { ...s.top, mine: !!me && me === s.top.user } : null });
});

module.exports = router;
