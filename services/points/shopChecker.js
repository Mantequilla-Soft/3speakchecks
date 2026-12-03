/**
 * Points shop items the checker grants itself (ported from hangouts
 * lib/shopChecker.ts; services/points/shop.js buys them):
 *   publishslot    one more video or Short to publish within 24 hours
 *   story48        a Story kept 48 hours instead of 24
 *   storyfreeze    a missed Story day that keeps the Story streak
 *   premierefront  your name in a premiere's front row
 *   encode         your waiting video encodes first
 * (Ads are not paid with points: owner 2026-11-28.)
 *
 * In hangouts these were two HTTP calls to the checker (GET /points/grant/check,
 * then PUT /points/grant under the spend id). Here both are the items' own
 * functions in services/pointsShop/*.js, called in process:
 *   checkerCheck  before paying, so a refusal costs nothing (409 with its code)
 *   checkerGrant  once paid, booked under the spend id (an item grants a spend
 *                 id once); a refusal refunds. A thrown database error is tried
 *                 again after a short wait, then refunds (503).
 */
const dbModule = require('../../utils/db');
const { ENABLE_MONGO_WRITES } = require('../../utils/config');
const GRANT_ITEMS = require('../pointsShop');
const { checkerShopEnabled, registerShopItem, shopNumber, shopRef, ShopError } = require('./shop');

let retryDelays = [500, 2000];
/** Tests: no waiting. */
function setShopCheckerRetryDelays(ms) { retryDelays = ms; }

const unavailable = () => new ShopError(503, 'unavailable', 'This cannot be bought right now. Try again in a minute.');

/** The item's own fields out of `input`: ShopError 400 for what it cannot read. */
function grantFields(item, input, now) {
    const it = GRANT_ITEMS.get(item);
    if (!it) throw unavailable();
    try {
        return { it, fields: it.parse(input, now) };
    } catch (e) {
        if (e && e.badRequest) throw new ShopError(400, 'invalid', e.message);
        throw e;
    }
}

/** The checker's word before paying: throws 409 with its code when it would refuse. */
async function checkerCheck(item, user, fields) {
    const now = Date.now();
    const { it, fields: parsed } = grantFields(item, fields, now);
    let why;
    try {
        const db = dbModule.getDb();
        if (!db) throw new Error('no database');
        why = await it.check(db, user, parsed, now);
    } catch (_) {
        throw unavailable();
    }
    if (why) throw new ShopError(409, why.error || 'refused', why.message || 'This cannot be bought for that.');
}

/**
 * Book the grant under `body.spendId` ({ spendId, user, ...the item's fields }).
 * Returns { ok: true, ...the item's details } (also for a spend id granted
 * before); throws ShopError when it is not granted.
 */
async function checkerGrant(item, body) {
    if (!ENABLE_MONGO_WRITES) throw new ShopError(503, 'unavailable', 'It could not be booked.');
    for (let attempt = 0; ; attempt += 1) {
        const now = Date.now();
        const { it, fields } = grantFields(item, body, now);
        let out;
        try {
            const db = dbModule.getDb();
            if (!db) throw new Error('no database');
            out = await it.grant(db, { spendId: String(body.spendId), user: body.user, ...fields }, now);
        } catch (err) {
            if (attempt >= retryDelays.length) {
                console.error(`[points-shop] ${item} grant failed:`, err && err.message);
                throw new ShopError(503, 'unavailable', 'It could not be booked.');
            }
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
        }
        if (out && out.error) throw new ShopError(409, String(out.error), String(out.message || 'The checker turned it down.'));
        if (!out.already) console.log(`[points-shop] ${item} for @${body.user} (spend ${body.spendId})`);
        return { ok: true, ...out };
    }
}

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[a-z0-9-]{1,255}$/;
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const acct = (v) => str(v).replace(/^@/, '').toLowerCase();

function post(input, authorKey) {
    const author = acct(input[authorKey]);
    const permlink = str(input.permlink);
    if (!ACCOUNT_RE.test(author) || !PERMLINK_RE.test(permlink)) throw new ShopError(400, 'invalid', 'Which video is it for?');
    return { author, permlink };
}

/** spec: { id, price(), fields(user, input) -> { fields, what, channel?, price? }, quote?() } */
function checkerItem(spec) {
    registerShopItem({
        id: spec.id,
        quote: () => ({ enabled: checkerShopEnabled(), price: spec.price(), ...(spec.quote ? spec.quote() : {}) }),
        async prepare(user, input) {
            const f = spec.fields(user, input);
            await checkerCheck(spec.id, user, f.fields);
            return { price: f.price || spec.price(), ref: shopRef(spec.id, f.what), ...(f.channel ? { channel: f.channel } : {}), data: f.fields };
        },
        async fulfil(order) {
            return checkerGrant(spec.id, { ...order.data, spendId: order.spendId || order.id, user: order.user, points: order.price });
        },
        // story48 and encode changed the video itself: those stay.
        ...(GRANT_ITEMS.get(spec.id) && GRANT_ITEMS.get(spec.id).revoke ? {
            async undo(order) {
                const db = dbModule.getDb();
                if (!db) throw new Error('no database');
                await GRANT_ITEMS.get(spec.id).revoke(db, { spendId: order.spendId || order.id, user: order.user });
            },
        } : {}),
    });
}

checkerItem({
    id: 'publishslot',
    // Cheaper than a Pro day pass (20,000), which publishes more (owner 2026-12-01).
    price: () => shopNumber('PUBLISHSLOT', 10000),
    fields(_user, input) {
        const kind = input.kind === 'short' ? 'short' : input.kind === 'video' ? 'video' : '';
        if (!kind) throw new ShopError(400, 'invalid', 'A video or a Short?');
        return { fields: { kind }, what: kind };
    },
});

checkerItem({
    id: 'story48',
    price: () => shopNumber('STORY48', 2000),
    fields(user, input) {
        const p = post(input, 'author');
        if (p.author !== user) throw new ShopError(403, 'not_yours', 'You can only keep your own Story longer.');
        return { fields: p, what: `${p.author}/${p.permlink}` };
    },
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
checkerItem({
    id: 'storyfreeze',
    price: () => shopNumber('STREAKFREEZE', 1000),
    fields(_user, input) {
        const day = str(input.day);
        if (!DAY_RE.test(day)) throw new ShopError(400, 'invalid', 'Which day?');
        return { fields: { day }, what: day };
    },
});

checkerItem({
    id: 'premierefront',
    price: () => shopNumber('PREMIEREFRONT', 500),
    fields(_user, input) {
        const p = post(input, 'owner');
        return { fields: { owner: p.author, permlink: p.permlink }, what: `${p.author}/${p.permlink}`, channel: p.author };
    },
});

checkerItem({
    id: 'encode',
    price: () => shopNumber('ENCODE', 5000),
    fields(user, input) {
        const p = post(input, 'author');
        if (p.author !== user) throw new ShopError(403, 'not_yours', 'You can only speed up your own videos.');
        return { fields: p, what: `${p.author}/${p.permlink}` };
    },
});

module.exports = { checkerCheck, checkerGrant, setShopCheckerRetryDelays };
