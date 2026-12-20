/**
 * The error paths of the Pro perks that proGift.test.js and proBonus.test.js do
 * not reach: the Pro gift without a database or on a read replica, its indexes
 * that cannot be made, a grant that finds no row to switch on and a slot that
 * cannot be given back, an unexpected error in its route, and the ledger row of
 * a Pro award that cannot be written. services/proGift.js reads getDb and
 * ENABLE_MONGO_WRITES once when it loads, so those cases load it fresh
 * (jest.isolateModulesAsync), where utils/db never connected.
 */
process.env.POINTS_ENABLED = 'true';

jest.mock('../../utils/pointsAuth', () => require('./_fakeCore').auth);
jest.mock('../../services/points/awards', () => ({ awardPoints: jest.fn() }));
jest.mock('../../services/points/quests', () => ({ noteLiveWatch: jest.fn(async () => {}) }));

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { pinClock, NOW } = require('../routes-misc/_fixtures');
const core = require('./_fakeCore');
const gift = require('../../services/proGift');
const users = require('../../services/points/users');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/proGift')]);

const PRO = { username: 'fan', premium: true, premium_source: 'subs', premium_expires_at: null, testing_started: null };
const Collection = () => require('mongodb').Collection.prototype;
const gifts = () => db().collection('pro_gifts');
const makePro = (username) => db().collection('embed-users').insertOne({ username, premium: true, premium_source: 'subs' });
const give = (to, who = 'fan') => request(app).post('/points/pro/gift').set('x-test-user', who).send({ to });

beforeEach(() => {
  pinClock();
  core.reset();
  gift.resetProGift();
  gift.setGiftAccountCheck(async () => true);
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env.ENABLE_MONGO_WRITES;
});
afterAll(() => gift.setGiftAccountCheck(null));

describe('the Pro gift without its database', () => {
  test('no database behind a giver who is Pro: reading and giving are 503 unavailable', async () => {
    await jest.isolateModulesAsync(async () => {
      const u = require('../../services/points/users');
      jest.spyOn(u, 'getPremiumStatus').mockResolvedValue(PRO);
      const g = require('../../services/proGift');
      g.setGiftAccountCheck(async () => true);
      await expect(g.giftState('fan', NOW.getTime())).rejects.toMatchObject({ status: 503, code: 'unavailable' });
      await expect(g.giveProDay('fan', 'bob', NOW.getTime())).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    });
  });

  test('a read replica (ENABLE_MONGO_WRITES=false): giving is 503 before anything is read or written', async () => {
    process.env.ENABLE_MONGO_WRITES = 'false';
    await jest.isolateModulesAsync(async () => {
      const u = require('../../services/points/users');
      const asked = jest.spyOn(u, 'getPremiumStatus');
      const g = require('../../services/proGift');
      await expect(g.giveProDay('fan', 'bob', NOW.getTime())).rejects.toMatchObject({ status: 503, code: 'unavailable' });
      expect(asked).not.toHaveBeenCalled();
    });
    expect(await gifts().countDocuments()).toBe(0);
  });
});

describe('the Pro gift when a write goes wrong', () => {
  test('its indexes cannot be made (a read replica, or one that exists differently): the gift still goes through', async () => {
    await makePro('fan');
    const made = jest.spyOn(Collection(), 'createIndex').mockRejectedValue(new Error('not primary'));
    expect((await give('bob')).status).toBe(201);
    // Other modules on the way make their own; the gift's three are on pro_gifts.
    expect(made.mock.contexts.filter((c) => c.collectionName === 'pro_gifts')).toHaveLength(3);
    expect(await gifts().countDocuments()).toBe(1);
  });

  test('the grant finds no row to switch on, twice: 409 already_pro; a slot that cannot be given back stays taken', async () => {
    await makePro('fan');
    // Neither the "not Pro" update nor the new row lands, on both attempts.
    const updates = jest.spyOn(Collection(), 'updateOne')
      .mockResolvedValue({ acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null });
    jest.spyOn(Collection(), 'deleteOne').mockRejectedValueOnce(new Error('down'));
    const res = await give('bob');
    expect([res.status, res.body.code]).toEqual([409, 'already_pro']);
    expect(updates).toHaveBeenCalledTimes(4);
    expect(await db().collection('embed-users').findOne({ username: 'bob' })).toBeNull();
    expect(await gifts().countDocuments({ giver: 'fan', to: 'bob' })).toBe(1);
  });

  test('an unexpected error is not turned into a gift answer: the route answers 500', async () => {
    await makePro('fan');
    jest.spyOn(users, 'isProNow').mockImplementation(() => { throw new Error('boom'); });
    const res = await request(app).get('/points/pro/gift').set('x-test-user', 'fan');
    expect(res.status).toBe(500);
    expect(res.body.code).toBeUndefined();
    expect((await give('bob')).status).toBe(500);
    expect(await gifts().countDocuments()).toBe(0);
  });
});

describe('a Pro award whose ledger row cannot be written', () => {
  const { freshPoints, resetAll } = require('./fakes');
  const pro = require('../../services/points/pro');
  const { applyPointsNow } = require('../../services/points/points');

  afterAll(() => { pro.setPointsProCheck(null); resetAll(); });

  test('the points still move with the bonus; the lost row is not an error', async () => {
    const { ledger } = freshPoints({ token: false });
    pro.setPointsProCheck((list) => list.filter((u) => u.startsWith('pro')));
    jest.spyOn(ledger, 'insert').mockRejectedValueOnce(new Error('down'));
    const applied = await applyPointsNow(new Map([['pro1', 100], ['fan', 100]]), 'login', undefined, NOW.getTime());
    expect([...applied]).toEqual([['pro1', 125], ['fan', 100]]);
    expect(ledger.rows).toEqual([]);
  });
});
