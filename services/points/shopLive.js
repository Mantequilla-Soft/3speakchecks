/**
 * The points shop's live-stream items, the PAYMENT side (ported from hangouts
 * lib/shopLive.ts; services/points/shop.js buys them):
 *   highlight    a chat line that stands out and stays pinned on top a minute
 *   readaloud    a short message the stream reads aloud, no full boost
 *   suggestpoll  a poll for the host to run; back if the host says no
 *   reward       the host's own channel rewards, queued for the host
 *   bounty       viewers pool points on a challenge; the host gets them when it
 *                is done, otherwise they come back
 *   stickers     a channel's sticker set, unlocked for good
 *   minutes      30 more minutes past the free stream cap, for today
 *
 * The checker owns the orders, the points, the channel rewards, the bounties and
 * the bought stream minutes. What happens IN the live room stays in hangouts, and
 * is reached through two internal calls on the hangouts server (POINTS_LIVE_URL,
 * header x-points-internal: POINTS_INTERNAL_SECRET):
 *
 *   GET  /points-live/rooms/:name   the live room an item is for:
 *        200 { host, readAloud?: false }, 404 when it is not live
 *   POST /points-live/effect        { actions: [...] } in order, each one of
 *        { do: 'line', room, line }          a system chat line (+ the backlog)
 *        { do: 'send', room, topic, data, required? }  sendRoomData on a topic
 *        { do: 'pin', room, pin }            room metadata pinnedChat
 *        { do: 'extra', user, extraMs }      a running stream gets the minutes
 *        2xx when done; a required send that did not reach the room is a 503
 *        (the order is refunded: readaloud). Other failures are only logged.
 *
 * Without POINTS_LIVE_URL the items that need a room are off (quote
 * enabled: false); stickers and minutes still sell.
 */
const crypto = require('crypto');
const { mongoCol, memoryCol } = require('./shopDb');
const { emotesMembersOnly, isMember } = require('./memberships');
const { isUserPremium } = require('./users');
const { registerShopItem, resolveOrder, shopNumber, shopRef, shopStores, ShopError } = require('./shop');

const TEXT_MAX = 200;
const HIGHLIGHT_PIN_MS = 60000;
const SUGGEST_TTL_MS = 30 * 60000;
const SUGGEST_OPEN_MAX = 3;
const REWARD_TTL_MS = 24 * 60 * 60000;
const REWARDS_MAX = 12;
const REWARD_COST_MIN = 100;
const REWARD_COST_MAX = 1000000;
const BOUNTY_TTL_MS = 6 * 60 * 60000;
const BOUNTY_OPEN_MAX = 5;
const EXTRA_MINUTES_MS = 30 * 60000;
const EXTRA_PER_DAY_MAX = 4;
// The same limits as hangouts lib/polls.ts.
const QUESTION_MAX = 140;
const OPTION_MAX = 60;

/** The sticker set a channel's viewers unlock (shown big in chat as `:st-<id>:`). */
const STICKERS = {
    fire: '🔥', clap: '👏', party: '🎉', heart: '❤️', laugh: '😂', rocket: '🚀', crown: '👑', trophy: '🏆',
};

// ── stores ────────────────────────────────────────────────────────────────

const mongoStores = () => ({
    rewards: mongoCol('channel-rewards', [{ keys: { owner: 1 }, unique: true }]),
    bounties: mongoCol('points-bounties', [{ keys: { id: 1 }, unique: true }, { keys: { room: 1, status: 1 } }]),
    extra: mongoCol('stream-extra', [{ keys: { user: 1, day: 1 }, unique: true }, { keys: { expires: 1 }, expireAfterSeconds: 0 }]),
});

function memoryLiveShopStores() {
    return { rewards: memoryCol([['owner']]), bounties: memoryCol([['id']]), extra: memoryCol([['user', 'day']]) };
}

let stores = null;
function liveShopStores() { return (stores = stores || mongoStores()); }
function setLiveShopStores(next) { stores = next; }

// ── the hangouts side ─────────────────────────────────────────────────────

const LIVE_TIMEOUT_MS = 6000;
const liveBase = () => String(process.env.POINTS_LIVE_URL || '').trim().replace(/\/+$/, '');
const internalSecret = () => String(process.env.POINTS_INTERNAL_SECRET || '').trim();

async function liveFetch(path, init = {}) {
    return fetch(`${liveBase()}${path}`, {
        ...init,
        headers: { Accept: 'application/json', 'x-points-internal': internalSecret(), ...(init.headers || {}) },
        signal: AbortSignal.timeout(LIVE_TIMEOUT_MS),
    });
}

const httpHooks = {
    enabled: () => !!liveBase() && !!internalSecret(),
    /** { host, readAloud } of a live room, or null when it is not live. Throws when hangouts does not answer. */
    async room(name) {
        const res = await liveFetch(`/points-live/rooms/${encodeURIComponent(name)}`);
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`hangouts ${res.status}`);
        return res.json();
    },
    /** Run the room effects; throws when hangouts says a required one failed. */
    async effect(actions) {
        const res = await liveFetch('/points-live/effect', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions }),
        });
        if (!res.ok) throw new Error(`hangouts ${res.status}`);
        return true;
    },
};

let hooks = httpHooks;
/** Tests: { enabled(), room(name), effect(actions) } in place of the HTTP calls (null: HTTP again). */
function setLiveHooks(next) { hooks = next || httpHooks; }
const liveEnabled = () => !!hooks.enabled();

/** Room effects. `required`: a failure throws (the order is refunded); otherwise it is logged. */
async function effect(actions, required = false) {
    try {
        await hooks.effect(actions);
    } catch (err) {
        if (required) throw new ShopError(503, 'unavailable', 'The message could not reach the stream.');
        console.warn('[points-shop] room effect failed:', err && err.message);
    }
}

// ── helpers ───────────────────────────────────────────────────────────────

const clean = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const idPart = () => crypto.randomBytes(4).toString('hex');
const utcDay = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);

/** The live room an item is for, and its host. 404 when it is not live. */
async function liveRoom(input) {
    const room = typeof input.room === 'string' ? input.room : '';
    if (!/^[a-z0-9.-]{3,64}$/.test(room)) throw new ShopError(400, 'invalid', 'Which stream is it for?');
    let meta;
    try { meta = await hooks.room(room); } catch (_) { meta = null; }
    const host = meta && typeof meta.host === 'string' ? meta.host.toLowerCase() : '';
    if (!meta || !host) throw new ShopError(404, 'not_live', 'This stream is not live.');
    return { room, meta, host };
}

/** A line in the room's chat written by the server (hangouts adds the timestamp and the backlog entry). */
const lineAction = (room, line) => ({ do: 'line', room, line });
const sendAction = (room, topic, data, required = false) => ({ do: 'send', room, topic, data, ...(required ? { required: true } : {}) });

const heldInRoom = (item, room) => shopStores().orders.find(
    { item, status: 'held', 'data.room': room }, { sort: { createdAt: 1 }, limit: 200 },
);

// ── highlight ─────────────────────────────────────────────────────────────

registerShopItem({
    id: 'highlight',
    quote: () => ({ enabled: liveEnabled(), price: shopNumber('HIGHLIGHT', 500), pinSeconds: HIGHLIGHT_PIN_MS / 1000, max: TEXT_MAX }),
    async prepare(user, input) {
        const { room, host } = await liveRoom(input);
        const text = clean(input.text, TEXT_MAX);
        if (!text) throw new ShopError(400, 'invalid', 'Write your message.');
        return { price: shopNumber('HIGHLIGHT', 500), ref: shopRef('highlight', host), channel: host, data: { room, text } };
    },
    async fulfil(order) {
        const room = String(order.data.room);
        const until = Date.now() + HIGHLIGHT_PIN_MS;
        const id = `hl-${order.id}`;
        // Pinned on top of the chat for a minute (the client hides it after `until`).
        await effect([
            lineAction(room, { id, identity: order.user, name: order.user, text: String(order.data.text), system: { kind: 'highlight', from: order.user, until } }),
            { do: 'pin', room, pin: { id, from: order.user, text: order.data.text, until } },
        ]);
        return { id, until };
    },
});

// ── read-aloud ────────────────────────────────────────────────────────────

registerShopItem({
    id: 'readaloud',
    quote: () => ({ enabled: liveEnabled(), price: shopNumber('READALOUD', 1000), max: TEXT_MAX }),
    async prepare(user, input) {
        const { room, meta, host } = await liveRoom(input);
        // The host turned read-aloud messages off (meta.boost.alerts.readAloud === false in hangouts).
        if (meta.readAloud === false) throw new ShopError(409, 'off', 'The host switched read-aloud messages off.');
        const text = clean(input.text, TEXT_MAX);
        if (!text) throw new ShopError(400, 'invalid', 'Write your message.');
        return { price: shopNumber('READALOUD', 1000), ref: shopRef('readaloud', host), channel: host, data: { room, text } };
    },
    async fulfil(order) {
        const room = String(order.data.room);
        const event = { type: 'readaloud', id: `ra-${order.id}`, room, sender: order.user, message: order.data.text, timestamp: Date.now() };
        // Spoken first (required: refunded when it cannot be), then a line in the chat like any
        // other message, so viewers read it and it is still there after a reload.
        await effect([
            sendAction(room, 'boost', event, true),
            lineAction(room, { id: event.id, identity: order.user, name: order.user, text: String(order.data.text), system: { kind: 'highlight', from: order.user } }),
        ], true);
        return event;
    },
});

// ── suggest a poll ────────────────────────────────────────────────────────

const suggestionOf = (o) => ({ id: o.id, from: o.user, question: String(o.data.question), options: o.data.options, at: o.createdAt });

registerShopItem({
    id: 'suggestpoll',
    quote: () => ({ enabled: liveEnabled(), price: shopNumber('SUGGESTPOLL', 2000), minutes: SUGGEST_TTL_MS / 60000 }),
    async prepare(user, input) {
        const { room, host } = await liveRoom(input);
        if (user === host) throw new ShopError(400, 'invalid', 'You run the polls here: start one from the studio.');
        const question = clean(input.question, QUESTION_MAX);
        const options = (Array.isArray(input.options) ? input.options : []).map((o) => clean(o, OPTION_MAX)).filter(Boolean);
        if (!question) throw new ShopError(400, 'invalid', 'Ask a question.');
        if (options.length < 2 || options.length > 4) throw new ShopError(400, 'invalid', 'A poll needs 2 to 4 options.');
        if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new ShopError(400, 'invalid', 'The options must differ.');
        const mine = (await heldInRoom('suggestpoll', room)).filter((o) => o.user === user).length;
        if (mine >= SUGGEST_OPEN_MAX) throw new ShopError(429, 'limit', 'Wait for the host to answer your other suggestions.');
        return {
            price: shopNumber('SUGGESTPOLL', 2000), ref: shopRef('suggestpoll', host), channel: host,
            data: { room, host, question, options }, hold: true, expiresAt: Date.now() + SUGGEST_TTL_MS,
        };
    },
    async fulfil(order) {
        await effect([sendAction(String(order.data.room), 'poll', { type: 'poll-suggestion', suggestion: suggestionOf(order) })]);
        return { id: order.id };
    },
    async onResolved(order) {
        await effect([sendAction(String(order.data.room), 'poll', { type: 'poll-suggestion-done', id: order.id, status: order.status })]);
    },
});

const pollSuggestions = async (room) => (await heldInRoom('suggestpoll', room)).map(suggestionOf);

// ── channel rewards ───────────────────────────────────────────────────────

async function channelRewards(owner) {
    const doc = await liveShopStores().rewards.findOne({ owner: String(owner).toLowerCase() });
    return (doc && doc.rewards) || [];
}

/** The host's rewards, checked and saved whole (PUT /channels/rewards). */
async function saveChannelRewards(owner, input) {
    if (!Array.isArray(input)) throw new ShopError(400, 'invalid', 'Send the list of rewards.');
    if (input.length > REWARDS_MAX) throw new ShopError(400, 'invalid', `A channel has at most ${REWARDS_MAX} rewards.`);
    const seen = new Set();
    const rewards = input.map((r) => {
        const o = r && typeof r === 'object' ? r : {};
        const title = clean(o.title, 60);
        const cost = Math.floor(Number(o.cost));
        if (!title) throw new ShopError(400, 'invalid', 'Every reward needs a name.');
        if (!(cost >= REWARD_COST_MIN && cost <= REWARD_COST_MAX)) {
            throw new ShopError(400, 'invalid', `A reward costs ${REWARD_COST_MIN.toLocaleString('en-US')} to ${REWARD_COST_MAX.toLocaleString('en-US')} points.`);
        }
        let id = typeof o.id === 'string' && /^[a-z0-9]{4,16}$/.test(o.id) ? o.id : idPart();
        while (seen.has(id)) id = idPart();
        seen.add(id);
        return { id, title, cost, prompt: o.prompt === true, enabled: o.enabled !== false };
    });
    await liveShopStores().rewards.update({ owner: String(owner).toLowerCase() }, { $set: { rewards, updatedAt: Date.now() } }, { upsert: true });
    return rewards;
}

const redemptionOf = (o) => ({
    id: o.id, from: o.user, rewardId: String(o.data.rewardId), title: String(o.data.title), cost: o.price,
    ...(o.data.input ? { input: String(o.data.input) } : {}), at: o.createdAt,
});

registerShopItem({
    id: 'reward',
    quote: () => ({ enabled: liveEnabled(), min: REWARD_COST_MIN, max: REWARD_COST_MAX }),
    async prepare(user, input) {
        const { room, host } = await liveRoom(input);
        if (user === host) throw new ShopError(400, 'invalid', 'These are your own rewards.');
        const reward = (await channelRewards(host)).find((r) => r.id === input.rewardId && r.enabled);
        if (!reward) throw new ShopError(404, 'not_found', 'That reward is not on offer.');
        const text = clean(input.input, TEXT_MAX);
        if (reward.prompt && !text) throw new ShopError(400, 'invalid', 'This reward asks you to write something.');
        return {
            price: reward.cost, ref: shopRef('reward', host), channel: host,
            data: { room, host, rewardId: reward.id, title: reward.title, ...(reward.prompt ? { input: text } : {}) },
            hold: true, expiresAt: Date.now() + REWARD_TTL_MS,
        };
    },
    async fulfil(order) {
        const room = String(order.data.room);
        await effect([
            lineAction(room, { id: `rw-${order.id}`, identity: order.user, name: order.user, text: String(order.data.title), system: { kind: 'reward', from: order.user, title: String(order.data.title) } }),
            sendAction(room, 'rewards', { type: 'reward-redeemed', redemption: redemptionOf(order) }),
        ]);
        return { id: order.id };
    },
    async onResolved(order) {
        await effect([sendAction(String(order.data.room), 'rewards', { type: 'reward-done', id: order.id, status: order.status })]);
    },
});

/** The host's queue: what viewers redeemed and the host has not handled. */
async function rewardQueue(host) {
    return (await shopStores().orders.find({ item: 'reward', status: 'held', 'data.host': String(host).toLowerCase() }, { sort: { createdAt: 1 }, limit: 200 }))
        .map(redemptionOf);
}

// ── bounties ──────────────────────────────────────────────────────────────

const BOUNTY_MIN = () => shopNumber('BOUNTY_MIN', 100);

registerShopItem({
    id: 'bounty',
    // The pledge is the viewer's own amount: no member discount.
    memberDiscount: false,
    quote: () => ({ enabled: liveEnabled(), min: BOUNTY_MIN(), hours: BOUNTY_TTL_MS / 3600000 }),
    async prepare(user, input) {
        const { room, host } = await liveRoom(input);
        if (user === host) throw new ShopError(400, 'invalid', 'You cannot put a bounty on your own stream.');
        const amount = Math.floor(Number(input.amount));
        if (!(amount >= BOUNTY_MIN())) throw new ShopError(400, 'invalid', `Pledge at least ${BOUNTY_MIN().toLocaleString('en-US')} points.`);
        let bountyId = typeof input.bountyId === 'string' ? input.bountyId : '';
        let text = '';
        if (bountyId) {
            const b = await liveShopStores().bounties.findOne({ id: bountyId, room, status: 'open' });
            if (!b) throw new ShopError(404, 'not_found', 'That bounty is closed.');
            text = b.text;
        } else {
            text = clean(input.text, 120);
            if (!text) throw new ShopError(400, 'invalid', 'Say what the challenge is.');
            const open = await liveShopStores().bounties.count({ room, status: 'open' });
            if (open >= BOUNTY_OPEN_MAX) throw new ShopError(429, 'limit', 'This stream has as many open bounties as it can take.');
            bountyId = `bo-${Date.now().toString(36)}-${idPart()}`;
        }
        return {
            price: amount, ref: shopRef('bounty', host), channel: host,
            data: { room, host, bountyId, text, isNew: !input.bountyId }, hold: true, expiresAt: Date.now() + BOUNTY_TTL_MS,
        };
    },
    async fulfil(order) {
        const room = String(order.data.room);
        const id = String(order.data.bountyId);
        const b = liveShopStores().bounties;
        let bounty = await b.update({ id, status: 'open' }, { $inc: { total: order.price, backers: 1 } });
        if (!bounty && order.data.isNew) {
            const doc = {
                id, room, channel: String(order.data.host), text: String(order.data.text), createdBy: order.user,
                status: 'open', total: order.price, backers: 1, createdAt: Date.now(),
            };
            await b.insertOne(doc);
            bounty = doc;
        }
        if (!bounty) throw new ShopError(409, 'closed', 'That bounty closed.');
        await effect([
            sendAction(room, 'bounty', { type: 'bounty', bounty }),
            ...(order.data.isNew ? [lineAction(room, {
                id: `bo-${order.id}`, identity: order.user, name: order.user, text: bounty.text,
                system: { kind: 'bounty', from: order.user, title: bounty.text, points: bounty.total },
            })] : []),
        ]);
        return { bounty };
    },
    async onResolved(order) {
        if (order.status !== 'refunded') return;
        const b = await liveShopStores().bounties.update({ id: String(order.data.bountyId), status: 'open' }, { $inc: { total: -order.price, backers: -1 } });
        if (b && b.total <= 0) await liveShopStores().bounties.update({ id: b.id }, { $set: { status: 'refunded', doneAt: Date.now() } });
        if (b) await effect([sendAction(b.room, 'bounty', { type: 'bounty', bounty: { ...b, ...(b.total <= 0 ? { status: 'refunded' } : {}) } })]);
    },
});

const roomBounties = (room) => liveShopStores().bounties.find({ room, status: 'open' }, { sort: { createdAt: 1 }, limit: 20 });

/** The host: done pays every pledge to the host; no gives them all back. */
async function closeBounty(room, host, id, done) {
    const b = await liveShopStores().bounties.update(
        { id, room, channel: String(host).toLowerCase(), status: 'open' },
        { $set: { status: done ? 'done' : 'refunded', doneAt: Date.now() } },
    );
    if (!b) throw new ShopError(404, 'not_found', 'That bounty is closed.');
    for (const o of await shopStores().orders.find({ item: 'bounty', status: 'held', 'data.bountyId': id }, { limit: 1000 })) {
        await (done
            ? resolveOrder(o.id, { done: true, payTo: b.channel })
            : resolveOrder(o.id, { refund: true, reason: 'The host turned the bounty down.' }));
    }
    await effect([
        sendAction(room, 'bounty', { type: 'bounty', bounty: b }),
        ...(done ? [lineAction(room, {
            id: `bd-${id}`, identity: b.channel, name: b.channel, text: b.text,
            system: { kind: 'bountydone', from: b.channel, title: b.text, points: b.total },
        })] : []),
    ]);
    return b;
}

// ── stickers ──────────────────────────────────────────────────────────────

const account = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : '');

/** The channels whose sticker set `user` unlocked. */
async function stickerChannels(user) {
    return (await shopStores().orders.find({ item: 'stickers', status: 'done', user: String(user).toLowerCase() }, { limit: 500 }))
        .map((o) => String(o.channel));
}

registerShopItem({
    id: 'stickers',
    quote: () => ({ enabled: true, price: shopNumber('STICKERS', 1000), set: STICKERS }),
    async prepare(user, input) {
        const channel = account(input.channel);
        if (!/^[a-z][a-z0-9.-]{2,15}$/.test(channel)) throw new ShopError(400, 'invalid', 'Which channel?');
        if ((await stickerChannels(user)).includes(channel)) throw new ShopError(409, 'owned', 'You already have these stickers.');
        // Member emotes (services/points/memberships.js): a channel whose creator
        // made its set members-only does not sell it; its members have it already.
        if (channel !== user && await emotesMembersOnly(channel).catch(() => false)) {
            if (await isMember(channel, user).catch(() => false)) throw new ShopError(409, 'member', 'As a member of this channel you have its stickers already.');
            throw new ShopError(403, 'members_only', 'These stickers are for members of this channel.', { channel, join: true });
        }
        return { price: shopNumber('STICKERS', 1000), ref: shopRef('stickers', channel), channel, data: {} };
    },
    async fulfil(order) { return { channel: order.channel, set: STICKERS }; },
});

// ── extra stream minutes ──────────────────────────────────────────────────

/** Minutes past the free cap `user` bought for today's streams. */
async function streamExtraMs(user, at = Date.now()) {
    try {
        const doc = await liveShopStores().extra.findOne({ user: String(user).toLowerCase(), day: utcDay(at) });
        return (doc && doc.ms) || 0;
    } catch (_) { return 0; }
}

registerShopItem({
    id: 'minutes',
    quote: () => ({ enabled: true, price: shopNumber('MINUTES', 10000), minutes: EXTRA_MINUTES_MS / 60000, perDay: EXTRA_PER_DAY_MAX }),
    async prepare(user) {
        if (await isUserPremium(user)) throw new ShopError(409, 'pro', 'Pro streams run 4 hours already.');
        const today = await liveShopStores().extra.findOne({ user, day: utcDay() });
        if (((today && today.buys) || 0) >= EXTRA_PER_DAY_MAX) throw new ShopError(429, 'limit', 'That is as much extra time as one day takes.');
        return { price: shopNumber('MINUTES', 10000), ref: shopRef('minutes', user), data: { day: utcDay() } };
    },
    async fulfil(order) {
        const day = String(order.data.day);
        const doc = await liveShopStores().extra.update(
            { user: order.user, day },
            { $inc: { ms: EXTRA_MINUTES_MS, buys: 1 }, $setOnInsert: { expires: new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86400000) } },
            { upsert: true },
        );
        const extraMs = (doc && doc.ms) || EXTRA_MINUTES_MS;
        // A stream that is live now gets the time at once (hangouts lib/headlessStreams.ts).
        if (liveEnabled()) await effect([{ do: 'extra', user: order.user, extraMs }]);
        return { extraMs };
    },
    // The day's extra time goes; a stream that already got it keeps running.
    async undo(order) {
        await liveShopStores().extra.update({ user: order.user, day: String(order.data.day) }, { $inc: { ms: -EXTRA_MINUTES_MS, buys: -1 } });
    },
});

/** Held live orders of rooms that ended come back (hangouts sends the live room names). */
async function sweepShopRooms(activeRooms) {
    let n = 0;
    for (const item of ['suggestpoll']) {
        for (const o of await shopStores().orders.find({ item, status: 'held' }, { limit: 500 })) {
            if (!activeRooms.has(String(o.data.room)) && await resolveOrder(o.id, { refund: true, reason: 'The stream ended.' })) n += 1;
        }
    }
    return n;
}

module.exports = {
    TEXT_MAX, HIGHLIGHT_PIN_MS, SUGGEST_TTL_MS, SUGGEST_OPEN_MAX, REWARD_TTL_MS, REWARDS_MAX, REWARD_COST_MIN, REWARD_COST_MAX,
    BOUNTY_TTL_MS, BOUNTY_OPEN_MAX, EXTRA_MINUTES_MS, EXTRA_PER_DAY_MAX, STICKERS, BOUNTY_MIN,
    memoryLiveShopStores, liveShopStores, setLiveShopStores, setLiveHooks, liveEnabled,
    suggestionOf, pollSuggestions, channelRewards, saveChannelRewards, redemptionOf, rewardQueue,
    roomBounties, closeBounty, stickerChannels, streamExtraMs, sweepShopRooms,
};
