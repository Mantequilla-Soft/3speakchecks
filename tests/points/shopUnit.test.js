/**
 * The points shop's edges: the HTTP calls to the hangouts room side (a local stub
 * plays hangouts), the memory stores, and the checks a route never reaches.
 */
process.env.POINTS_ENABLED = 'true';

jest.mock('../../services/points/points', () => require('./_fakeCore').points, { virtual: true });
jest.mock('../../services/points/ledger', () => require('./_fakeCore').ledger, { virtual: true });
jest.mock('../../services/points/token', () => require('./_fakeCore').token, { virtual: true });
jest.mock('../../services/points/magi', () => require('./_fakeCore').magi, { virtual: true });
jest.mock('../../services/points/awards', () => require('./_fakeCore').awards, { virtual: true });

const testDb = require('../helpers/db');
const { startStub } = require('../routes-misc/_fixtures');
const core = require('./_fakeCore');

const db = testDb.use();
const shop = require('../../services/points/shopItems');
const live = require('../../services/points/shopLive');
const account = require('../../services/points/shopAccount');
const { checkerCheck, checkerGrant } = require('../../services/points/shopChecker');

const ROOM = 'alice-abc1234';

beforeEach(() => {
  core.reset();
  core.state.balances.set('fan', 100000);
});

describe('the hangouts room side over HTTP', () => {
  let hangouts;
  const rooms = new Map();
  let effectStatus = 200;
  beforeAll(async () => {
    hangouts = await startStub((app) => {
      app.get('/points-live/rooms/:name', (req, res) => {
        if (req.get('x-points-internal') !== 'test-internal') return res.status(401).json({});
        if (req.params.name === 'broken-room') return res.status(500).json({});
        const r = rooms.get(req.params.name);
        return r ? res.json(r) : res.status(404).json({ message: 'Not live' });
      });
      app.post('/points-live/effect', (_req, res) => res.status(effectStatus).json({ ok: effectStatus < 300 }));
    });
  });
  afterAll(() => hangouts.close());
  beforeEach(() => {
    process.env.POINTS_LIVE_URL = `${hangouts.url}/`;
    process.env.POINTS_INTERNAL_SECRET = 'test-internal';
    live.setLiveHooks(null);
    rooms.set(ROOM, { host: 'alice' });
    effectStatus = 200;
    hangouts.seen.length = 0;
  });
  afterEach(() => {
    delete process.env.POINTS_LIVE_URL;
    delete process.env.POINTS_INTERNAL_SECRET;
  });

  test('a live room is asked for its host; the effects are posted in order, with the secret', async () => {
    expect(live.liveEnabled()).toBe(true);
    const { order } = await shop.buy('fan', 'highlight', { room: ROOM, text: 'hello' });
    expect(order.status).toBe('done');
    const post = hangouts.seen.find((s) => s.method === 'POST');
    expect(post.headers['x-points-internal']).toBe('test-internal');
    expect(post.body.actions.map((a) => a.do)).toEqual(['line', 'pin']);
    expect(hangouts.seen[0]).toMatchObject({ method: 'GET', url: `/points-live/rooms/${ROOM}` });
  });

  test('not live, or hangouts failing: nothing is paid', async () => {
    await expect(shop.buy('fan', 'highlight', { room: 'nobody-live', text: 'x' })).rejects.toMatchObject({ status: 404, code: 'not_live' });
    await expect(shop.buy('fan', 'highlight', { room: 'broken-room', text: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(core.bal('fan')).toBe(100000);
  });

  test('a required effect hangouts could not play refunds the order', async () => {
    effectStatus = 503;
    await expect(shop.buy('fan', 'readaloud', { room: ROOM, text: 'x' })).rejects.toMatchObject({ status: 503 });
    expect(core.bal('fan')).toBe(100000);
  });

  test('off without the URL or the secret', () => {
    delete process.env.POINTS_INTERNAL_SECRET;
    expect(live.liveEnabled()).toBe(false);
    expect(shop.shopCatalog().highlight.enabled).toBe(false);
  });
});

describe('memory stores', () => {
  afterEach(() => {
    shop.setShopStores(null);
    live.setLiveShopStores(null);
    account.setAccountShopStores(null);
  });

  test('the shop runs on memory stores as on Mongo', async () => {
    shop.setShopStores(shop.memoryShopStores());
    live.setLiveShopStores(live.memoryLiveShopStores());
    account.setAccountShopStores(account.memoryAccountShopStores());
    const { order } = await shop.buy('fan', 'minutes', {});
    expect(order.status).toBe('done');
    expect(await live.streamExtraMs('fan')).toBe(live.EXTRA_MINUTES_MS);
    await shop.buy('fan', 'cosmetic', { id: 'color-gold' });
    expect((await account.cosmeticsOf('fan')).owned).toEqual(['color-gold']);
    expect(await db().collection('points-shop-orders').countDocuments()).toBe(0);
  });

  test('a store that fails reads as no extra minutes', async () => {
    live.setLiveShopStores({ ...live.memoryLiveShopStores(), extra: { findOne: async () => { throw new Error('down'); } } });
    expect(await live.streamExtraMs('fan')).toBe(0);
  });
});

describe('edges of buying', () => {
  test('an item that costs nothing, or that is gone when its burn is confirmed', async () => {
    shop.registerShopItem({ id: 'freebie', quote: () => ({ enabled: true }), prepare: async () => ({ price: 0, ref: 'shop:freebie:x' }), fulfil: async () => null });
    expect(shop.shopItem('freebie').id).toBe('freebie');
    await expect(shop.buy('fan', 'freebie', {})).rejects.toMatchObject({ status: 400, message: 'That costs nothing.' });
    await db().collection('points-shop-orders').insertOne({ id: 'so-gone', user: 'fan', item: 'nolonger', price: 5, ref: 'x', data: {}, status: 'paying' });
    await expect(core.state.completers.get('shop')({ id: 'sp-1', purpose: { type: 'shop', order: 'so-gone' } }))
      .rejects.toMatchObject({ status: 409, code: 'gone' });
  });

  test('an item that throws something else: 503, the points back', async () => {
    shop.registerShopItem({ id: 'flaky', quote: () => ({ enabled: true }), prepare: async () => ({ price: 10, ref: 'shop:flaky:x' }), fulfil: async () => { throw 'nope'; } });
    await expect(shop.buy('fan', 'flaky', {})).rejects.toMatchObject({ status: 503, message: 'It could not happen. Your points are back.' });
    expect(core.bal('fan')).toBe(100000);
    expect((await db().collection('points-shop-orders').findOne({ item: 'flaky' })).reason).toBe('failed');
  });

  test('support is not counted for your own channel, nothing, or no channel', async () => {
    await shop.recordSupport('fan', 'fan', 10);
    await shop.recordSupport('fan', 'alice', 0);
    await shop.recordSupport('fan', undefined, 10);
    expect(await db().collection('points-support').countDocuments()).toBe(0);
  });

  test('resolving an order that is not held does nothing', async () => {
    expect(await shop.resolveOrder('so-none', { done: true })).toBeNull();
    expect(await shop.orderFor('fan', 'so-none')).toBeNull();
  });

  test('a Pro check that fails, and a pass that cannot be switched on', async () => {
    const users = require('../../utils/db').getDb().collection('embed-users');
    const proto = Object.getPrototypeOf(users);
    jest.spyOn(proto, 'findOne').mockRejectedValueOnce(new Error('down'));
    await expect(shop.buy('fan', 'proday', {})).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    // The order is written, then the embed-users row cannot be.
    const insertOne = proto.insertOne;
    jest.spyOn(proto, 'insertOne')
      .mockImplementationOnce(function passThrough(...args) { return insertOne.apply(this, args); })
      .mockRejectedValueOnce(new Error('down'));
    await expect(shop.buy('fan', 'proday', {})).rejects.toMatchObject({ status: 503, message: 'Pro could not be switched on. Your points are back.' });
    expect(core.bal('fan')).toBe(100000);
  });
});

describe('the in-process grants', () => {
  test('an item the checker does not know is unavailable; a bad field is a 400', async () => {
    await expect(checkerCheck('nothing', 'fan', {})).rejects.toMatchObject({ status: 503 });
    await expect(checkerCheck('publishslot', 'fan', { kind: 'reel' })).rejects.toMatchObject({ status: 400, code: 'invalid' });
    await expect(checkerGrant('publishslot', { spendId: 's1', user: 'fan', kind: 'reel' })).rejects.toMatchObject({ status: 400 });
  });

  test('a spend id is granted once', async () => {
    const one = await checkerGrant('publishslot', { spendId: 's1', user: 'fan', kind: 'video' });
    expect(one).toMatchObject({ ok: true, kind: 'video' });
    expect(await checkerGrant('publishslot', { spendId: 's1', user: 'fan', kind: 'video' })).toEqual({ ok: true, already: true });
  });

  test('without a database: unavailable', async () => {
    require('../../services/points/shopChecker').setShopCheckerRetryDelays([]);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    await expect(checkerCheck('publishslot', 'fan', { kind: 'video' })).rejects.toMatchObject({ status: 503 });
    await expect(checkerGrant('publishslot', { spendId: 's2', user: 'fan', kind: 'video' })).rejects.toMatchObject({ status: 503 });
  });

  test('your own Story and video pass the field checks; the item has the last word', async () => {
    await expect(shop.buy('fan', 'story48', { author: 'fan', permlink: 'my-story' })).rejects.toMatchObject({ status: 409 });
    await expect(shop.buy('fan', 'encode', { author: 'fan', permlink: 'my-video' })).rejects.toMatchObject({ status: 409 });
    expect(core.bal('fan')).toBe(100000);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const { order } = await shop.buy('fan', 'storyfreeze', { day: yesterday });
    expect(order).toMatchObject({ status: 'done', result: { ok: true, day: yesterday } });
    expect(core.bal('fan')).toBe(99000);
  });
});
