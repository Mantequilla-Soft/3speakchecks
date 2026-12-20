/**
 * The points shop's account items (ported from hangouts lib/shopAccount.ts;
 * services/points/shop.js buys them):
 *   cosmetic      a chat name colour, a badge or an avatar frame,
 *                 for yourself or as a gift
 *   proday        a day of 3Speak Pro, for yourself or as a gift
 *   audiolong     one audio upload 20 minutes past the free cap
 *   streakfreeze  a missed sign-in day that keeps the streak (2 a month)
 *   request       points on a video you ask a creator for: theirs once they
 *                 deliver, back if they do not
 *   spotlight     a bid for next week's home spotlight; the top bid when the week
 *                 starts wins, every other bid comes back
 * And the supporters: who spent the most on a channel (a badge past
 * SHOP_SUPPORTER_MIN) and the monthly board of who spent most on others.
 */
const { mongoCol, memoryCol } = require('./shopDb');
const { checkerCheck, checkerGrant } = require('./shopChecker');
const users = require('./users');
const {
    checkerShopEnabled, monthOf, registerShopItem, resolveOrder, shopNumber, shopRef, shopStores, ShopError,
} = require('./shop');
const { stickerChannels } = require('./shopLive');
const { existingAccounts } = require('./token');
const { isoWeek, isoWeekStart, loginDays, setStreakFreezes, utcDay, utcMidnight } = require('./awards');
const { checkDelivery, deliveryStillThere } = require('./requestDelivery');
const { proPrice, proShopDiscountPct } = require('./pro');

const DAY_MS = 86400000;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const acct = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : '');
const clean = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** `to` when given (a gift: an existing account, not the buyer), else the buyer. */
async function recipient(user, input) {
    const to = acct(input.to);
    if (!to || to === user) return user;
    if (!ACCOUNT_RE.test(to)) throw new ShopError(400, 'invalid', 'That is not a Hive account name.');
    let exists;
    try { exists = await existingAccounts([to]); } catch (_) { throw new ShopError(503, 'unavailable', 'Hive cannot be asked right now. Try again in a minute.'); }
    if (!exists.has(to)) throw new ShopError(404, 'no_account', `There is no Hive account @${to}.`);
    return to;
}

// ── stores ────────────────────────────────────────────────────────────────

const mongoStores = () => ({
    equipped: mongoCol('points-cosmetics', [{ keys: { user: 1 }, unique: true }]),
    freezes: mongoCol('points-streak-freezes', [{ keys: { user: 1, day: 1 }, unique: true }]),
    // Read and used up by snapieaudio's upload (utils/audioLimits.js there).
    audio: mongoCol('audio_length_grants', [{ keys: { spendId: 1 }, unique: true }, { keys: { user: 1, usedAt: 1, expiresAt: 1 } }]),
    // The request each delivered post was given for: one post pays one request.
    deliveries: mongoCol('points-request-deliveries', [{ keys: { creator: 1, permlink: 1 }, unique: true }]),
});

function memoryAccountShopStores() {
    return {
        equipped: memoryCol([['user']]), freezes: memoryCol([['user', 'day']]), audio: memoryCol([['spendId']]),
        deliveries: memoryCol([['creator', 'permlink']]),
    };
}

let stores = null;
function accountShopStores() { return (stores = stores || mongoStores()); }
function setAccountShopStores(next) { stores = next; }

// ── cosmetics ─────────────────────────────────────────────────────────────

// Profile themes were dropped (owner 2026-12-01: the profile has the banner
// image); nobody had bought one.
const COSMETIC_KINDS = ['color', 'badge', 'frame'];
const COSMETIC_PRICE = {
    color: ['COLOR', 2000], badge: ['BADGE', 3000], frame: ['FRAME', 4000],
};
// Animated frames wear in the same slot as the others but cost more (owner 2026-12-01).
const ANIMATED_FRAME_PRICE = ['FRAME_ANIMATED', 5000];
// The last five take over the picture for a moment (the site draws them).
const ANIMATED_FRAMES = ['pulse', 'sonar', 'glow', 'heartbeat', 'disco', 'flicker', 'beat',
    'flames', 'glitch', 'scanlines', 'static', 'tvoff'];
const cosmeticPrice = (id, kind) => shopNumber(...(kind === 'frame' && id.startsWith('frame-anim-') ? ANIMATED_FRAME_PRICE : COSMETIC_PRICE[kind]));
const ofKind = (kind, names) => Object.fromEntries(names.map((n) => [`${kind}-${n}`, kind]));
/** What can be bought; how each looks is the client's (a colour, an emoji, a frame style). */
const COSMETIC_IDS = {
    ...ofKind('color', ['gold', 'cyan', 'pink', 'green', 'violet']),
    ...ofKind('badge', ['flame', 'star', 'diamond', 'crown', 'rocket', 'alien', 'robot', 'unicorn',
        'ghost', 'dragon', 'lightning', 'mic', 'clapper', 'headphones', 'pizza', 'octopus',
        'cat', 'dog', 'fox', 'panda', 'penguin', 'frog', 'owl', 'sloth', 'koala', 'hamster',
        'burger', 'fries', 'hotdog', 'taco', 'donut', 'popcorn']),
    ...ofKind('frame', ['gold', 'silver', 'ruby', 'emerald', 'neon', 'neonpink', 'rainbow', 'fire',
        'ice', 'dashed', 'dotted', 'threespeak', ...ANIMATED_FRAMES.map((n) => `anim-${n}`)]),
};
// Badges and frames (animated ones too) cost Pro members less (services/points/pro.js).
const PRO_DISCOUNT_KINDS = new Set(['badge', 'frame']);
/** The catalog: { kind, price }, and `proPrice` on a badge or frame while the Pro discount is on. */
function cosmeticsCatalog() {
    const pct = proShopDiscountPct();
    return Object.fromEntries(Object.entries(COSMETIC_IDS).map(([id, kind]) => {
        const price = cosmeticPrice(id, kind);
        return [id, { kind, price, ...(pct > 0 && PRO_DISCOUNT_KINDS.has(kind) ? { proPrice: proPrice(price, pct) } : {}) }];
    }));
}

/** What `user` owns (bought or given). */
async function ownedCosmetics(user) {
    const rows = await shopStores().orders.find({ item: 'cosmetic', status: 'done', target: String(user).toLowerCase() }, { limit: 200 });
    return [...new Set(rows.map((o) => String(o.data.id)))];
}

/** Public: what `user` wears (GET /users/:account/cosmetics): { owned, equipped, stickers }. */
async function cosmeticsOf(user) {
    const u = String(user).toLowerCase();
    const [owned, doc, stickers] = await Promise.all([
        ownedCosmetics(u), accountShopStores().equipped.findOne({ user: u }), stickerChannels(u),
    ]);
    const equipped = {};
    for (const [k, id] of Object.entries((doc && doc.equipped) || {})) if (id && owned.includes(id)) equipped[k] = id;
    return { owned, equipped, stickers };
}

/**
 * Public: everyone who wears something (GET /points/cosmetics/worn), as
 * { <user>: { color?, badge?, frame? } }, only what each one owns. One read for
 * the whole site (the badge on every avatar, like the Pro roster), kept a minute.
 */
let wornCache = null;
const WORN_TTL_MS = 60 * 1000;
async function wornRoster(now = Date.now()) {
    if (wornCache && now - wornCache.at < WORN_TTL_MS) return wornCache.worn;
    const [docs, orders] = await Promise.all([
        accountShopStores().equipped.find({}, { limit: 20000 }),
        shopStores().orders.find({ item: 'cosmetic', status: 'done' }, { limit: 50000 }),
    ]);
    const owned = new Map();
    for (const o of orders) {
        const u = String(o.target || '').toLowerCase();
        if (!owned.has(u)) owned.set(u, new Set());
        owned.get(u).add(String(o.data && o.data.id));
    }
    const worn = {};
    for (const d of docs) {
        const has = owned.get(String(d.user));
        if (!has) continue;
        const look = {};
        for (const [k, id] of Object.entries(d.equipped || {})) {
            if (COSMETIC_KINDS.includes(k) && COSMETIC_IDS[id] === k && has.has(id)) look[k] = id;
        }
        if (Object.keys(look).length) worn[d.user] = look;
    }
    wornCache = { at: now, worn };
    return worn;
}
/** Forget the roster (a wear just changed it). */
function forgetWornRoster() { wornCache = null; }

/** Wear (or take off, null) one per kind; only what the user owns. */
async function equipCosmetics(user, input) {
    const u = String(user).toLowerCase();
    const body = input && typeof input === 'object' ? input : {};
    const owned = await ownedCosmetics(u);
    const set = {};
    const unset = {};
    for (const kind of COSMETIC_KINDS) {
        if (!(kind in body)) continue;
        const id = body[kind];
        if (id === null || id === '') { unset[`equipped.${kind}`] = ''; continue; }
        if (typeof id !== 'string' || COSMETIC_IDS[id] !== kind || !owned.includes(id)) throw new ShopError(400, 'invalid', 'You do not own that.');
        set[`equipped.${kind}`] = id;
    }
    await accountShopStores().equipped.update({ user: u }, {
        $set: { ...set, updatedAt: Date.now() }, ...(Object.keys(unset).length ? { $unset: unset } : {}),
    }, { upsert: true });
    forgetWornRoster();
    return cosmeticsOf(u);
}

registerShopItem({
    id: 'cosmetic',
    quote: () => ({ enabled: true, items: cosmeticsCatalog() }),
    async prepare(user, input) {
        const id = typeof input.id === 'string' ? input.id : '';
        const kind = Object.prototype.hasOwnProperty.call(COSMETIC_IDS, id) ? COSMETIC_IDS[id] : undefined;
        if (!kind) throw new ShopError(404, 'not_found', 'There is no such item.');
        const to = await recipient(user, input);
        if ((await ownedCosmetics(to)).includes(id)) {
            throw new ShopError(409, 'owned', to === user ? 'You already have it.' : `@${to} already has it.`);
        }
        return {
            price: cosmeticPrice(id, kind), ref: shopRef('cosmetic', to === user ? id : `${id}:${to}`), target: to, data: { id, kind },
            // The buyer's Pro decides it, also for a gift (services/points/shop.js buy).
            proDiscount: PRO_DISCOUNT_KINDS.has(kind),
        };
    },
    async fulfil(order) { return { id: order.data.id, to: order.target }; },
    // Owned = a done order, so the reversed order takes it back; the worn roster forgets it.
    async undo() { forgetWornRoster(); },
});

// ── Pro day pass ──────────────────────────────────────────────────────────

const PRO_PASS_HOURS = 24;

registerShopItem({
    id: 'proday',
    // 20,000 points a day (owner decision).
    quote: () => ({ enabled: true, price: shopNumber('PRODAY', 20000), hours: PRO_PASS_HOURS }),
    async prepare(user, input) {
        const to = await recipient(user, input);
        let status;
        try { status = await users.getPremiumStatus(to); } catch (_) { throw new ShopError(503, 'unavailable', 'Pro cannot be checked right now.'); }
        if (users.passCannotExtend(status)) throw new ShopError(409, 'already_pro', to === user ? 'You have Pro already.' : `@${to} has Pro already.`);
        return { price: shopNumber('PRODAY', 20000), ref: shopRef('proday', to), target: to, data: {} };
    },
    async fulfil(order) {
        const res = await users.grantProPass(order.target || order.user, PRO_PASS_HOURS);
        if (!res.ok) {
            throw res.reason === 'already_premium'
                ? new ShopError(409, 'already_pro', 'That account has Pro already.')
                : new ShopError(503, 'unavailable', 'Pro could not be switched on.');
        }
        return { expiresAt: res.expiresAt, to: order.target };
    },
});

// ── longer audio upload ───────────────────────────────────────────────────

const AUDIO_EXTRA_SECONDS = 20 * 60;
const AUDIO_GRANT_DAYS = 30;
const AUDIO_GRANTS_OPEN_MAX = 3;

/** Unused, unexpired longer-audio grants of `user`. */
async function audioGrants(user, now = new Date()) {
    return accountShopStores().audio.find({ user: String(user).toLowerCase(), usedAt: null, expiresAt: { $gt: now } }, { sort: { createdAt: 1 }, limit: 10 });
}

registerShopItem({
    id: 'audiolong',
    quote: () => ({ enabled: true, price: shopNumber('AUDIOLONG', 5000), minutes: AUDIO_EXTRA_SECONDS / 60, days: AUDIO_GRANT_DAYS }),
    async prepare(user) {
        if (await users.isUserPremium(user)) throw new ShopError(409, 'pro', 'Pro uploads have no such limit.');
        if ((await audioGrants(user)).length >= AUDIO_GRANTS_OPEN_MAX) throw new ShopError(429, 'limit', 'Use the longer uploads you have first.');
        return { price: shopNumber('AUDIOLONG', 5000), ref: shopRef('audiolong', user), data: {} };
    },
    async fulfil(order) {
        const now = new Date();
        const doc = {
            user: order.user, extraSeconds: AUDIO_EXTRA_SECONDS, spendId: order.spendId || order.id,
            createdAt: now, expiresAt: new Date(now.getTime() + AUDIO_GRANT_DAYS * DAY_MS), usedAt: null,
        };
        await accountShopStores().audio.insertOne(doc);
        return { extraSeconds: doc.extraSeconds, expiresAt: doc.expiresAt.toISOString() };
    },
    // Not used yet: it goes. Used already: the upload stays.
    async undo(order) {
        const grant = await accountShopStores().audio.findOne({ spendId: order.spendId || order.id });
        if (grant && !grant.usedAt) await accountShopStores().audio.deleteOne({ spendId: order.spendId || order.id });
    },
});

// ── streak freeze (sign-in) ───────────────────────────────────────────────

const FREEZE_LOOKBACK_DAYS = 14;
const FREEZES_PER_MONTH = 2;

/** The frozen days of `user` from `since` (ms): the sign-in streak counts them (services/points/awards.js). */
async function frozenLoginDays(user, since) {
    return (await accountShopStores().freezes.find({ user, day: { $gte: utcDay(since) } }, { limit: 60 })).map((f) => f.day);
}
setStreakFreezes(frozenLoginDays);

const freezesThisMonth = async (user, now = Date.now()) =>
    accountShopStores().freezes.count({ user: String(user).toLowerCase(), month: monthOf(now) });

/** Missed sign-in days of the last two weeks a freeze could still cover. */
async function missedDays(user, now = Date.now()) {
    const today = utcMidnight(now);
    const since = today - FREEZE_LOOKBACK_DAYS * DAY_MS;
    const [signed, frozen] = await Promise.all([
        loginDays(user, since),
        accountShopStores().freezes.find({ user, day: { $gte: utcDay(since) } }, { limit: 60 }),
    ]);
    const covered = new Set([...signed, ...frozen.map((f) => f.day)]);
    const out = [];
    for (let d = 1; d <= FREEZE_LOOKBACK_DAYS; d += 1) {
        const day = utcDay(today - d * DAY_MS);
        if (!covered.has(day)) out.push(day);
    }
    return out;
}

registerShopItem({
    id: 'streakfreeze',
    quote: () => ({ enabled: true, price: shopNumber('STREAKFREEZE', 1000), perMonth: FREEZES_PER_MONTH, days: FREEZE_LOOKBACK_DAYS }),
    async prepare(user, input) {
        const day = typeof input.day === 'string' ? input.day : '';
        if (!(await missedDays(user)).includes(day)) throw new ShopError(409, 'not_needed', 'That day needs no freeze.');
        if (await freezesThisMonth(user) >= FREEZES_PER_MONTH) throw new ShopError(429, 'monthly_limit', `You can freeze ${FREEZES_PER_MONTH} days a month.`);
        return { price: shopNumber('STREAKFREEZE', 1000), ref: shopRef('streakfreeze', day), data: { day } };
    },
    async fulfil(order) {
        const day = String(order.data.day);
        const ok = await accountShopStores().freezes.insertOne({ user: order.user, day, month: monthOf(), order: order.id });
        if (!ok) throw new ShopError(409, 'not_needed', 'That day is covered already.');
        return { day };
    },
    async undo(order) { await accountShopStores().freezes.deleteOne({ order: order.id }); },
});

// ── supporters ────────────────────────────────────────────────────────────

const SUPPORTER_MIN = () => shopNumber('SUPPORTER_MIN', 10000);

/** Who spent the most on `channel` in `month` (default: this month). */
async function channelSupporters(channel, month = monthOf(), limit = 20) {
    return (await shopStores().support.find({ channel: String(channel).toLowerCase(), month }, { sort: { points: -1 }, limit }))
        .map((d) => ({ user: d.user, points: d.points }));
}

/** Everyone who spent SUPPORTER_MIN or more on `channel`, all months together: they wear its supporter badge. */
async function supporterBadges(channel) {
    const totals = new Map();
    for (const d of await shopStores().support.find({ channel: String(channel).toLowerCase() }, { limit: 20000 })) {
        totals.set(d.user, (totals.get(d.user) || 0) + d.points);
    }
    return [...totals].filter(([, p]) => p >= SUPPORTER_MIN()).sort((a, b) => b[1] - a[1]).map(([u]) => u).slice(0, 500);
}

/** The monthly board: who spent the most points on other people's channels. */
async function topSupporters(month = monthOf(), limit = 50) {
    const totals = new Map();
    for (const d of await shopStores().support.find({ month }, { limit: 50000 })) {
        const t = totals.get(d.user) || { points: 0, channels: 0 };
        t.points += d.points;
        t.channels += 1;
        totals.set(d.user, t);
    }
    return [...totals].map(([user, t]) => ({ user, ...t })).sort((a, b) => b.points - a.points).slice(0, limit);
}

// ── content requests ──────────────────────────────────────────────────────

const REQUEST_MIN = () => shopNumber('REQUEST_MIN', 1000);
const REQUEST_OPEN_DAYS = 14;
const REQUEST_REVIEW_DAYS = 7;
// A delivered request whose post could not be checked when its week ran out waits this long for the next try.
const REQUEST_RECHECK_MS = 60 * 60 * 1000;
// A claim that never reached its request (stopped in between) is free again after this.
const DELIVERY_CLAIM_STALE_MS = 2 * 60 * 1000;

const requestOf = (o) => ({
    id: o.id, from: o.user, creator: String(o.data.creator), text: String(o.data.text), points: o.price,
    state: o.status === 'done' ? 'done' : o.status === 'refunded' ? 'refunded' : (o.data.state === 'delivered' ? 'delivered' : 'open'),
    ...(o.data.permlink ? { permlink: String(o.data.permlink) } : {}), at: o.createdAt, ...(o.expiresAt ? { until: o.expiresAt } : {}),
});

registerShopItem({
    id: 'request',
    // The buyer picks the amount: no member discount.
    memberDiscount: false,
    quote: () => ({ enabled: true, min: REQUEST_MIN(), openDays: REQUEST_OPEN_DAYS, reviewDays: REQUEST_REVIEW_DAYS }),
    async prepare(user, input) {
        const creator = await recipient(user, { to: input.creator });
        if (creator === user) throw new ShopError(400, 'invalid', 'Ask another creator.');
        const text = clean(input.text, 300);
        if (!text) throw new ShopError(400, 'invalid', 'Say what video you would like.');
        const amount = Math.floor(Number(input.amount));
        if (!(amount >= REQUEST_MIN())) throw new ShopError(400, 'invalid', `Offer at least ${REQUEST_MIN().toLocaleString('en-US')} points.`);
        return {
            price: amount, ref: shopRef('request', creator), channel: creator,
            data: { creator, text, state: 'open' }, hold: true, expiresAt: Date.now() + REQUEST_OPEN_DAYS * DAY_MS,
        };
    },
    async fulfil(order) { return requestOf({ ...order, status: 'held' }); },
    // Delivered and not reviewed in time: the creator gets the points, if what they
    // delivered is still there. Never delivered, or removed since: they come back.
    // Hive not answering pays nobody and refunds nobody: the order waits for the next try.
    async onExpired(o) {
        if (o.data.state !== 'delivered') return false;
        const there = await deliveryStillThere(String(o.data.creator), String(o.data.permlink)).catch(() => null);
        if (there === null) {
            await shopStores().orders.update({ id: o.id, status: 'held' }, { $set: { expiresAt: Date.now() + REQUEST_RECHECK_MS } });
            return true;
        }
        if (!there) return !!(await resolveOrder(o.id, { refund: true, reason: 'What was delivered is no longer there.' }));
        return !!(await resolveOrder(o.id, { done: true, payTo: String(o.data.creator) }));
    },
});

/** Requests `user` made (role 'from') or was asked for (role 'creator'), newest first. */
async function listRequests(user, role) {
    const filter = role === 'from' ? { item: 'request', user } : { item: 'request', 'data.creator': user };
    return (await shopStores().orders.find(filter, { sort: { createdAt: -1 }, limit: 100 })).map(requestOf);
}

/**
 * Take post `key` of `creator` for request `id`. Atomic on the claims' unique key, so
 * two deliveries naming one post at the same moment cannot both win. A claim is taken
 * over when its request was refunded, and when it never reached its request
 * (DELIVERY_CLAIM_STALE_MS); never while that request is delivered or paid.
 */
async function claimDelivery(creator, key, id) {
    const claims = accountShopStores().deliveries;
    const mine = () => ({ creator, permlink: key, order: id, at: Date.now() });
    if (await claims.insertOne(mine())) return true;
    const cur = await claims.findOne({ creator, permlink: key });
    if (!cur) return claims.insertOne(mine());
    if (cur.order === id) return true;
    const prev = await shopStores().orders.findOne({ id: cur.order });
    const delivered = !!prev && (prev.status === 'done' || (prev.status === 'held' && prev.data && prev.data.state === 'delivered'));
    const underWay = !!prev && prev.status === 'held' && !delivered && Date.now() - Number(cur.at || 0) < DELIVERY_CLAIM_STALE_MS;
    if (delivered || underWay) return false;
    return !!(await claims.update({ creator, permlink: key, order: cur.order }, { $set: { order: id, at: Date.now() } }));
}

/** Another request delivered with this post and not refunded, by either of its names (also those from before the claims). */
async function deliveredElsewhere(creator, names, id) {
    return !!(await shopStores().orders.findOne({
        item: 'request', 'data.creator': creator, 'data.permlink': { $in: names }, id: { $ne: id }, status: { $in: ['held', 'done'] },
    }));
}

async function heldRequest(id) {
    const o = await shopStores().orders.findOne({ id, item: 'request', status: 'held' });
    if (!o) throw new ShopError(404, 'not_found', 'That request is closed.');
    return o;
}

/** The creator delivers (a post of theirs) or says no; the asker approves or takes it back. */
async function actOnRequest(user, id, action, permlink) {
    const o = await heldRequest(id);
    const creator = String(o.data.creator);
    const isCreator = user === creator;
    const isAsker = user === o.user;
    let done = null;
    if (action === 'deliver') {
        if (!isCreator) throw new ShopError(403, 'forbidden', 'Only the creator can deliver it.');
        if (o.data.state === 'delivered') throw new ShopError(409, 'delivered', 'You delivered it already.');
        if (!permlink || !/^[a-z0-9-]{1,255}$/.test(permlink)) throw new ShopError(400, 'invalid', 'Which video is it?');
        // A post of theirs, made after the request (services/points/requestDelivery.js).
        // A node that cannot answer is a 503 to try again: nothing is delivered on it.
        const { key } = await checkDelivery({ creator, permlink, since: o.createdAt });
        // And one post pays one request.
        if (await deliveredElsewhere(creator, [...new Set([permlink, key])], id) || !(await claimDelivery(creator, key, id))) {
            throw new ShopError(409, 'used', 'That post was delivered for another request already.');
        }
        done = await shopStores().orders.update({ id, status: 'held', 'data.state': { $ne: 'delivered' } }, {
            $set: { 'data.state': 'delivered', 'data.permlink': permlink, expiresAt: Date.now() + REQUEST_REVIEW_DAYS * DAY_MS },
        });
        if (!done) await accountShopStores().deliveries.deleteOne({ creator, permlink: key, order: id }).catch(() => undefined);
    } else if (action === 'decline') {
        if (!isCreator) throw new ShopError(403, 'forbidden', 'Only the creator can turn it down.');
        done = await resolveOrder(id, { refund: true, reason: 'The creator turned the request down.' });
    } else if (action === 'approve') {
        if (!isAsker) throw new ShopError(403, 'forbidden', 'Only you can approve it.');
        if (o.data.state !== 'delivered') throw new ShopError(409, 'open', 'Nothing was delivered yet.');
        done = await resolveOrder(id, { done: true, payTo: creator });
    } else {
        if (!isAsker) throw new ShopError(403, 'forbidden', 'Only you can take it back.');
        if (o.data.state === 'delivered') throw new ShopError(409, 'delivered', 'It was delivered: approve it, or it is paid in a week.');
        done = await resolveOrder(id, { refund: true, reason: 'Taken back.' });
    }
    if (!done) throw new ShopError(409, 'closed', 'That request is closed.');
    return requestOf(done);
}

// ── home spotlight auction ────────────────────────────────────────────────

const SPOTLIGHT_MIN = () => shopNumber('SPOTLIGHT_MIN', 20000);
const SPOTLIGHT_STEP = () => shopNumber('SPOTLIGHT_STEP', 1000);

/** The auction running now: for next ISO week, closing when it starts. */
function spotlightAuction(now = Date.now()) {
    const endsAt = isoWeekStart(now) + 7 * DAY_MS;
    return { week: isoWeek(endsAt), endsAt };
}

const heldBids = (week) => shopStores().orders.find({ item: 'spotlight', status: 'held', 'data.week': week }, { sort: { price: -1, createdAt: 1 }, limit: 50 });

/** { week, endsAt, min, step, top: { bid, user, author, permlink } | null } */
async function spotlightState(now = Date.now()) {
    const a = spotlightAuction(now);
    const [top] = await heldBids(a.week);
    return {
        ...a, min: SPOTLIGHT_MIN(), step: SPOTLIGHT_STEP(),
        top: top ? { bid: top.price, user: top.user, author: String(top.data.author), permlink: String(top.data.permlink) } : null,
    };
}

registerShopItem({
    id: 'spotlight',
    // The buyer picks the amount: no member discount.
    memberDiscount: false,
    quote: () => ({ enabled: checkerShopEnabled(), min: SPOTLIGHT_MIN(), step: SPOTLIGHT_STEP() }),
    async prepare(user, input) {
        const author = acct(input.author);
        const permlink = typeof input.permlink === 'string' ? input.permlink.trim() : '';
        if (!ACCOUNT_RE.test(author) || !/^[a-z0-9-]{1,255}$/.test(permlink)) throw new ShopError(400, 'invalid', 'Which video is it for?');
        const bid = Math.floor(Number(input.bid));
        const s = await spotlightState();
        const need = s.top ? s.top.bid + s.step : s.min;
        if (!(bid >= need)) throw new ShopError(409, 'too_low', `Bid at least ${need.toLocaleString('en-US')} points.`, { min: need });
        await checkerCheck('spotlight', user, { author, permlink, week: s.week, bid });
        return {
            price: bid, ref: shopRef('spotlight', s.week), channel: author,
            data: { author, permlink, week: s.week }, hold: true, expiresAt: s.endsAt,
        };
    },
    // The top bid stays; every lower one comes back at once.
    async fulfil(order) {
        const [top, ...rest] = await heldBids(String(order.data.week));
        const mine = !top || top.id === order.id || top.price < order.price;
        for (const o of rest) if (o.id !== order.id) await resolveOrder(o.id, { refund: true, reason: 'Outbid.' });
        if (top && top.id !== order.id && top.price < order.price) await resolveOrder(top.id, { refund: true, reason: 'Outbid.' });
        if (!mine) throw new ShopError(409, 'too_low', 'Someone bid more just now.');
        return { week: order.data.week, bid: order.price };
    },
    // The week started: the top bid wins (services/pointsShop/spotlight.js puts it on the home page).
    async onExpired(o) {
        try {
            await checkerGrant('spotlight', {
                spendId: o.spendId || o.id, user: o.user, author: o.data.author, permlink: o.data.permlink, week: o.data.week, bid: o.price,
            });
        } catch (_) {
            return false; // refused or failed: the sweep refunds it
        }
        return !!(await resolveOrder(o.id, { done: true }));
    },
});

module.exports = {
    COSMETIC_IDS, cosmeticsCatalog, ownedCosmetics, cosmeticsOf, equipCosmetics, wornRoster, forgetWornRoster,
    memoryAccountShopStores, accountShopStores, setAccountShopStores,
    PRO_PASS_HOURS, AUDIO_EXTRA_SECONDS, AUDIO_GRANT_DAYS, AUDIO_GRANTS_OPEN_MAX, audioGrants,
    FREEZE_LOOKBACK_DAYS, FREEZES_PER_MONTH, frozenLoginDays, freezesThisMonth, missedDays,
    SUPPORTER_MIN, channelSupporters, supporterBadges, topSupporters,
    REQUEST_MIN, REQUEST_OPEN_DAYS, REQUEST_REVIEW_DAYS, requestOf, listRequests, actOnRequest,
    SPOTLIGHT_MIN, SPOTLIGHT_STEP, spotlightAuction, spotlightState,
};
