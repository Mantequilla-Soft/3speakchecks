/**
 * Gift a Pro day pass (services/proGift.js, routes/proGift.js): a paying Pro
 * member gives one 24 h pass a UTC month to an account that is not Pro. Real
 * embed-users, contentcreators and pro_gifts on the test database; the session
 * check is ./_fakeCore.js (`x-test-user`) and the Hive account lookup is swapped.
 */
process.env.POINTS_ENABLED = 'true';

jest.mock('../../utils/pointsAuth', () => require('./_fakeCore').auth);

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { pinClock, NOW } = require('../routes-misc/_fixtures');
const core = require('./_fakeCore');
const gift = require('../../services/proGift');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/proGift')]);

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
// NOW is 2026-11-01 12:00 UTC: the next month starts on 2026-12-01.
const DECEMBER = Date.UTC(2026, 11, 1);
const hive = { accounts: new Set(['fan', 'alice', 'bob', 'carol', 'dave', 'erin']), down: false };

const users = () => db().collection('embed-users');
const gifts = () => db().collection('pro_gifts');
const state = (who = 'fan') => request(app).get('/points/pro/gift').set('x-test-user', who);
const give = (to, who = 'fan') => request(app).post('/points/pro/gift').set('x-test-user', who).send({ to });
const makePro = (username, fields = {}) => users().insertOne({ username, premium: true, premium_source: 'subs', ...fields });

beforeEach(() => {
  pinClock();
  core.reset();
  gift.resetProGift();
  hive.down = false;
  gift.setGiftAccountCheck(async (name) => (hive.down ? null : hive.accounts.has(name)));
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env.PRO_GIFTS_PER_MONTH;
  delete process.env.PRO_GIFT_HOURS;
});
afterAll(() => gift.setGiftAccountCheck(null));

describe('GET /points/pro/gift', () => {
  test('needs a user; not Pro: not_pro', async () => {
    expect((await request(app).get('/points/pro/gift')).status).toBe(401);
    const res = await state().expect(200);
    expect(res.body).toEqual({ canGift: false, reason: 'not_pro', nextAt: null, last: null });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('a subscription, a one-time pass or Pro by hand can gift; a trial, a points pass or a gift cannot', async () => {
    await makePro('fan');
    await makePro('alice', { premium_expires_at: new Date(NOW.getTime() + DAY) });
    await users().insertOne({ username: 'bob', premium: true });
    for (const who of ['fan', 'alice', 'bob']) {
      expect([who, (await state(who)).body]).toEqual([who, { canGift: true, reason: null, nextAt: null, last: null }]);
    }
    for (const source of ['testing', 'points', 'gift']) {
      await users().deleteMany({ username: 'carol' });
      await makePro('carol', { premium_source: source, premium_expires_at: new Date(NOW.getTime() + HOUR) });
      expect([source, (await state('carol')).body.reason]).toEqual([source, 'not_subscriber']);
    }
    // A one-time pass that ran out a moment ago (the sync has not switched it off yet).
    await users().updateOne({ username: 'alice' }, { $set: { premium_expires_at: new Date(NOW.getTime() - 1000) } });
    expect((await state('alice')).body.reason).toBe('not_pro');
  });

  test('the database does not answer: 503', async () => {
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    const res = await state();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('unavailable');
  });
});

describe('POST /points/pro/gift', () => {
  test('a Pro day for the receiver: 201 { to, expiresAt }, the row and the record; then used until next month', async () => {
    await makePro('fan');
    const res = await give('@Bob');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ to: 'bob', expiresAt: NOW.getTime() + DAY });
    expect(await users().findOne({ username: 'bob' }, { projection: { _id: 0 } })).toEqual({
      username: 'bob', banned: false, premium: true, premium_source: 'gift', premium_expires_at: new Date(NOW.getTime() + DAY),
      premium_gift_from: 'fan', premium_synced_at: NOW,
    });
    expect(await gifts().find({}, { projection: { _id: 0 } }).toArray()).toEqual([
      { giver: 'fan', to: 'bob', month: '2026-11', slot: 1, at: NOW, expiresAt: new Date(NOW.getTime() + DAY) },
    ]);

    expect((await state()).body).toEqual({ canGift: false, reason: 'used', nextAt: DECEMBER, last: { to: 'bob', at: NOW.getTime() } });
    const again = await give('carol');
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'used', nextAt: DECEMBER });
    expect(await users().findOne({ username: 'carol' })).toBeNull();

    // A new UTC month: one more.
    jest.setSystemTime(new Date(DECEMBER));
    expect((await state()).body).toEqual({ canGift: true, reason: null, nextAt: null, last: { to: 'bob', at: NOW.getTime() } });
    expect((await give('carol')).status).toBe(201);
  });

  test('an existing row that is not Pro, or whose pass ran out unswept, gets the day', async () => {
    await makePro('fan');
    await users().insertOne({ username: 'bob', premium: false, banned: false, uploadLimit: 5 });
    expect((await give('bob')).status).toBe(201);
    expect(await users().findOne({ username: 'bob' })).toMatchObject({ premium: true, premium_source: 'gift', uploadLimit: 5 });
    expect(await users().countDocuments({ username: 'bob' })).toBe(1);

    jest.setSystemTime(new Date(DECEMBER));
    await makePro('carol', { premium_source: 'points', premium_expires_at: new Date(DECEMBER - 1000) });
    expect((await give('carol')).status).toBe(201);
    expect(await users().findOne({ username: 'carol' })).toMatchObject({ premium_source: 'gift', premium_expires_at: new Date(DECEMBER + DAY) });
  });

  test('the giver: not Pro 403 not_pro, a trial or pass 403 not_subscriber, banned 403', async () => {
    expect((await give('bob')).body.code).toBe('not_pro');
    await makePro('fan', { premium_source: 'testing', premium_expires_at: new Date(NOW.getTime() + HOUR) });
    const res = await give('bob');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('not_subscriber');
    await users().updateOne({ username: 'fan' }, { $set: { premium_source: 'subs' } });
    core.state.banned.add('fan');
    expect((await give('bob')).status).toBe(403);
    expect(await gifts().countDocuments()).toBe(0);
  });

  test('the receiver: invalid, self, no account, Hive down, banned, Pro already', async () => {
    await makePro('fan');
    for (const to of [undefined, '', 'No Way', 'a', 42, 'x'.repeat(17)]) {
      const res = await give(to);
      expect([to, res.status, res.body.code]).toEqual([to, 400, 'invalid']);
    }
    expect((await give('FAN')).body).toMatchObject({ code: 'self' });
    expect((await give('nobody')).status).toBe(404);
    expect((await give('nobody')).body.code).toBe('no_account');
    hive.down = true;
    expect((await give('bob')).status).toBe(503);
    hive.down = false;

    await users().insertOne({ username: 'bob', banned: true });
    await db().collection('contentcreators').insertOne({ username: 'carol', banned: true });
    for (const to of ['bob', 'carol']) expect([to, (await give(to)).body.code]).toEqual([to, 'banned']);

    await makePro('dave');
    await makePro('erin', { premium_source: 'points', premium_expires_at: new Date(NOW.getTime() + HOUR) });
    for (const to of ['dave', 'erin']) {
      const res = await give(to);
      expect([to, res.status, res.body.code]).toEqual([to, 409, 'already_pro']);
    }
    // Nothing was given: the month's gift is still there.
    expect(await gifts().countDocuments()).toBe(0);
    expect((await state()).body.canGift).toBe(true);
  });

  test('two gifts at once: one is given, the other is used', async () => {
    await makePro('fan');
    const [a, b] = await Promise.all([give('bob'), give('carol')]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((a.status === 409 ? a : b).body.code).toBe('used');
    expect(await gifts().countDocuments()).toBe(1);
    expect(await users().countDocuments({ premium_source: 'gift' })).toBe(1);
  });

  test('the receiver turns Pro between the check and the grant: 409 already_pro, the gift is not used up', async () => {
    await makePro('fan');
    await users().insertOne({ username: 'bob', premium: false });
    const real = require('mongodb').Collection.prototype.updateOne;
    jest.spyOn(require('mongodb').Collection.prototype, 'updateOne').mockImplementationOnce(async function raced(...args) {
      await real.call(users(), { username: 'bob' }, { $set: { premium: true, premium_source: 'subs' } });
      return real.apply(this, args);
    });
    const res = await give('bob');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_pro');
    expect(await users().findOne({ username: 'bob' })).toMatchObject({ premium_source: 'subs' });
    expect(await gifts().countDocuments()).toBe(0);
    expect((await state()).body.canGift).toBe(true);
  });

  test('a grant that fails gives the gift back: 503', async () => {
    await makePro('fan');
    jest.spyOn(require('mongodb').Collection.prototype, 'updateOne').mockRejectedValueOnce(new Error('down'));
    expect((await give('bob')).status).toBe(503);
    expect(await gifts().countDocuments()).toBe(0);
  });

  test('PRO_GIFTS_PER_MONTH and PRO_GIFT_HOURS: two a month of 48 h; 0 = the routes are off', async () => {
    await makePro('fan');
    process.env.PRO_GIFTS_PER_MONTH = '2';
    process.env.PRO_GIFT_HOURS = '48';
    expect((await give('bob')).body.expiresAt).toBe(NOW.getTime() + 2 * DAY);
    expect((await give('carol')).status).toBe(201);
    expect((await give('dave')).body.code).toBe('used');
    expect((await gifts().find({}, { sort: { slot: 1 } }).toArray()).map((g) => [g.to, g.slot])).toEqual([['bob', 1], ['carol', 2]]);
    process.env.PRO_GIFTS_PER_MONTH = '0';
    for (const res of [await state(), await give('dave')]) expect([res.status, res.body.code]).toEqual([404, 'off']);
  });

  test('404 while points are off', async () => {
    process.env.POINTS_ENABLED = 'false';
    expect((await state()).status).toBe(404);
    expect((await give('bob')).status).toBe(404);
    process.env.POINTS_ENABLED = 'true';
  });
});

describe('when the database or Hive fails', () => {
  const Collection = () => require('mongodb').Collection.prototype;

  test('GET: the month\'s count cannot be read: 503 unavailable', async () => {
    await makePro('fan');
    jest.spyOn(Collection(), 'countDocuments').mockRejectedValueOnce(new Error('down'));
    const res = await state();
    expect([res.status, res.body.code]).toEqual([503, 'unavailable']);
  });

  test('POST: the checks cannot be read: 503, nothing given', async () => {
    await makePro('fan');
    jest.spyOn(Collection(), 'countDocuments').mockRejectedValueOnce(new Error('down'));
    const res = await give('bob');
    expect([res.status, res.body.code]).toEqual([503, 'unavailable']);
    expect(await gifts().countDocuments()).toBe(0);
  });

  test('POST: the Hive lookup throws: 503, nothing given', async () => {
    await makePro('fan');
    gift.setGiftAccountCheck(async () => { throw new Error('node down'); });
    const res = await give('bob');
    expect([res.status, res.body.code]).toEqual([503, 'unavailable']);
    expect(await gifts().countDocuments()).toBe(0);
  });

  test('POST: the record cannot be written (not a duplicate): 503, the receiver stays as they were', async () => {
    await makePro('fan');
    jest.spyOn(Collection(), 'insertOne').mockRejectedValueOnce(Object.assign(new Error('down'), { code: 6 }));
    const res = await give('bob');
    expect([res.status, res.body.code]).toEqual([503, 'unavailable']);
    expect(await users().findOne({ username: 'bob' })).toBeNull();
  });

  test('the bell has nothing while gifts are off', async () => {
    await makePro('fan');
    await give('bob').expect(201);
    process.env.PRO_GIFTS_PER_MONTH = '0';
    expect(await gift.giftSource({ user: 'bob', now: Date.now() })).toEqual([]);
  });
});

describe('the receiver\'s bell', () => {
  test('"@giver gave you a 3Speak Pro day" for 14 days, registered with routes/notify.js', async () => {
    await makePro('fan');
    await give('bob').expect(201);
    expect(require('../../routes/notify').SOURCES).toContain(gift.giftSource);
    const [item, ...rest] = await gift.giftSource({ user: 'bob', now: Date.now() });
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      type: 'pro_gift', actor: 'fan', title: '@fan gave you a 3Speak Pro day', url: '/wallet', thumbnail: null,
      at: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    expect(item.id).toMatch(/^pro-gift:/);
    expect(await gift.giftSource({ user: 'fan', now: Date.now() })).toEqual([]);
    expect(await gift.giftSource({ user: 'bob', now: Date.now() + 15 * DAY })).toEqual([]);
  });
});

describe('the real Hive lookup', () => {
  test('asks condenser_api.get_accounts; no answer is unavailable', async () => {
    await makePro('fan');
    gift.setGiftAccountCheck(null);
    const hiveUtil = require('../../utils/hive');
    const spy = jest.spyOn(hiveUtil, 'hiveRpcCall').mockResolvedValueOnce([{ name: 'bob' }]).mockResolvedValueOnce([]).mockResolvedValueOnce(null);
    expect((await give('bob')).status).toBe(201);
    jest.setSystemTime(new Date(DECEMBER));
    expect((await give('carol')).body.code).toBe('no_account');
    expect((await give('carol')).status).toBe(503);
    expect(spy).toHaveBeenCalledWith('condenser_api.get_accounts', [['bob']]);
  });
});
