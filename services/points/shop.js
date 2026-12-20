/**
 * The points shop (ported from hangouts lib/pointsShop.ts): every way to spend
 * 3Speak Points that is not a boost, a prediction stake, a promotion or a
 * transfer (those keep their own routes).
 *
 * One buy path for all of them (POST /points/shop/buy):
 *   1. the item checks the request and names its price (`prepare`)
 *   2. the points are paid: the Mongo balance, or a Magi burn once the token is
 *      live (purpose 'shop', finished by the completer below)
 *   3. the item happens (`fulfil`). A throw gives the points back.
 *
 * Some items are held instead of done: the points are paid but wait for someone
 * to decide (a host accepts a suggested poll, a creator delivers a requested
 * video, a spotlight auction closes). `resolveOrder` finishes them: done (the
 * points stay spent, or go to `payTo`), or refunded.
 *
 * Every order paid for something on a channel counts toward that channel's
 * supporters (`points-support`, per month), with points boosts and tips.
 *
 * Pro members pay less for what an item's `prepare` marks `proDiscount: true`
 * (badges and frames): POINTS_PRO_SHOP_DISCOUNT_PCT (20) off, decided here at
 * buy time from the buyer's own Pro, whatever the client shows. The order keeps
 * `fullPrice` and `proDiscountPct`, and its `price` is what was charged.
 *
 * An item is { id, quote(), prepare(user, input), fulfil(order), onResolved?(order),
 * onExpired?(order), memberDiscount? } (registerShopItem). The items live in
 * shopLive.js (live rooms), shopAccount.js and shopChecker.js; requiring
 * services/points/shopItems.js registers them all.
 */
const crypto = require('crypto');
const { mongoCol, memoryCol } = require('./shopDb');
const { discounted, memberDiscountPct } = require('./memberships');
const { applyPointsNow, spendPoints } = require('./points');
const { PointsSpendError, registerSpendCompleter, registerSpendUndo, spendOnChain, tokenLive } = require('./token');
const { proPrice, proShopDiscountPct } = require('./pro');
const users = require('./users');

class ShopError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

const items = new Map();
function registerShopItem(item) { items.set(item.id, item); }
function shopItem(id) { return items.get(id); }

/** Prices and limits: the env can change each (SHOP_<NAME>), never below 1. */
function shopNumber(name, fallback) {
    const raw = process.env[`SHOP_${name}`];
    const n = Math.floor(Number(raw === undefined ? fallback : raw));
    return Number.isFinite(n) && n >= 1 ? n : fallback;
}

// ── stores ────────────────────────────────────────────────────────────────

const mongoStores = () => ({
    orders: mongoCol('points-shop-orders', [
        { keys: { id: 1 }, unique: true },
        { keys: { user: 1, createdAt: -1 } },
        { keys: { item: 1, status: 1 } },
        { keys: { status: 1, expiresAt: 1 } },
    ]),
    support: mongoCol('points-support', [
        { keys: { channel: 1, user: 1, month: 1 }, unique: true },
        { keys: { month: 1, points: -1 } },
        { keys: { channel: 1, month: 1, points: -1 } },
    ]),
});

function memoryShopStores() {
    return { orders: memoryCol([['id']]), support: memoryCol([['channel', 'user', 'month']]) };
}

let stores = null;
function shopStores() { return (stores = stores || mongoStores()); }
/** Tests: memory stores (null: Mongo again). */
function setShopStores(next) { stores = next; }

// ── supporters ────────────────────────────────────────────────────────────

const monthOf = (at = Date.now()) => new Date(at).toISOString().slice(0, 7);

/** `user` spent `points` on `channel` (not their own): one more for its supporters. */
async function recordSupport(user, channel, points, at = Date.now()) {
    const u = String(user || '').toLowerCase();
    const c = channel ? String(channel).toLowerCase() : '';
    if (!c || c === u || !(points > 0)) return;
    await shopStores().support.update(
        { channel: c, user: u, month: monthOf(at) },
        { $inc: { points: Math.floor(points) } },
        { upsert: true },
    ).catch(() => undefined);
}

/** A support record taken back (a fast spend that failed on chain), in the month it was counted. */
async function takeBackSupport(user, channel, points, at = Date.now()) {
    const u = String(user || '').toLowerCase();
    const c = channel ? String(channel).toLowerCase() : '';
    if (!c || c === u || !(points > 0)) return;
    await shopStores().support.update(
        { channel: c, user: u, month: monthOf(at) },
        { $inc: { points: -Math.floor(points) } },
    ).catch(() => undefined);
}

// ── buying ────────────────────────────────────────────────────────────────

const shopRef = (item, what) => `shop:${item}:${what}`;
const newOrderId = () => `so-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;

/** Is the buyer Pro right now? A fresh read; one that fails is "no" (the full price). */
async function buyerIsPro(user) {
    try {
        return users.isProNow(await users.getPremiumStatus(user));
    } catch (_) {
        return false;
    }
}

/**
 * Turn the request into a paid, fulfilled (or held) order:
 * { order, balance }, or { pending: true, spendId, orderId, price } while a burn waits.
 */
async function buy(user, itemId, input = {}) {
    const item = items.get(itemId);
    if (!item) throw new ShopError(404, 'not_found', 'There is no such thing to buy.');
    if (!item.quote().enabled) throw new ShopError(404, 'not_found', 'This cannot be bought right now.');
    const u = String(user).toLowerCase();
    const p = await item.prepare(u, input);
    const fullPrice = Math.floor(p.price);
    if (!(fullPrice >= 1)) throw new ShopError(400, 'invalid', 'That costs nothing.');
    // Members of the channel the item is for pay less. The server's price,
    // whatever the client shows.
    const discountPct = item.memberDiscount !== false && p.channel
        ? await memberDiscountPct(p.channel, u).catch(() => 0) : 0;
    const memberPrice = discounted(fullPrice, discountPct);
    // A Pro buyer pays less for a badge or a frame; of two discounts the bigger one counts.
    const proPct = p.proDiscount === true ? proShopDiscountPct() : 0;
    const proOff = proPct > 0 && proPrice(fullPrice, proPct) < memberPrice && await buyerIsPro(u);
    const price = proOff ? proPrice(fullPrice, proPct) : memberPrice;
    const order = {
        id: newOrderId(), user: u, item: item.id, price, ref: p.ref,
        ...(proOff ? { fullPrice, proDiscountPct: proPct } : discountPct > 0 ? { fullPrice, discountPct } : {}),
        ...(p.target ? { target: p.target } : {}),
        ...(p.channel ? { channel: p.channel.toLowerCase() } : {}),
        data: p.data || {}, status: 'paying', createdAt: Date.now(),
        ...(p.hold && p.expiresAt ? { expiresAt: p.expiresAt } : {}),
    };

    if (await tokenLive()) {
        await shopStores().orders.insertOne(order);
        const purpose = { type: 'shop', room: p.ref, item: item.id, order: order.id };
        let res;
        try {
            // Granted as soon as the burn is out (fast); a held order (a request,
            // a reward...) still waits for Magi, as it can be refunded later.
            res = await spendOnChain(u, price, purpose, { burnTx: input.burnTx, fast: !p.hold });
        } catch (err) {
            // Not paid (or paid and refunded by the completer): no order stays open.
            await shopStores().orders.update({ id: order.id, status: 'paying' }, { $set: { status: 'refunded', reason: 'not paid', doneAt: Date.now() } });
            throw err;
        }
        if (res.state === 'pending') {
            await shopStores().orders.update({ id: order.id }, { $set: { spendId: res.spend.id } });
            return { pending: true, spendId: res.spend.id, orderId: order.id, price };
        }
        const done = await shopStores().orders.findOne({ id: order.id });
        return { order: done || order, balance: res.balance };
    }

    const balance = await spendPoints(u, price, p.ref);
    if (balance === null) throw new PointsSpendError(400, 'insufficient', 'You do not have that many points.');
    await shopStores().orders.insertOne(order);
    try {
        return { order: await fulfilOrder(order), balance };
    } catch (err) {
        await applyPointsNow(new Map([[u, price]]), 'refund', p.ref).catch(() => undefined);
        const why = err instanceof Error ? err.message : 'It could not happen.';
        if (err instanceof ShopError) throw new ShopError(err.status, err.code, `${why} Your points are back.`, err.extra);
        throw new ShopError(503, 'unavailable', `${why} Your points are back.`);
    }
}

/** Paid: run the item. Held items wait; the rest are done. Throws when it cannot happen (the caller refunds). */
async function fulfilOrder(order) {
    const item = items.get(order.item);
    if (!item) throw new ShopError(409, 'gone', 'This cannot be bought any more.');
    let result;
    try {
        result = await item.fulfil(order);
    } catch (err) {
        await shopStores().orders.update({ id: order.id }, {
            $set: { status: 'refunded', reason: err instanceof Error ? err.message : 'failed', doneAt: Date.now() },
        });
        throw err;
    }
    const held = !!order.expiresAt;
    const patch = {
        status: held ? 'held' : 'done', ...(result !== undefined ? { result } : {}), ...(held ? {} : { doneAt: Date.now() }),
        ...(order.spendId ? { spendId: order.spendId } : {}),
    };
    const next = (await shopStores().orders.update({ id: order.id }, { $set: patch })) || { ...order, ...patch };
    if (!held) await recordSupport(order.user, order.channel, order.price);
    return next;
}

// A confirmed shop burn: run the item. A throw refunds the points (services/points/token.js).
registerSpendCompleter('shop', async (spend) => {
    const p = spend.purpose;
    if (p.type !== 'shop') throw new Error('Not a shop order.');
    const order = await shopStores().orders.findOne({ id: p.order });
    if (!order) throw new Error('That order is gone.');
    const done = await fulfilOrder({ ...order, spendId: spend.id });
    return { order: done };
});

// A fast order whose burn failed on chain (token.js reverseFast): the order is
// 'reversed' (cosmetics and stickers, read from done orders, go with it), the
// item's own undo takes back the rest, and the support it counted goes.
registerSpendUndo('shop', async (spend, why) => {
    const p = spend.purpose;
    const order = await shopStores().orders.update({ id: p.order, status: 'done' }, { $set: { status: 'reversed', reason: why, doneAt: Date.now() } });
    if (!order) return;
    const item = items.get(order.item);
    if (item && typeof item.undo === 'function') await item.undo(order);
    await takeBackSupport(order.user, order.channel, order.price, order.createdAt);
});

/**
 * Finish a held order: { done: true, payTo?, result? } keeps the points spent
 * (or pays them to `payTo`), { refund: true, reason } gives them back. Once
 * only: null when it was already finished (by the other side, or the sweep).
 */
async function resolveOrder(id, how) {
    const now = Date.now();
    const refund = !!how.refund;
    const patch = refund
        ? { status: 'refunded', reason: how.reason, doneAt: now }
        : { status: 'done', doneAt: now, ...(how.payTo ? { paidTo: how.payTo.toLowerCase() } : {}), ...(how.result !== undefined ? { result: how.result } : {}) };
    const order = await shopStores().orders.update({ id, status: 'held' }, { $set: patch });
    if (!order) return null;
    if (refund) {
        await applyPointsNow(new Map([[order.user, order.price]]), 'refund', order.ref);
    } else {
        if (how.payTo) await applyPointsNow(new Map([[how.payTo.toLowerCase(), order.price]]), 'payout', order.ref);
        await recordSupport(order.user, order.channel, order.price);
    }
    const item = items.get(order.item);
    if (item && item.onResolved) await Promise.resolve().then(() => item.onResolved(order)).catch(() => undefined);
    return order;
}

/** Held orders nobody decided on in time come back (every minute, on the writer). */
async function sweepShop(now = Date.now()) {
    let n = 0;
    for (const o of await shopStores().orders.find({ status: 'held', expiresAt: { $lte: now } }, { limit: 200 })) {
        const item = items.get(o.item);
        // An item may settle on its own when time runs out (an auction closing).
        if (item && item.onExpired && await item.onExpired(o).catch(() => false)) { n += 1; continue; }
        if (await resolveOrder(o.id, { refund: true, reason: 'Nobody answered in time.' })) n += 1;
    }
    return n;
}

/** The catalog for clients (GET /points/shop). */
function shopCatalog() {
    const out = {};
    for (const [id, item] of items) out[id] = item.quote();
    return out;
}

/** One of the user's orders (the client follows a pending one). */
async function orderFor(user, id) {
    const o = await shopStores().orders.findOne({ id });
    return o && o.user === String(user).toLowerCase() ? o : null;
}

/**
 * True when the shop can fulfil the items the checker grants. In hangouts this
 * was "POINTS_AWARD_SECRET is set" (the HTTP call to the checker needed it); here
 * those grants are in process, so always.
 */
function checkerShopEnabled() { return true; }

module.exports = {
    ShopError, registerShopItem, shopItem, shopNumber,
    memoryShopStores, shopStores, setShopStores,
    monthOf, recordSupport, takeBackSupport, shopRef, buy, resolveOrder, sweepShop, shopCatalog, orderFor, checkerShopEnabled,
};
