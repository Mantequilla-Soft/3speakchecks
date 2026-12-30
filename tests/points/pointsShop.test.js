/**
 * The points shop on the checker (routes/pointsShop.js, services/points/shop.js and
 * its items), ported from the hangouts server's test/routes/pointsShop.test.ts.
 *
 * The shop's own collections are real (the test database); the points core
 * (balances, ledger, the token) is the stand-in of ./_fakeCore.js, and the live
 * room is a fake of the two hangouts calls (setLiveHooks).
 */
process.env.POINTS_ENABLED = 'true';
process.env.POINTS_INTERNAL_SECRET = 'test-points-internal';
process.env.MEMBERSHIPS_ENABLED = 'true';
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';

jest.mock('../../services/points/points', () => require('./_fakeCore').points);
jest.mock('../../services/points/ledger', () => require('./_fakeCore').ledger);
jest.mock('../../services/points/token', () => require('./_fakeCore').token);
jest.mock('../../services/points/magi', () => require('./_fakeCore').magi);
jest.mock('../../services/points/http', () => require('./_fakeCore').http);
jest.mock('../../services/points/timers', () => require('./_fakeCore').timers);
jest.mock('../../services/points/awards', () => require('./_fakeCore').awards);
jest.mock('../../utils/pointsAuth', () => require('./_fakeCore').auth);

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const core = require('./_fakeCore');
const hiddenCreators = require('../../utils/hiddenCreators');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/pointsShop')], ['/', require('../../routes/pointsShopInternal')]);
const shopLib = require('../../services/points/shopItems');
const { setLiveHooks, streamExtraMs, EXTRA_MINUTES_MS } = require('../../services/points/shopLive');
const { setShopCheckerRetryDelays } = require('../../services/points/shopChecker');
const publishSlot = require('../../services/pointsShop/publishSlot');

const ROOM = 'alice-abc1234';
const DAY = 86400000;
const INTERNAL = { 'x-points-internal': 'test-points-internal' };

/** Live rooms by name ({ host, readAloud? }) and every room effect hangouts was asked for. */
const live = { rooms: new Map(), effects: [], fail: false };
setLiveHooks({
  enabled: () => true,
  room: async (name) => live.rooms.get(name) || null,
  async effect(actions) {
    if (live.fail) throw new Error('room gone');
    live.effects.push(...actions);
  },
});

beforeEach(async () => {
  core.reset();
  for (const u of ['fan', 'alice', 'bob', 'carol']) core.state.balances.set(u, 100000);
  live.rooms.clear();
  live.rooms.set(ROOM, { host: 'alice' });
  live.effects.length = 0;
  live.fail = false;
  setShopCheckerRetryDelays([0]);
  await hiddenCreators.refresh(db());
});

const shop = (item, body = {}, who = 'fan') => request(app).post('/points/shop/buy').set('x-test-user', who).send({ item, ...body });
const get = (url, who) => (who ? request(app).get(url).set('x-test-user', who) : request(app).get(url));
const send = (method, url, who, body = {}) => request(app)[method](url).set('x-test-user', who).send(body);
const internal = (method, url, body) => request(app)[method](url).set(INTERNAL).send(body);
const bal = (u) => core.bal(u);
const sent = (topic) => live.effects.filter((a) => a.do === 'send' && a.topic === topic);
const orders = () => db().collection('points-shop-orders');

describe('GET /points/shop', () => {
  test('lists every item with its price, the stickers and cosmetics; ads are not for sale', async () => {
    const res = await get('/points/shop').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.body.items.highlight).toMatchObject({ enabled: true, price: 500 });
    expect(res.body.items.proday).toMatchObject({ enabled: true, price: 20000 });
    expect(res.body.items.publishslot).toMatchObject({ enabled: true, price: 10000 });
    expect(res.body.items.spotlight).toMatchObject({ enabled: true, min: 20000, step: 1000 });
    expect(res.body.items.adcredit).toBeUndefined();
    // Badges and frames (animated too) show what a Pro member pays; colours do not.
    expect(res.body.cosmetics['color-gold']).toEqual({ kind: 'color', price: 2000 });
    expect(res.body.cosmetics['badge-taco']).toEqual({ kind: 'badge', price: 3000, proPrice: 2400 });
    expect(res.body.cosmetics['frame-gold']).toEqual({ kind: 'frame', price: 4000, proPrice: 3200 });
    expect(res.body.cosmetics['frame-anim-disco']).toEqual({ kind: 'frame', price: 5000, proPrice: 4000 });
    expect(res.body.cosmetics['frame-anim-tvoff']).toEqual({ kind: 'frame', price: 5000, proPrice: 4000 });
    expect(res.body.items.cosmetic.items['badge-taco']).toEqual({ kind: 'badge', price: 3000, proPrice: 2400 });
    expect(res.body.items.proday).not.toHaveProperty('proPrice');
    expect(res.body.proDiscountPct).toBe(20);
    expect(res.body.cosmetics['frame-anim-onair']).toBeUndefined();
    expect(Object.keys(res.body.cosmetics).some((id) => id.startsWith('theme-'))).toBe(false);
    expect(res.body.stickers.fire).toBe('🔥');
    expect(res.body.supporterMin).toBe(10000);
  });

  test('prices come from SHOP_<NAME>, never below 1', async () => {
    process.env.SHOP_HIGHLIGHT = '750';
    process.env.SHOP_PRODAY = '0';
    try {
      const { items } = (await get('/points/shop')).body;
      expect(items.highlight.price).toBe(750);
      expect(items.proday.price).toBe(20000);
    } finally {
      delete process.env.SHOP_HIGHLIGHT;
      delete process.env.SHOP_PRODAY;
    }
  });

  test('off with POINTS_ENABLED; the live items are off without hangouts', async () => {
    process.env.POINTS_ENABLED = 'false';
    await get('/points/shop').expect(404);
    process.env.POINTS_ENABLED = 'true';
    setLiveHooks({ enabled: () => false, room: async () => null, effect: async () => true });
    try {
      const { items } = (await get('/points/shop')).body;
      expect(items.highlight.enabled).toBe(false);
      expect(items.stickers.enabled).toBe(true);
      expect((await shop('highlight', { room: ROOM, text: 'hi' })).status).toBe(404);
    } finally {
      setLiveHooks({
        enabled: () => true,
        room: async (name) => live.rooms.get(name) || null,
        async effect(actions) { if (live.fail) throw new Error('room gone'); live.effects.push(...actions); },
      });
    }
  });
});

describe('POST /points/shop/buy', () => {
  test('turns down what is unknown or malformed, needs a user, and the points', async () => {
    expect((await shop('nothing')).status).toBe(404);
    expect((await shop('NOPE!')).status).toBe(400);
    expect((await shop('highlight', { burnTx: 'nope' })).status).toBe(400);
    expect((await request(app).post('/points/shop/buy').send({ item: 'highlight' })).status).toBe(401);
    core.state.banned.add('fan');
    expect((await shop('highlight', { room: ROOM, text: 'hi' })).status).toBe(403);
    core.state.banned.clear();
    core.state.balances.set('fan', 10);
    const res = await shop('highlight', { room: ROOM, text: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('insufficient');
    expect(await orders().countDocuments()).toBe(0);
  });

  test('hangouts buys for its user with the internal secret', async () => {
    const res = await request(app).post('/points/shop/buy').set({ ...INTERNAL, 'x-points-user': 'bob' })
      .send({ item: 'highlight', room: ROOM, text: 'from the room' });
    expect(res.status).toBe(201);
    expect(res.body.order.user).toBe('bob');
  });

  test('an order the item cannot fulfil gives the points back', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(publishSlot, 'grant').mockRejectedValue(new Error('db down'));
    const res = await shop('publishslot', { kind: 'video' });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/Your points are back\.$/);
    expect(bal('fan')).toBe(100000);
    expect((await orders().findOne({ item: 'publishslot' })).status).toBe('refunded');
  });
});

describe('live items', () => {
  test('highlight: a pinned chat line, the points spent and counted for the host', async () => {
    const res = await shop('highlight', { room: ROOM, text: '  Great   stream! ' });
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ item: 'highlight', status: 'done', price: 500, channel: 'alice', ref: 'shop:highlight:alice' });
    expect(res.body.balance).toBe(99500);
    expect(bal('fan')).toBe(99500);
    const line = live.effects.find((a) => a.do === 'line');
    expect(line).toMatchObject({ room: ROOM, line: { text: 'Great stream!', system: { kind: 'highlight', from: 'fan' } } });
    expect(live.effects.find((a) => a.do === 'pin')).toMatchObject({ room: ROOM, pin: { from: 'fan', text: 'Great stream!' } });
    const sup = await get('/channels/alice/supporters').expect(200);
    expect(sup.body.top).toEqual([{ user: 'fan', points: 500 }]);
    expect((await shop('highlight', { room: ROOM, text: '   ' })).status).toBe(400);
    expect((await shop('highlight', { room: 'X', text: 'a' })).status).toBe(400);
  });

  test('highlight: a stream that is not live costs nothing', async () => {
    expect((await shop('highlight', { room: 'bob-zzz9999', text: 'hi' })).status).toBe(404);
    live.rooms.set('carol-1', { host: '' });
    expect((await shop('highlight', { room: 'carol-1', text: 'hi' })).status).toBe(404);
    expect(bal('fan')).toBe(100000);
  });

  test('highlight: a room effect that fails is only logged', async () => {
    live.fail = true;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await shop('highlight', { room: ROOM, text: 'hi' })).status).toBe(201);
    expect(warn).toHaveBeenCalled();
  });

  test('readaloud: an event on the boost topic, unless the host switched it off or it cannot reach the room', async () => {
    let res = await shop('readaloud', { room: ROOM, text: 'Hello Alice' });
    expect(res.status).toBe(201);
    expect(sent('boost')[0]).toMatchObject({ required: true, data: { type: 'readaloud', sender: 'fan', message: 'Hello Alice' } });
    // The same message is a line in the chat too (one id, so the dock shows it once), after the spoken one.
    const line = live.effects.find((a) => a.do === 'line');
    expect(line).toMatchObject({ room: ROOM, line: { id: sent('boost')[0].data.id, identity: 'fan', text: 'Hello Alice', system: { kind: 'highlight', from: 'fan' } } });
    expect(live.effects.indexOf(line)).toBeGreaterThan(live.effects.indexOf(sent('boost')[0]));
    // Only a paid highlight is pinned on top.
    expect(live.effects.some((a) => a.do === 'pin')).toBe(false);
    expect((await shop('readaloud', { room: ROOM, text: '' })).status).toBe(400);
    live.rooms.set(ROOM, { host: 'alice', readAloud: false });
    res = await shop('readaloud', { room: ROOM, text: 'again' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('off');
    live.rooms.set(ROOM, { host: 'alice' });
    live.fail = true;
    res = await shop('readaloud', { room: ROOM, text: 'too late' });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/Your points are back\.$/);
    expect(bal('fan')).toBe(99000);
  });

  test('suggestpoll: held for the host; accept is done, reject gives the points back', async () => {
    const res = await shop('suggestpoll', { room: ROOM, question: 'Next game?', options: ['Chess', 'Go'] });
    expect(res.status).toBe(201);
    expect(res.body.order.status).toBe('held');
    expect(bal('fan')).toBe(98000);
    expect(sent('poll')[0].data).toMatchObject({ type: 'poll-suggestion', suggestion: { from: 'fan', question: 'Next game?' } });
    const list = await internal('get', `/points/internal/shop/poll-suggestions?room=${ROOM}`).expect(200);
    const [s] = list.body.suggestions;
    expect(s).toMatchObject({ from: 'fan', question: 'Next game?', options: ['Chess', 'Go'] });
    // Hangouts runs the poll, then marks it done.
    const ok = await internal('post', '/points/internal/shop/resolve', { id: s.id, item: 'suggestpoll', room: ROOM, done: true, result: { poll: 'p1' } });
    expect(ok.status).toBe(200);
    expect(ok.body.order).toMatchObject({ status: 'done', result: { poll: 'p1' } });
    expect(sent('poll').pop().data).toEqual({ type: 'poll-suggestion-done', id: s.id, status: 'done' });
    expect((await internal('post', '/points/internal/shop/resolve', { id: s.id, done: true })).status).toBe(404);

    const two = await shop('suggestpoll', { room: ROOM, question: 'Snack?', options: ['Yes', 'No'] });
    await internal('post', '/points/internal/shop/resolve', { id: two.body.order.id, item: 'suggestpoll', room: ROOM, refund: true, reason: 'The host did not run it.' }).expect(200);
    expect(bal('fan')).toBe(98000);
    expect(core.state.ledger.some((r) => r.kind === 'refund' && r.user === 'fan' && r.delta === 2000)).toBe(true);
    expect((await orders().findOne({ id: two.body.order.id })).reason).toBe('The host did not run it.');
  });

  test('suggestpoll: the host cannot suggest, options are checked, three open at most, and an ended stream refunds', async () => {
    expect((await shop('suggestpoll', { room: ROOM, question: 'Q', options: ['A', 'B'] }, 'alice')).status).toBe(400);
    expect((await shop('suggestpoll', { room: ROOM, question: '', options: ['A', 'B'] })).status).toBe(400);
    expect((await shop('suggestpoll', { room: ROOM, question: 'Q', options: ['A'] })).status).toBe(400);
    expect((await shop('suggestpoll', { room: ROOM, question: 'Q', options: ['A', 'a'] })).status).toBe(400);
    for (let i = 0; i < 3; i += 1) expect((await shop('suggestpoll', { room: ROOM, question: `Q${i}`, options: ['A', 'B'] })).status).toBe(201);
    expect((await shop('suggestpoll', { room: ROOM, question: 'Q4', options: ['A', 'B'] })).status).toBe(429);
    expect(bal('fan')).toBe(94000);
    const ended = await internal('post', '/points/internal/shop/rooms-ended', { activeRooms: ['other-room'] }).expect(200);
    expect(ended.body.refunded).toBe(3);
    expect(bal('fan')).toBe(100000);
    expect((await internal('post', '/points/internal/shop/rooms-ended', { activeRooms: 'x' })).status).toBe(400);
  });

  test('rewards: the host sets them, a viewer redeems, the host works the queue', async () => {
    const saved = await send('put', '/channels/rewards', 'alice', { rewards: [
      { title: 'Pick the next game', cost: 3000, prompt: true },
      { title: 'Ten push-ups', cost: 1000, id: 'push' },
      { title: 'Off', cost: 500, enabled: false },
    ] });
    expect(saved.status).toBe(200);
    const [pick, push, off] = saved.body.rewards;
    expect(push.id).toBe('push');
    const pub = await get('/channels/alice/rewards').expect(200);
    expect(pub.body.rewards).toHaveLength(3);
    expect(pub.headers['cache-control']).toBe('public, max-age=30');
    expect((await send('put', '/channels/rewards', 'alice', { rewards: [{ title: 'Cheap', cost: 5 }] })).status).toBe(400);
    expect((await send('put', '/channels/rewards', 'alice', { rewards: [{ cost: 500 }] })).status).toBe(400);
    expect((await send('put', '/channels/rewards', 'alice', { rewards: 'x' })).status).toBe(400);
    expect((await send('put', '/channels/rewards', 'alice', { rewards: Array.from({ length: 13 }, (_, i) => ({ title: `r${i}`, cost: 100 })) })).status).toBe(400);
    expect((await get('/channels/NOPE/rewards')).status).toBe(400);

    expect((await shop('reward', { room: ROOM, rewardId: pick.id })).status).toBe(400); // needs the text
    expect((await shop('reward', { room: ROOM, rewardId: off.id })).status).toBe(404);
    expect((await shop('reward', { room: ROOM, rewardId: pick.id, input: 'x' }, 'alice')).status).toBe(400);
    const a = await shop('reward', { room: ROOM, rewardId: pick.id, input: 'Chess' });
    const b = await shop('reward', { room: ROOM, rewardId: push.id }, 'bob');
    expect(a.status).toBe(201);
    expect(bal('fan')).toBe(97000);
    expect(sent('rewards').some((s) => s.data.type === 'reward-redeemed')).toBe(true);
    expect(live.effects.some((x) => x.do === 'line' && x.line.system.kind === 'reward')).toBe(true);

    const queue = (await internal('get', '/points/internal/shop/rewards-queue?host=alice').expect(200)).body.queue;
    expect(queue.map((q) => [q.title, q.input])).toEqual([['Pick the next game', 'Chess'], ['Ten push-ups', undefined]]);
    // The host of another room cannot touch them.
    expect((await internal('post', '/points/internal/shop/resolve', { id: a.body.order.id, item: 'reward', host: 'bob', done: true })).status).toBe(404);
    await internal('post', '/points/internal/shop/resolve', { id: a.body.order.id, item: 'reward', host: 'alice', done: true }).expect(200);
    await internal('post', '/points/internal/shop/resolve', { id: b.body.order.id, item: 'reward', host: 'alice', refund: true }).expect(200);
    expect(bal('fan')).toBe(97000);
    expect(bal('bob')).toBe(100000);
    expect(sent('rewards').filter((s) => s.data.type === 'reward-done')).toHaveLength(2);
    expect((await internal('get', '/points/internal/shop/rewards-queue?host=alice')).body.queue).toEqual([]);
    expect((await internal('post', '/points/internal/shop/resolve', { id: a.body.order.id, done: true })).status).toBe(404);
  });

  test('bounty: pledges add up; done pays the host, declined gives them back', async () => {
    const first = await shop('bounty', { room: ROOM, text: 'Sing a song', amount: 500 });
    expect(first.status).toBe(201);
    const { id } = first.body.order.result.bounty;
    expect(live.effects.some((x) => x.do === 'line' && x.line.system.kind === 'bounty')).toBe(true);
    await shop('bounty', { room: ROOM, bountyId: id, amount: 700 }, 'bob');
    let open = (await internal('get', `/points/internal/shop/bounties?room=${ROOM}`).expect(200)).body.bounties;
    expect(open[0]).toMatchObject({ id, total: 1200, backers: 2, text: 'Sing a song', createdBy: 'fan' });
    expect((await shop('bounty', { room: ROOM, text: 'x', amount: 10 })).status).toBe(400);
    expect((await shop('bounty', { room: ROOM, text: '', amount: 500 })).status).toBe(400);
    expect((await shop('bounty', { room: ROOM, bountyId: 'bo-none', amount: 500 })).status).toBe(404);
    expect((await shop('bounty', { room: ROOM, text: 'own', amount: 500 }, 'alice')).status).toBe(400);
    expect((await internal('post', `/points/internal/shop/bounties/${id}/close`, { room: ROOM, host: 'bob', done: true })).status).toBe(404);
    expect((await internal('post', `/points/internal/shop/bounties/${id}/close`, { room: ROOM, host: 'alice' })).status).toBe(400);
    const done = await internal('post', `/points/internal/shop/bounties/${id}/close`, { room: ROOM, host: 'alice', done: true }).expect(200);
    expect(done.body.bounty.status).toBe('done');
    expect(bal('alice')).toBe(101200);
    expect(core.state.ledger.filter((r) => r.kind === 'payout').map((r) => r.delta)).toEqual([500, 700]);
    expect(live.effects.some((x) => x.do === 'line' && x.line.system.kind === 'bountydone')).toBe(true);

    const next = await shop('bounty', { room: ROOM, text: 'Dance', amount: 300 });
    await internal('post', `/points/internal/shop/bounties/${next.body.order.result.bounty.id}/close`, { room: ROOM, host: 'alice', done: false }).expect(200);
    expect(bal('fan')).toBe(99500);
    open = (await internal('get', `/points/internal/shop/bounties?room=${ROOM}`)).body.bounties;
    expect(open).toEqual([]);
  });

  test('bounty: five open at most; a pledge that times out comes back and lowers the total', async () => {
    for (let i = 0; i < 5; i += 1) expect((await shop('bounty', { room: ROOM, text: `b${i}`, amount: 100 })).status).toBe(201);
    expect((await shop('bounty', { room: ROOM, text: 'b6', amount: 100 })).status).toBe(429);
    const [b] = (await internal('get', `/points/internal/shop/bounties?room=${ROOM}`)).body.bounties;
    await shop('bounty', { room: ROOM, bountyId: b.id, amount: 200 }, 'bob');
    // Six hours later nobody answered: every pledge comes back.
    expect(await shopLib.sweepShop(Date.now() + 7 * 3600 * 1000)).toBe(6);
    expect(bal('fan')).toBe(100000);
    expect(bal('bob')).toBe(100000);
    const doc = await db().collection('points-bounties').findOne({ id: b.id });
    expect(doc).toMatchObject({ total: 0, backers: 0, status: 'refunded' });
  });

  test('stickers: unlocked once per channel; members-only sets are not sold', async () => {
    expect((await shop('stickers', { channel: '@alice' })).status).toBe(201);
    expect((await shop('stickers', { channel: 'alice' })).status).toBe(409);
    expect((await shop('stickers', { channel: 'A' })).status).toBe(400);
    expect((await get('/users/fan/cosmetics')).body.stickers).toEqual(['alice']);
    await db().collection('channel-membership-settings').insertOne({ channel: 'bob', enabled: true, perks: { emotes: true }, offers: [] });
    const res = await shop('stickers', { channel: 'bob' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'members_only', channel: 'bob', join: true });
    await db().collection('channel-memberships').insertOne({ channel: 'bob', member: 'fan', active: true, since: new Date() });
    expect((await shop('stickers', { channel: 'bob' })).body.code).toBe('member');
  });

  test('minutes: 30 more for today, never for Pro, at most four a day', async () => {
    expect((await shop('minutes')).status).toBe(201);
    expect(await streamExtraMs('fan')).toBe(EXTRA_MINUTES_MS);
    expect(live.effects.find((a) => a.do === 'extra')).toEqual({ do: 'extra', user: 'fan', extraMs: EXTRA_MINUTES_MS });
    expect((await get('/points/stream-extra', 'fan')).body.extraMs).toBe(EXTRA_MINUTES_MS);
    expect((await internal('get', '/points/internal/stream-extra?user=fan')).body).toEqual({ user: 'fan', extraMs: EXTRA_MINUTES_MS });
    for (let i = 0; i < 3; i += 1) await shop('minutes');
    expect((await shop('minutes')).status).toBe(429);
    expect(await streamExtraMs('fan')).toBe(4 * EXTRA_MINUTES_MS);
    await db().collection('embed-users').insertOne({ username: 'bob', premium: true });
    expect((await shop('minutes', {}, 'bob')).status).toBe(409);
  });
});

describe('account items', () => {
  test('cosmetics: bought, given, worn only when owned', async () => {
    expect((await shop('cosmetic', { id: 'color-gold' })).status).toBe(201);
    expect((await shop('cosmetic', { id: 'color-gold' })).status).toBe(409);
    expect((await shop('cosmetic', { id: 'frame-neon', to: 'bob' })).status).toBe(201);
    expect((await shop('cosmetic', { id: 'frame-neon', to: 'bob' })).body.message).toBe('@bob already has it.');
    expect((await shop('cosmetic', { id: 'frame-neon', to: 'nobody' })).status).toBe(404);
    expect((await shop('cosmetic', { id: 'frame-neon', to: 'No Way' })).status).toBe(400);
    expect((await shop('cosmetic', { id: 'hat' })).status).toBe(404);
    expect((await shop('cosmetic', { id: 'toString' })).status).toBe(404);
    core.state.hiveDown = true;
    expect((await shop('cosmetic', { id: 'frame-gold', to: 'carol' })).status).toBe(503);
    core.state.hiveDown = false;
    expect(bal('fan')).toBe(100000 - 2000 - 4000);

    expect((await send('put', '/points/cosmetics', 'fan', { frame: 'frame-neon' })).status).toBe(400);
    const worn = await send('put', '/points/cosmetics', 'fan', { color: 'color-gold' });
    expect(worn.body).toMatchObject({ owned: ['color-gold'], equipped: { color: 'color-gold' } });
    const pub = await get('/users/bob/cosmetics').expect(200);
    expect(pub.body.owned).toEqual(['frame-neon']);
    // A gift is owned, never worn for them: the receiver picks it.
    expect(pub.body.equipped).toEqual({});
    expect(pub.headers['cache-control']).toBe('public, max-age=60');
    // The whole site's roster lists what each one wears, at once after a change.
    const roster = await get('/points/cosmetics/worn').expect(200);
    expect(roster.body.worn.fan).toEqual({ color: 'color-gold' });
    expect(roster.body.worn.bob).toBeUndefined();
    expect(roster.headers['cache-control']).toBe('public, max-age=60');
    const off = await send('put', '/points/cosmetics', 'fan', { color: null });
    expect(off.body.equipped).toEqual({});
    expect((await get('/points/cosmetics/worn')).body.worn.fan).toBeUndefined();
    // An animated frame costs more than a plain one, and wears in the same slot.
    expect((await shop('cosmetic', { id: 'frame-anim-pulse' })).status).toBe(201);
    expect(bal('fan')).toBe(100000 - 2000 - 4000 - 5000);
    expect((await send('put', '/points/cosmetics', 'fan', { frame: 'frame-anim-pulse' })).body.equipped).toEqual({ frame: 'frame-anim-pulse' });
    expect((await get('/users/A!/cosmetics')).status).toBe(400);
  });

  test('cosmetics for Pro: badges and frames at 20% off, gifts by the buyer\'s Pro, colours at full price', async () => {
    await db().collection('embed-users').insertOne({ username: 'fan', premium: true, premium_source: 'subs' });
    const badge = await shop('cosmetic', { id: 'badge-taco' });
    expect(badge.status).toBe(201);
    expect(badge.body.price).toBe(2400);
    expect(badge.body.order).toMatchObject({ price: 2400, fullPrice: 3000, proDiscountPct: 20 });
    expect(bal('fan')).toBe(100000 - 2400);
    // A gift to someone who is not Pro: the Pro buyer's price.
    const gift = await shop('cosmetic', { id: 'frame-anim-pulse', to: 'bob' });
    expect(gift.body).toMatchObject({ price: 4000, order: { target: 'bob', price: 4000 } });
    const color = await shop('cosmetic', { id: 'color-gold' });
    expect(color.body.price).toBe(2000);
    expect(color.body.order).not.toHaveProperty('proDiscountPct');
    expect(bal('fan')).toBe(100000 - 2400 - 4000 - 2000);
    // Not Pro (bob), or a pass that ran out: the full price, also as a gift to a Pro member.
    const full = await shop('cosmetic', { id: 'frame-gold', to: 'fan' }, 'bob');
    expect(full.body).toMatchObject({ price: 4000, order: { price: 4000 } });
    expect(full.body.order).not.toHaveProperty('fullPrice');
    await db().collection('embed-users').insertOne({ username: 'carol', premium: true, premium_source: 'points', premium_expires_at: new Date(Date.now() - 1000) });
    expect((await shop('cosmetic', { id: 'badge-star' }, 'carol')).body.price).toBe(3000);
    // Pro that cannot be read: the full price.
    jest.spyOn(require('../../services/points/users'), 'getPremiumStatus').mockRejectedValueOnce(new Error('down'));
    expect((await shop('cosmetic', { id: 'badge-star' })).body.price).toBe(3000);
  });

  test('POINTS_PRO_SHOP_DISCOUNT_PCT: another percent, or 0 = no proPrice and the full price', async () => {
    await db().collection('embed-users').insertOne({ username: 'fan', premium: true });
    try {
      process.env.POINTS_PRO_SHOP_DISCOUNT_PCT = '50';
      expect((await get('/points/shop')).body.cosmetics['badge-taco']).toEqual({ kind: 'badge', price: 3000, proPrice: 1500 });
      expect((await shop('cosmetic', { id: 'badge-taco' })).body.price).toBe(1500);
      process.env.POINTS_PRO_SHOP_DISCOUNT_PCT = '0';
      const off = (await get('/points/shop')).body;
      expect(off.proDiscountPct).toBe(0);
      expect(off.cosmetics['badge-star']).toEqual({ kind: 'badge', price: 3000 });
      expect((await shop('cosmetic', { id: 'badge-star' })).body.price).toBe(3000);
    } finally {
      delete process.env.POINTS_PRO_SHOP_DISCOUNT_PCT;
    }
  });

  test('proday: a day of Pro, also as a gift; never over a subscription', async () => {
    expect((await shop('proday')).status).toBe(201);
    const gift = await shop('proday', { to: 'bob' });
    expect(gift.status).toBe(201);
    expect(gift.body.order.result).toMatchObject({ to: 'bob', expiresAt: expect.any(String) });
    const rows = await db().collection('embed-users').find({}, { projection: { _id: 0, username: 1, premium: 1, premium_source: 1 } }).toArray();
    expect(rows.sort((x, y) => x.username.localeCompare(y.username))).toEqual([
      { username: 'bob', premium: true, premium_source: 'points' },
      { username: 'fan', premium: true, premium_source: 'points' },
    ]);
    expect(bal('fan')).toBe(60000);
    await db().collection('embed-users').insertOne({ username: 'carol', premium: true, premium_source: 'subs' });
    core.state.balances.set('fan', 100000);
    const res = await shop('proday', { to: 'carol' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_pro');
    expect(bal('fan')).toBe(100000);
  });

  test('audiolong: a 20-minute grant for snapieaudio, three open at most, not for Pro', async () => {
    for (let i = 0; i < 3; i += 1) expect((await shop('audiolong')).status).toBe(201);
    expect((await shop('audiolong')).status).toBe(429);
    const { grants } = (await get('/points/audio-grants', 'fan')).body;
    expect(grants).toHaveLength(3);
    expect(grants[0].extraSeconds).toBe(1200);
    const doc = await db().collection('audio_length_grants').findOne({ user: 'fan' });
    expect(doc).toMatchObject({ usedAt: null, extraSeconds: 1200, spendId: expect.stringMatching(/^so-/) });
    await db().collection('embed-users').insertOne({ username: 'bob', premium: true });
    expect((await shop('audiolong', {}, 'bob')).status).toBe(409);
  });

  test('streakfreeze: covers a missed day, two a month', async () => {
    const now = Date.now();
    const day = (d) => new Date(now - d * DAY).toISOString().slice(0, 10);
    // Signed in 4, 3 and 1 days ago, missed 2 days ago.
    core.state.logins.set('fan', new Set([day(4), day(3), day(1)]));
    const { missedDays, freezesThisMonth } = require('../../services/points/shopAccount');
    expect(await missedDays('fan')).toContain(day(2));
    expect(await missedDays('fan')).not.toContain(day(1));
    expect((await shop('streakfreeze', { day: day(1) })).status).toBe(409);
    expect((await shop('streakfreeze', { day: day(2) })).status).toBe(201);
    expect(await missedDays('fan')).not.toContain(day(2));
    // The sign-in streak (agent B's awards.js) counts the frozen days.
    expect(await core.state.freezeFn('fan', now - 14 * DAY)).toEqual([day(2)]);
    expect(await freezesThisMonth('fan')).toBe(1);
    await shop('streakfreeze', { day: day(5) });
    const third = await shop('streakfreeze', { day: day(6) });
    const month = (t) => new Date(t).toISOString().slice(0, 7);
    if (month(now) === month(now - 6 * DAY) && month(now) === month(now - 5 * DAY)) expect(third.status).toBe(429);
  });

  test('supporters: per channel, the badge past the minimum, and the monthly board', async () => {
    await shop('bounty', { room: ROOM, text: 'Juggle', amount: 12000 });
    await shop('highlight', { room: ROOM, text: 'hey' }, 'bob');
    const { id } = (await internal('get', `/points/internal/shop/bounties?room=${ROOM}`)).body.bounties[0];
    await internal('post', `/points/internal/shop/bounties/${id}/close`, { room: ROOM, host: 'alice', done: true }).expect(200);
    // A points boost from hangouts counts too.
    await internal('post', '/points/internal/support', { user: 'carol', channel: 'alice', points: 50 }).expect(200);
    expect((await internal('post', '/points/internal/support', { user: 'carol', channel: 'alice', points: 0 })).status).toBe(400);
    const sup = (await get('/channels/alice/supporters')).body;
    expect(sup.top).toEqual([{ user: 'fan', points: 12000 }, { user: 'bob', points: 500 }, { user: 'carol', points: 50 }]);
    expect(sup.badges).toEqual(['fan']);
    expect(sup.min).toBe(10000);
    const board = await get('/points/supporters').expect(200);
    expect(board.body.top[0]).toEqual({ user: 'fan', points: 12000, channels: 1 });
    expect((await get('/points/supporters?month=2001-01')).body).toEqual({ month: '2001-01', top: [] });
    expect((await get('/channels/alice/supporters?month=bad')).body.month).toBe(new Date().toISOString().slice(0, 7));
  });

  test('your orders: the last ones, by item, and one by id (only yours)', async () => {
    await shop('cosmetic', { id: 'color-gold' });
    const { body } = await shop('stickers', { channel: 'alice' });
    expect((await get('/points/shop/orders', 'fan')).body.orders.map((o) => o.item)).toEqual(['stickers', 'cosmetic']);
    expect((await get('/points/shop/orders?item=cosmetic', 'fan')).body.orders).toHaveLength(1);
    expect((await get(`/points/shop/orders/${body.order.id}`, 'fan')).body.order.item).toBe('stickers');
    expect((await get(`/points/shop/orders/${body.order.id}`, 'bob')).status).toBe(404);
    expect((await get(`/points/shop/orders/${'x'.repeat(200)}`, 'fan')).status).toBe(400);
    expect((await internal('get', `/points/internal/shop/orders/${body.order.id}`)).body.order.user).toBe('fan');
    expect((await internal('get', '/points/internal/shop/orders/none')).status).toBe(404);
  });
});

describe('content requests', () => {
  test('delivered and approved: the creator gets the points', async () => {
    const res = await shop('request', { creator: 'alice', text: 'A video about Hive witnesses', amount: 2000 });
    expect(res.status).toBe(201);
    const { id } = res.body.order;
    expect((await get('/points/requests?role=creator', 'alice')).body.requests[0]).toMatchObject({ id, from: 'fan', state: 'open' });
    expect((await get('/points/requests', 'fan')).body.requests).toHaveLength(1);
    expect((await get('/channels/alice/requests')).body.requests).toHaveLength(1);
    expect((await send('post', `/points/requests/${id}/approve`, 'fan')).status).toBe(409);
    expect((await send('post', `/points/requests/${id}/deliver`, 'bob', { permlink: 'abc' })).status).toBe(403);
    expect((await send('post', `/points/requests/${id}/deliver`, 'alice', { permlink: 'Bad Link' })).status).toBe(400);
    expect((await send('post', `/points/requests/${id}/deliver`, 'alice')).status).toBe(400);
    expect((await send('post', `/points/requests/${id}/fly`, 'alice')).status).toBe(404);
    await db().collection('embed-video').insertOne({ owner: 'alice', permlink: 'wv-asset', hive_permlink: 'witness-video', status: 'published', createdAt: new Date() });
    const d = await send('post', `/points/requests/${id}/deliver`, 'alice', { permlink: 'witness-video' });
    expect(d.body.request).toMatchObject({ state: 'delivered', permlink: 'witness-video' });
    expect((await send('post', `/points/requests/${id}/deliver`, 'alice', { permlink: 'again' })).status).toBe(409);
    expect((await send('post', `/points/requests/${id}/cancel`, 'fan')).status).toBe(409);
    expect((await send('post', `/points/requests/${id}/approve`, 'alice')).status).toBe(403);
    const ok = await send('post', `/points/requests/${id}/approve`, 'fan');
    expect(ok.body.request.state).toBe('done');
    expect(bal('alice')).toBe(102000);
    expect(bal('fan')).toBe(98000);
    expect((await send('post', `/points/requests/${id}/approve`, 'fan')).status).toBe(404);
  });

  test('declined or taken back: the points come back; not for yourself, not too few, not to nobody', async () => {
    expect((await shop('request', { creator: 'fan', text: 'x', amount: 2000 })).status).toBe(400);
    expect((await shop('request', { creator: 'alice', text: 'x', amount: 10 })).status).toBe(400);
    expect((await shop('request', { creator: 'alice', text: ' ', amount: 2000 })).status).toBe(400);
    expect((await shop('request', { creator: 'nobody', text: 'x', amount: 2000 })).status).toBe(404);
    const a = (await shop('request', { creator: 'alice', text: 'One', amount: 2000 })).body.order.id;
    const b = (await shop('request', { creator: 'alice', text: 'Two', amount: 3000 })).body.order.id;
    expect((await send('post', `/points/requests/${a}/decline`, 'fan')).status).toBe(403);
    expect((await send('post', `/points/requests/${b}/cancel`, 'alice')).status).toBe(403);
    await send('post', `/points/requests/${a}/decline`, 'alice').expect(200);
    await send('post', `/points/requests/${b}/cancel`, 'fan').expect(200);
    expect(bal('fan')).toBe(100000);
    expect((await get('/channels/alice/requests')).body.requests).toEqual([]);
  });

  test('time runs out: delivered pays the creator, never delivered comes back', async () => {
    const a = (await shop('request', { creator: 'alice', text: 'One', amount: 2000 })).body.order.id;
    const b = (await shop('request', { creator: 'bob', text: 'Two', amount: 3000 })).body.order.id;
    await db().collection('embed-video').insertOne({ owner: 'alice', permlink: 'one', status: 'published', createdAt: new Date() });
    await send('post', `/points/requests/${a}/deliver`, 'alice', { permlink: 'one' }).expect(200);
    await shopLib.sweepShop(Date.now() + 15 * DAY);
    expect(bal('alice')).toBe(102000);
    expect(bal('bob')).toBe(100000);
    expect(bal('fan')).toBe(98000);
    expect((await orders().findOne({ id: b })).status).toBe('refunded');
  });
});

describe('content requests: what is delivered has to be there', () => {
  const hive = require('../../utils/hive');
  const ask = async (creator = 'alice') => (await shop('request', { creator, text: 'A video please', amount: 2000 })).body.order.id;
  const deliver = (id, permlink, who = 'alice') => send('post', `/points/requests/${id}/deliver`, who, { permlink });
  const later = (ms = 1000) => new Date(Date.now() + ms);
  const video = (over = {}) => db().collection('embed-video').insertOne({
    owner: 'alice', permlink: 'asset-1', hive_permlink: 'my-video', status: 'published', createdAt: later(), ...over,
  });
  /** What the Hive node answers to the one get_content call. */
  const node = (answer) => jest.spyOn(hive, 'hiveRpcBatch').mockResolvedValue(answer);
  const onHive = (over = {}) => [{ id: 1, result: {
    author: 'alice', permlink: 'on-hive', parent_author: '', created: later(60000).toISOString().slice(0, 19), ...over,
  } }];
  const NO_SUCH_POST = [{ id: 1, error: { message: 'Post alice/x does not exist' } }];
  const stateOf = async (id) => (await orders().findOne({ id })).data.state;

  test('a published 3Speak upload of the creator, by its Hive or its own permlink: Hive is not asked', async () => {
    const chain = node([]);
    const a = await ask();
    await video();
    expect((await deliver(a, 'my-video')).body.request).toMatchObject({ state: 'delivered', permlink: 'my-video' });
    const b = await ask();
    await db().collection('embed-audio').insertOne({ owner: 'alice', permlink: 'aud-1', post_permlink: 'my-song', status: 'published', createdAt: later() });
    expect((await deliver(b, 'aud-1')).body.request).toMatchObject({ state: 'delivered', permlink: 'aud-1' });
    expect(chain).not.toHaveBeenCalled();
  });

  test('a top-level Hive post of the creator, made after the request', async () => {
    const chain = node(onHive());
    const id = await ask();
    expect((await deliver(id, 'on-hive')).body.request).toMatchObject({ state: 'delivered', permlink: 'on-hive' });
    expect(chain).toHaveBeenCalledWith([expect.objectContaining({ method: 'condenser_api.get_content', params: ['alice', 'on-hive'] })]);
  });

  test.each([
    ['no such post', 'on-hive', () => node(NO_SUCH_POST), 400, 'no_post'],
    ['a deleted post (an empty author)', 'on-hive', () => node(onHive({ author: '' })), 400, 'no_post'],
    ['a comment, not a post', 'on-hive', () => node(onHive({ parent_author: 'bob' })), 400, 'not_a_post'],
    ['a post older than the request', 'on-hive', () => node(onHive({ created: '2020-01-01T00:00:00' })), 409, 'too_old'],
    ['an upload made before the request', 'my-video', () => video({ createdAt: new Date(Date.now() - DAY) }), 409, 'too_old'],
    ['another account\'s upload', 'my-video', () => { node(NO_SUCH_POST); return video({ owner: 'bob' }); }, 400, 'no_post'],
    ['an upload not published yet', 'my-video', () => { node(NO_SUCH_POST); return video({ status: 'uploading' }); }, 400, 'no_post'],
    ['an upload posted on Hive by another account', 'my-video', () => { node(NO_SUCH_POST); return video({ hive_author: 'carol' }); }, 400, 'no_post'],
  ])('%s is refused, and the request stays open', async (_label, permlink, setUp, status, code) => {
    const id = await ask();
    await setUp();
    const res = await deliver(id, permlink);
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
    expect(await stateOf(id)).toBe('open');
    expect(await db().collection('points-request-deliveries').countDocuments()).toBe(0);
  });

  test('a Hive node that cannot answer delivers nothing and refuses nothing: 503, try again', async () => {
    const id = await ask();
    node([]);
    let res = await deliver(id, 'on-hive');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('unavailable');
    jest.spyOn(hive, 'hiveRpcBatch').mockRejectedValue(new Error('socket hang up'));
    expect((await deliver(id, 'on-hive')).status).toBe(503);
    node([{ id: 1, error: { message: 'Internal Error' } }]);
    expect((await deliver(id, 'on-hive')).status).toBe(503);
    expect(await stateOf(id)).toBe('open');
    node(onHive());
    res = await deliver(id, 'on-hive');
    expect(res.status).toBe(200);
    expect(await stateOf(id)).toBe('delivered');
  });

  test('one post pays one request, by either of its names; a refund frees it', async () => {
    node(NO_SUCH_POST);
    const [a, b] = [await ask(), await ask()];
    await video();
    await deliver(a, 'my-video').expect(200);
    for (const name of ['my-video', 'asset-1']) {
      const res = await deliver(b, name);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('used');
    }
    expect(await stateOf(b)).toBe('open');
    // Turned down after all: the asker gets the points back, and the post is free again.
    await send('post', `/points/requests/${a}/decline`, 'alice').expect(200);
    await deliver(b, 'asset-1').expect(200);
    expect(await stateOf(b)).toBe('delivered');
  });

  test('two requests given one post at the same moment: one is delivered', async () => {
    node(NO_SUCH_POST);
    const [a, b] = [await ask(), await ask()];
    await video();
    const res = await Promise.all([deliver(a, 'my-video'), deliver(b, 'my-video')]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([await stateOf(a), await stateOf(b)].sort()).toEqual(['delivered', 'open']);
  });

  test('a claim that never reached its request is free again after a while', async () => {
    node(NO_SUCH_POST);
    const [a, b] = [await ask(), await ask()];
    await video();
    // `a` claimed the post and stopped before it was marked delivered.
    await db().collection('points-request-deliveries').insertOne({ creator: 'alice', permlink: 'my-video', order: a, at: Date.now() });
    expect((await deliver(b, 'my-video')).status).toBe(409);
    await db().collection('points-request-deliveries').updateOne({ order: a }, { $set: { at: Date.now() - 5 * 60 * 1000 } });
    await deliver(b, 'my-video').expect(200);
    expect(await db().collection('points-request-deliveries').findOne({ permlink: 'my-video' })).toMatchObject({ order: b });
  });

  test('one request given two posts at the same moment: one is delivered, the other post stays free', async () => {
    node(NO_SUCH_POST);
    const [a, b] = [await ask(), await ask()];
    await video();
    await video({ permlink: 'asset-2', hive_permlink: 'second' });
    const res = await Promise.all([deliver(a, 'my-video'), deliver(a, 'second')]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await db().collection('points-request-deliveries').countDocuments()).toBe(1);
    const left = (await orders().findOne({ id: a })).data.permlink === 'my-video' ? 'second' : 'my-video';
    await deliver(b, left).expect(200);
  });

  test('a request\'s own claim left from an earlier try does not stand in its way', async () => {
    node(NO_SUCH_POST);
    const id = await ask();
    await video();
    await db().collection('points-request-deliveries').insertOne({ creator: 'alice', permlink: 'my-video', order: id, at: Date.now() });
    await deliver(id, 'asset-1').expect(200);
  });

  test('the database or a node that cannot say is never a yes or a no', async () => {
    const { checkDelivery, deliveryStillThere } = require('../../services/points/requestDelivery');
    const dbModule = require('../../utils/db');
    const since = Date.now();
    jest.spyOn(dbModule, 'getDb').mockReturnValue({ collection: () => ({ findOne: async () => { throw new Error('down'); } }) });
    await expect(checkDelivery({ creator: 'alice', permlink: 'p', since })).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect(await deliveryStillThere('alice', 'p')).toBeNull();
    // No database at all: only Hive can say.
    dbModule.getDb.mockReturnValue(null);
    node(onHive({ permlink: 'p' }));
    await expect(checkDelivery({ creator: 'alice', permlink: 'p', since })).resolves.toEqual({ key: 'p' });
    node(onHive({ created: 'not a date' }));
    await expect(checkDelivery({ creator: 'alice', permlink: 'p', since })).rejects.toMatchObject({ status: 503 });
    // Somebody else's post under that name is not the creator's.
    node(onHive({ author: 'bob' }));
    await expect(checkDelivery({ creator: 'alice', permlink: 'p', since })).rejects.toMatchObject({ status: 400, code: 'no_post' });
    expect(await deliveryStillThere('alice', 'p')).toBe(false);
    node([]);
    expect(await deliveryStillThere('alice', 'p')).toBeNull();
  });

  test('before the review week pays, the delivered post is checked again', async () => {
    node(onHive());
    const [kept, gone] = [await ask(), await ask()];
    await deliver(kept, 'on-hive').expect(200);
    node(onHive({ permlink: 'other' }));
    await deliver(gone, 'other').expect(200);
    // No node answers: nobody is paid or refunded, both wait for the next try.
    node([]);
    await shopLib.sweepShop(Date.now() + 8 * DAY);
    for (const id of [kept, gone]) {
      const o = await orders().findOne({ id });
      expect(o.status).toBe('held');
      expect(o.expiresAt).toBeGreaterThan(Date.now());
    }
    expect(bal('alice')).toBe(100000);
    // Answered: the post that is there pays, the one removed since comes back.
    jest.spyOn(hive, 'hiveRpcBatch').mockImplementation(async ([call]) => (call.params[1] === 'other' ? NO_SUCH_POST : onHive()));
    await shopLib.sweepShop(Date.now() + 9 * DAY);
    expect((await orders().findOne({ id: kept })).status).toBe('done');
    expect(await orders().findOne({ id: gone })).toMatchObject({ status: 'refunded', reason: 'What was delivered is no longer there.' });
    expect(bal('alice')).toBe(102000);
    expect(bal('fan')).toBe(98000);
  });
});

describe('checker items (in process)', () => {
  test('asks the item first: a refusal costs nothing', async () => {
    await db().collection('embed-users').insertOne({ username: 'fan', premium: true });
    const res = await shop('publishslot', { kind: 'video' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_needed');
    expect(bal('fan')).toBe(100000);
    expect(await db().collection('publish_slot_grants').countDocuments()).toBe(0);
  });

  test('books the grant under the order, with the item fields', async () => {
    const res = await shop('publishslot', { kind: 'short' });
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ status: 'done', result: { ok: true, kind: 'short' } });
    const grant = await db().collection('publish_slot_grants').findOne();
    expect(grant).toMatchObject({ owner: 'fan', kind: 'short', spendId: res.body.order.id });
    expect(bal('fan')).toBe(90000);
    expect((await shop('publishslot', { kind: 'reel' })).status).toBe(400);
  });

  test('a grant the item turns down gives the points back', async () => {
    jest.spyOn(publishSlot, 'grant').mockResolvedValue({ error: 'not_needed', message: 'No limit now.' });
    const res = await shop('publishslot', { kind: 'video' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'not_needed', message: 'No limit now. Your points are back.' });
    expect(bal('fan')).toBe(100000);
  });

  test('a database error is tried again, then refunds', async () => {
    const spy = jest.spyOn(publishSlot, 'grant').mockRejectedValueOnce(new Error('blip'));
    expect((await shop('publishslot', { kind: 'video' })).status).toBe(201);
    expect(spy).toHaveBeenCalledTimes(2);
    jest.spyOn(publishSlot, 'check').mockRejectedValue(new Error('db down'));
    expect((await shop('publishslot', { kind: 'video' })).status).toBe(503);
  });

  test('only your own Story or video; a malformed field is a 400', async () => {
    expect((await shop('story48', { author: 'alice', permlink: 's' })).status).toBe(403);
    expect((await shop('encode', { author: 'alice', permlink: 's' })).status).toBe(403);
    expect((await shop('encode', { author: 'fan', permlink: 'Bad Link' })).status).toBe(400);
    expect((await shop('storyfreeze', { day: 'yesterday' })).status).toBe(400);
    expect((await shop('premierefront', { owner: 'alice', permlink: 'no-premiere' })).body.code).toBe('not_a_premiere');
    expect(bal('fan')).toBe(100000);
  });
});

describe('home spotlight auction', () => {
  const NOW = Date.now();
  const video = (author, permlink) => db().collection('embed-video').insertOne({
    owner: author, permlink, hive_author: author, hive_permlink: permlink,
    status: 'published', short: false, listed_on_3speak: true, createdAt: new Date(NOW - DAY),
  });

  test('the top bid stays, lower ones come back, and the week start books the winner', async () => {
    await video('fan', 'v');
    await video('bob', 'w');
    expect((await shop('spotlight', { author: 'fan', permlink: 'v', bid: 100 })).status).toBe(409);
    expect((await shop('spotlight', { author: 'fan', permlink: 'Bad', bid: 30000 })).status).toBe(400);
    expect((await shop('spotlight', { author: 'fan', permlink: 'v', bid: 20000 })).status).toBe(201);
    expect((await shop('spotlight', { author: 'bob', permlink: 'w', bid: 20500 }, 'bob')).status).toBe(409);
    expect((await shop('spotlight', { author: 'bob', permlink: 'w', bid: 21000 }, 'bob')).status).toBe(201);
    expect(bal('fan')).toBe(100000);
    expect(bal('bob')).toBe(79000);
    const state = (await get('/points/spotlight', 'bob')).body;
    expect(state.top).toMatchObject({ bid: 21000, author: 'bob', permlink: 'w', mine: true });
    expect((await get('/points/spotlight')).body.top.mine).toBe(false);

    await shopLib.sweepShop(state.endsAt + 1000);
    const row = await db().collection('home_spotlight').findOne();
    expect(row).toMatchObject({ user: 'bob', author: 'bob', permlink: 'w', week: state.week, bid: 21000 });
    expect(bal('bob')).toBe(79000);
    expect((await get('/points/spotlight')).body.top).toBeNull();
  });

  test('a video that cannot be in the spotlight costs nothing; a winner turned down comes back', async () => {
    expect((await shop('spotlight', { author: 'fan', permlink: 'v', bid: 20000 })).body.code).toBe('ineligible');
    await video('fan', 'v');
    await shop('spotlight', { author: 'fan', permlink: 'v', bid: 20000 }).expect(201);
    const { endsAt } = (await get('/points/spotlight')).body;
    await db().collection('embed-video').updateMany({}, { $set: { status: 'deleted' } });
    await shopLib.sweepShop(endsAt + 1000);
    expect(bal('fan')).toBe(100000);
  });
});

describe('with the 3SP token', () => {
  beforeEach(() => {
    core.state.tokenOn = true;
    core.state.chainBalance = 50000;
  });

  test('a shop order burns first and happens once the burn is confirmed', async () => {
    const res = await shop('highlight', { room: ROOM, text: 'on chain' });
    expect(res.status).toBe(201);
    const { order } = res.body;
    expect(order).toMatchObject({ status: 'done', spendId: expect.stringMatching(/^sp-/) });
    expect(live.effects.some((a) => a.do === 'line' && a.line.text === 'on chain')).toBe(true);
    expect(core.state.ledger.some((r) => r.kind === 'spend' && r.user === 'fan' && r.delta === -500 && r.ref === 'shop:highlight:alice')).toBe(true);
    expect((await get(`/points/shop/orders/${order.id}`, 'fan')).body.order.status).toBe('done');
  });

  test('a burned order that cannot happen any more is refunded', async () => {
    live.fail = true;
    const res = await shop('readaloud', { room: ROOM, text: 'too late' });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/Your points are back\.$/);
    const order = await orders().findOne({ item: 'readaloud' });
    expect(order.status).toBe('refunded');
    expect(core.state.ledger.some((r) => r.kind === 'refund' && r.user === 'fan' && r.delta === 1000)).toBe(true);
  });

  test('a Pro buyer burns the Pro price; the burn a non-Pro buyer is asked for is the full price', async () => {
    await db().collection('embed-users').insertOne({ username: 'fan', premium: true });
    expect((await shop('cosmetic', { id: 'badge-star' })).status).toBe(201);
    expect((await shop('cosmetic', { id: 'badge-star' }, 'bob')).status).toBe(201);
    const [pro, full] = [...core.state.spends.values()];
    expect([pro.user, pro.amount, full.user, full.amount]).toEqual(['fan', 2400, 'bob', 3000]);
    core.state.pending = true;
    const waiting = await shop('cosmetic', { id: 'frame-gold' });
    expect(waiting.status).toBe(202);
    expect(waiting.body.price).toBe(3200);
  });

  test('a slow chain answers 202; the order happens when the burn is confirmed', async () => {
    core.state.pending = true;
    const res = await shop('cosmetic', { id: 'badge-star' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pending: true, spendId: expect.stringMatching(/^sp-/), orderId: expect.stringMatching(/^so-/) });
    expect((await orders().findOne({ id: res.body.orderId })).status).toBe('paying');
    expect(await core.confirmSpend(res.body.spendId)).toBe('ok');
    expect((await orders().findOne({ id: res.body.orderId })).status).toBe('done');
    expect(core.state.spends.get(res.body.spendId).result.order).toMatchObject({ item: 'cosmetic', status: 'done' });
  });

  test('too few points on chain: nothing stays open', async () => {
    core.state.chainBalance = 10;
    const res = await shop('cosmetic', { id: 'badge-star' });
    expect(res.status).toBe(400);
    expect((await orders().findOne({ item: 'cosmetic' })).status).toBe('refunded');
  });

  test('fast: asked for every order that is done at once, never for a held one', async () => {
    expect((await shop('cosmetic', { id: 'badge-star' })).status).toBe(201);
    expect((await shop('suggestpoll', { room: ROOM, question: 'Next game?', options: ['Chess', 'Go'] })).status).toBe(201);
    const [cosmetic, held] = [...core.state.spends.values()];
    expect(cosmetic.fast).toBe(true);
    expect(held.fast).toBeUndefined();
  });

  test('a fast cosmetic whose burn fails on chain after all: the order is reversed and it is no longer owned or worn', async () => {
    const res = await shop('cosmetic', { id: 'color-gold' });
    expect(res.status).toBe(201);
    await send('put', '/points/cosmetics', 'fan', { color: 'color-gold' }).expect(200);
    expect((await get('/points/cosmetics/worn')).body.worn.fan).toEqual({ color: 'color-gold' });
    await core.reverseSpend(res.body.order.spendId);
    expect((await orders().findOne({ id: res.body.order.id })).status).toBe('reversed');
    const pub = (await get('/users/fan/cosmetics')).body;
    expect(pub.owned).toEqual([]);
    expect(pub.equipped).toEqual({});
    expect((await get('/points/cosmetics/worn')).body.worn.fan).toBeUndefined();
    // Bought again later, it is owned again.
    expect((await shop('cosmetic', { id: 'color-gold' })).status).toBe(201);
  });

  test('reversed: the grant goes for a publish slot, a streak freeze, a longer audio upload and the stream minutes', async () => {
    const slot = await shop('publishslot', { kind: 'short' });
    await core.reverseSpend(slot.body.order.spendId);
    expect(await db().collection('publish_slot_grants').countDocuments()).toBe(0);

    const audio = await shop('audiolong');
    await core.reverseSpend(audio.body.order.spendId);
    expect(await db().collection('audio_length_grants').countDocuments({ user: 'fan' })).toBe(0);

    const now = Date.now();
    const day = (d) => new Date(now - d * DAY).toISOString().slice(0, 10);
    core.state.logins.set('fan', new Set([day(4), day(3), day(1)]));
    const freeze = await shop('streakfreeze', { day: day(2) });
    expect(freeze.status).toBe(201);
    await core.reverseSpend(freeze.body.order.spendId);
    const { missedDays } = require('../../services/points/shopAccount');
    expect(await missedDays('fan')).toContain(day(2));

    const minutes = await shop('minutes');
    expect(await streamExtraMs('fan')).toBe(EXTRA_MINUTES_MS);
    await core.reverseSpend(minutes.body.order.spendId);
    expect(await streamExtraMs('fan')).toBe(0);
  });

  test('reversed: what it counted for the supporters goes too; an order not done is left alone', async () => {
    const res = await shop('highlight', { room: ROOM, text: 'hey' });
    const { channelSupporters } = require('../../services/points/shopAccount');
    expect(await channelSupporters('alice')).toEqual([{ user: 'fan', points: 500 }]);
    await core.reverseSpend(res.body.order.spendId);
    expect(await channelSupporters('alice')).toEqual([{ user: 'fan', points: 0 }]);
    // Reversed once: a second reverse finds no done order.
    await core.state.undoers.get('shop')({ id: res.body.order.spendId, purpose: core.state.spends.get(res.body.order.spendId).purpose }, 'again');
    expect(await channelSupporters('alice')).toEqual([{ user: 'fan', points: 0 }]);
  });

  test('the completer finds no order: the spend is refunded', async () => {
    const complete = core.state.completers.get('shop');
    await expect(complete({ id: 'sp-x', purpose: { type: 'shop', order: 'so-none' } })).rejects.toThrow('That order is gone.');
    await expect(complete({ id: 'sp-x', purpose: { type: 'boost' } })).rejects.toThrow('Not a shop order.');
  });
});

describe('member discount', () => {
  beforeEach(async () => {
    await db().collection('channel-membership-settings').insertOne({ channel: 'alice', enabled: true, shopDiscountPct: 20, offers: [], perks: {} });
    await db().collection('channel-memberships').insertOne({ channel: 'alice', member: 'fan', active: true, since: new Date() });
  });

  test('members pay less for the channel fixed-price items; the order says how much less', async () => {
    const res = await shop('highlight', { room: ROOM, text: 'member' });
    expect(res.body.order).toMatchObject({ price: 400, fullPrice: 500, discountPct: 20 });
    expect(bal('fan')).toBe(99600);
    expect((await shop('highlight', { room: ROOM, text: 'not a member' }, 'bob')).body.order.price).toBe(500);
  });

  test('not on prices the buyer picks (bounties, requests)', async () => {
    const res = await shop('bounty', { room: ROOM, text: 'x', amount: 1000 });
    expect(res.body.order.price).toBe(1000);
    expect(res.body.order.discountPct).toBeUndefined();
  });
});

describe('internal routes', () => {
  test('need the internal secret and well-formed input', async () => {
    expect((await request(app).get(`/points/internal/shop/bounties?room=${ROOM}`)).status).toBe(401);
    expect((await request(app).get(`/points/internal/shop/bounties?room=${ROOM}`).set('x-points-internal', 'wrong')).status).toBe(401);
    expect((await internal('get', '/points/internal/shop/bounties?room=')).status).toBe(400);
    expect((await internal('get', '/points/internal/shop/poll-suggestions')).status).toBe(400);
    expect((await internal('get', '/points/internal/shop/rewards-queue?host=X')).status).toBe(400);
    expect((await internal('get', '/points/internal/stream-extra?user=')).status).toBe(400);
    expect((await internal('post', '/points/internal/shop/resolve', {})).status).toBe(400);
    expect((await internal('post', '/points/internal/shop/resolve', { id: 'so-1' })).status).toBe(400);
    expect((await internal('post', '/points/internal/shop/resolve', { id: 'so-1', done: true })).status).toBe(404);
    const held = await shop('suggestpoll', { room: ROOM, question: 'Q', options: ['A', 'B'] });
    expect((await internal('post', '/points/internal/shop/resolve', { id: held.body.order.id, done: true, payTo: 'Not An Account' })).status).toBe(400);
    const paid = await internal('post', '/points/internal/shop/resolve', { id: held.body.order.id, done: true, payTo: 'alice' }).expect(200);
    expect(paid.body.order.paidTo).toBe('alice');
    expect(bal('alice')).toBe(102000);
  });

  test('a resolve that loses the race to the sweep is a 404', async () => {
    const held = await shop('suggestpoll', { room: ROOM, question: 'Q', options: ['A', 'B'] });
    jest.spyOn(shopLib.shopStores().orders, 'update').mockResolvedValueOnce(null);
    expect((await internal('post', '/points/internal/shop/resolve', { id: held.body.order.id, refund: true })).status).toBe(404);
  });

  test('404 without the secret configured, or while points are off', async () => {
    delete process.env.POINTS_INTERNAL_SECRET;
    expect((await request(app).get(`/points/internal/shop/bounties?room=${ROOM}`)).status).toBe(404);
    process.env.POINTS_INTERNAL_SECRET = 'test-points-internal';
    process.env.POINTS_ENABLED = 'false';
    expect((await internal('get', `/points/internal/shop/bounties?room=${ROOM}`)).status).toBe(404);
    process.env.POINTS_ENABLED = 'true';
  });
});
