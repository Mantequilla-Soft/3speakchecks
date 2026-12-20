/**
 * The error paths of the free Pro promotion that pointsPromote.test.js does not
 * reach: the database going away between the checks and the booking, a read
 * replica, an unexpected error in the route, and bookFreePromotion
 * (utils/promoteCredit.js) on its own: its not found / not promotable / too
 * long answers, the race lost at the insert itself and a write error that is
 * not a duplicate. Same set-up as pointsPromote.test.js: the points core is
 * ./_fakeCore.js, the eligibility and the booking are real on the test database.
 */
process.env.POINTS_ENABLED = 'true';

jest.mock('../../services/points/points', () => require('./_fakeCore').points);
jest.mock('../../services/points/token', () => require('./_fakeCore').token);
jest.mock('../../services/points/http', () => require('./_fakeCore').http);
jest.mock('../../utils/pointsAuth', () => require('./_fakeCore').auth);

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { pinClock, NOW } = require('../routes-misc/_fixtures');
const hiddenCreators = require('../../utils/hiddenCreators');
const core = require('./_fakeCore');
const dbModule = require('../../utils/db');
const users = require('../../services/points/users');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/pointsPromote')]);
const P = require('../../services/points/promote');
const credit = require('../../utils/promoteCredit');

const DAY = 86400000;
const WEEK = 7 * DAY;
const PRO = { username: 'fan', premium: true, premium_source: 'subs', premium_expires_at: null, testing_started: null };
const input = { user: 'fan', author: 'alice', permlink: 'my-video-1', days: 1 };
const Collection = () => require('mongodb').Collection.prototype;
const videos = () => db().collection('embed-video');
const payments = () => db().collection('promotion_payments');

beforeEach(async () => {
  pinClock();
  core.reset();
  await hiddenCreators.refresh(db());
  await videos().insertOne({
    owner: 'alice', permlink: 'vid', hive_author: 'alice', hive_permlink: 'my-video-1',
    status: 'published', short: false, listed_on_3speak: true, createdAt: new Date(NOW.getTime() - DAY),
  });
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env.ENABLE_MONGO_WRITES;
});

describe('the free promotion when the database goes away', () => {
  test('after the Pro check, before the last free one is read: 503 unavailable', async () => {
    jest.spyOn(users, 'getPremiumStatus').mockResolvedValue(PRO);
    jest.spyOn(dbModule, 'getDb').mockReturnValue(undefined);
    await expect(P.freePromoteState('fan')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await expect(P.promoteFree(input)).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });

  test('after the video was found promotable, before the booking: 503 unavailable, nothing booked', async () => {
    jest.spyOn(users, 'getPremiumStatus').mockResolvedValue(PRO);
    const real = db();
    // The last free one and the eligibility still read; the booking finds no database.
    jest.spyOn(dbModule, 'getDb').mockReturnValueOnce(real).mockReturnValueOnce(real).mockReturnValue(undefined);
    const book = jest.spyOn(credit, 'bookFreePromotion');
    await expect(P.promoteFree(input)).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect(book).not.toHaveBeenCalled();
    expect(await payments().countDocuments()).toBe(0);
  });

  test('a read replica (ENABLE_MONGO_WRITES=false): every check passes, then 503 before the booking', async () => {
    process.env.ENABLE_MONGO_WRITES = 'false';
    await jest.isolateModulesAsync(async () => {
      jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(db());
      jest.spyOn(require('../../services/points/users'), 'getPremiumStatus').mockResolvedValue(PRO);
      const book = jest.spyOn(require('../../utils/promoteCredit'), 'bookFreePromotion');
      const readOnly = require('../../services/points/promote');
      await expect(readOnly.promoteFree(input)).rejects.toMatchObject({ status: 503, code: 'unavailable' });
      expect(book).not.toHaveBeenCalled();
    });
    expect(await payments().countDocuments()).toBe(0);
  });
});

describe('POST /points/promote { free: true }: an unexpected error', () => {
  test('is not turned into a promotion answer: 500 (the free one was booked before the balance read failed)', async () => {
    await db().collection('embed-users').insertOne({ username: 'fan', premium: true, premium_source: 'subs' });
    jest.spyOn(core.state.balances, 'get').mockImplementation(() => { throw new Error('boom'); });
    const res = await request(app).post('/points/promote').set('x-test-user', 'fan')
      .send({ author: 'alice', permlink: 'my-video-1', days: 1, free: true });
    expect(res.status).toBe(500);
    expect(res.body.code).toBeUndefined();
    expect(await payments().countDocuments({ free: true })).toBe(1);
  });
});

describe('bookFreePromotion on its own', () => {
  const book = (patch = {}) => credit.bookFreePromotion(db(), {
    user: 'fan', author: 'alice', permlink: 'my-video-1', days: 1, intervalMs: WEEK, now: NOW.getTime(), ...patch,
  });

  test('not found, not promotable, too long: its own answers, nothing booked', async () => {
    expect(await book({ permlink: 'none' })).toEqual({ status: 404, body: { success: false, code: 'not_found', error: 'Video not found' } });
    await videos().updateOne({}, { $set: { short: true } });
    expect(await book()).toEqual({ status: 409, body: { success: false, code: 'ineligible', reason: 'short', error: 'Video can not be promoted' } });
    await videos().updateOne({}, { $set: { short: false } });
    expect(await book({ days: 8 })).toEqual({ status: 409, body: { success: false, code: 'too_long', maxDays: 7, error: 'Promotion too long' } });
    expect(await payments().countDocuments()).toBe(0);
  });

  test('another request takes the same number between the check and the insert: free_used from its row', async () => {
    const insert = Collection().insertOne;
    const otherAt = new Date(NOW.getTime() - 1000);
    jest.spyOn(Collection(), 'insertOne').mockImplementationOnce(async function lostRace(doc) {
      // The other request's row lands first, then ours is the duplicate.
      await insert.call(this, { ...doc, processedAt: otherAt });
      throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
    });
    expect(await book()).toEqual({ status: 409, body: { success: false, code: 'free_used', nextAt: otherAt.getTime() + WEEK } });
    expect(await payments().countDocuments({ free: true })).toBe(1);
    expect((await videos().findOne()).promotedUntil).toBeUndefined();
  });

  test('a duplicate whose row cannot be found again counts from now', async () => {
    jest.spyOn(Collection(), 'insertOne').mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
    expect(await book()).toMatchObject({ status: 409, body: { code: 'free_used', nextAt: NOW.getTime() + WEEK } });
  });

  test('a write error that is not a duplicate is thrown, nothing booked', async () => {
    jest.spyOn(Collection(), 'insertOne').mockRejectedValueOnce(Object.assign(new Error('down'), { code: 6 }));
    await expect(book()).rejects.toThrow('down');
    expect(await payments().countDocuments()).toBe(0);
    expect((await videos().findOne()).promotedUntil).toBeUndefined();
  });
});
