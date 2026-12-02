/**
 * Promoting a 3Speak video with points (services/points/promote.js,
 * routes/pointsPromote.js), ported from the hangouts server's
 * test/lib/promotePoints.test.ts and test/routes/promotePoints.test.ts. The
 * eligibility and the booking are the checker's own (utils/promoted.js,
 * utils/promoteCredit.js) on the test database; the points core is ./_fakeCore.js.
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

const db = testDb.use();
const app = buildApp(['/', require('../../routes/pointsPromote')]);
const P = require('../../services/points/promote');
const credit = require('../../utils/promoteCredit');

const DAY = 86400000;

beforeEach(async () => {
  pinClock();
  core.reset();
  P.setPromoteRetryDelays([0, 0, 0]);
  await hiddenCreators.refresh(db());
  await db().collection('embed-video').insertOne({
    owner: 'alice', permlink: 'vid', hive_author: 'alice', hive_permlink: 'my-video-1',
    status: 'published', short: false, listed_on_3speak: true, createdAt: new Date(NOW.getTime() - DAY),
  });
});
afterEach(() => { jest.useRealTimers(); delete process.env.PROMOTE_POINTS_PER_24H; });

const promote = (body = {}, who = 'fan') => request(app).post('/points/promote').set('x-test-user', who)
  .send({ author: 'alice', permlink: 'my-video-1', days: 2, ...body });
const until = async () => (await db().collection('embed-video').findOne()).promotedUntil;
const payments = () => db().collection('promotion_payments');

describe('quote, ref and eligibility', () => {
  test('per24h from PROMOTE_POINTS_PER_24H, 7 days, on', async () => {
    const res = await request(app).get('/points/promote/quote').expect(200);
    expect(res.body).toEqual({ per24h: 5000, maxDays: 7, enabled: true });
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    process.env.PROMOTE_POINTS_PER_24H = '7000';
    expect(P.promoteQuote().per24h).toBe(7000);
    process.env.PROMOTE_POINTS_PER_24H = 'x';
    expect(P.promoteQuote().per24h).toBe(5000);
    expect(P.promoteRef('alice', 'v1')).toBe('promote:alice/v1');
  });

  test('the checker word on a video, from its own collections', async () => {
    expect(await P.promoteEligibility('alice', 'my-video-1')).toEqual({ eligible: true, promotedUntil: null, maxDays: 7 });
    expect(await P.promoteEligibility('alice', 'none')).toEqual({ eligible: false, reason: 'not_found', promotedUntil: null, maxDays: 0 });
    await db().collection('embed-video').updateOne({}, { $set: { promotedUntil: new Date(NOW.getTime() + 2 * DAY) } });
    expect(await P.promoteEligibility('alice', 'my-video-1')).toMatchObject({ eligible: true, promotedUntil: new Date(NOW.getTime() + 2 * DAY).toISOString(), maxDays: 5 });
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    await expect(P.promoteEligibility('alice', 'my-video-1')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });
});

describe('creditPromotion', () => {
  const input = { spendId: 'sp-1', user: 'fan', author: 'alice', permlink: 'my-video-1', days: 1, points: 5000 };

  test('books once per spend id', async () => {
    const one = await P.creditPromotion(input);
    expect(one.promotedUntil).toBe(new Date(NOW.getTime() + DAY).toISOString());
    expect(await P.creditPromotion(input)).toEqual({ promotedUntil: one.promotedUntil });
    expect(await payments().find({}, { projection: { _id: 0, processedAt: 0 } }).toArray()).toEqual([
      { trx_id: 'points:sp-1', author: 'alice', permlink: 'my-video-1', method: 'points', user: 'fan', days: 1, points: 5000 },
    ]);
  });

  test('a refusal is final', async () => {
    for (const [patch, message] of [
      [{ permlink: 'none' }, 'That video cannot be found.'],
      [{ days: 8 }, 'That runs longer than a promotion can.'],
      [{ spendId: '' }, 'The promotion was turned down.'],
    ]) {
      const err = await P.creditPromotion({ ...input, ...patch }).catch((e) => e);
      expect(err).toBeInstanceOf(P.PromoteCreditError);
      expect(err).toMatchObject({ transient: false, message });
    }
    await db().collection('embed-video').updateOne({}, { $set: { short: true } });
    await expect(P.creditPromotion(input)).rejects.toMatchObject({ message: 'That video cannot be promoted.' });
  });

  test('a database error is tried again, then given up as transient', async () => {
    const spy = jest.spyOn(credit, 'bookPointsPromotion').mockRejectedValueOnce(new Error('blip'));
    expect((await P.creditPromotion(input)).promotedUntil).toEqual(expect.any(String));
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRejectedValue(new Error('down'));
    await expect(P.creditPromotion({ ...input, spendId: 'sp-2' })).rejects.toMatchObject({ transient: true });
    expect(spy).toHaveBeenCalledTimes(6);
  });
});

describe('POST /points/promote: checks', () => {
  test('needs a user, not banned, and a valid body', async () => {
    expect((await request(app).post('/points/promote').send({ author: 'alice', permlink: 'x', days: 1 })).status).toBe(401);
    core.state.banned.add('fan');
    expect((await promote()).status).toBe(403);
    core.state.banned.clear();
    for (const bad of [{ days: 0 }, { days: 8 }, { days: 1.5 }, { author: 'A' }, { author: 'Alice' }, { permlink: 'has space' }, { permlink: '' }, { burnTx: 'nope' }]) {
      expect((await promote(bad)).status).toBe(400);
    }
  });

  test('404 while points are off', async () => {
    process.env.POINTS_ENABLED = 'false';
    expect((await promote()).status).toBe(404);
    expect((await request(app).get('/points/promote/quote')).status).toBe(404);
    process.env.POINTS_ENABLED = 'true';
  });

  test('a video that cannot be promoted: 409 ineligible with the reason, nothing spent', async () => {
    core.state.balances.set('fan', 50000);
    await db().collection('embed-video').updateOne({}, { $set: { short: true } });
    const res = await promote();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'ineligible', reason: 'short' });
    expect(core.bal('fan')).toBe(50000);
  });

  test('more days than still fit: 400 too_long with maxDays', async () => {
    await db().collection('embed-video').updateOne({}, { $set: { promotedUntil: new Date(NOW.getTime() + 6 * DAY) } });
    const res = await promote({ days: 2 });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'too_long', maxDays: 1 });
    await db().collection('embed-video').updateOne({}, { $set: { promotedUntil: new Date(NOW.getTime() + 7 * DAY) } });
    expect((await promote({ days: 1 })).body.message).toBe('This video is already promoted for as long as it can be.');
  });

  test('the database does not answer: 503', async () => {
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    const res = await promote();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('unavailable');
  });
});

describe('POST /points/promote without the token (Mongo balance)', () => {
  test('spends per24h * days, books it under an m- id: 201 with promotedUntil and balance', async () => {
    core.state.balances.set('fan', 20000);
    const res = await promote({ days: 3 });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ promotedUntil: new Date(NOW.getTime() + 3 * DAY).toISOString(), balance: 5000 });
    const [row] = await payments().find().toArray();
    expect(row).toMatchObject({ author: 'alice', permlink: 'my-video-1', days: 3, user: 'fan', points: 15000, method: 'points' });
    expect(row.trx_id).toMatch(/^points:m-[0-9a-f]{16}$/);
    expect(await until()).toEqual(new Date(NOW.getTime() + 3 * DAY));
    expect(core.state.ledger).toEqual([expect.objectContaining({ user: 'fan', delta: -15000, kind: 'spend', ref: 'promote:alice/my-video-1' })]);
  });

  test('too few points: 400 insufficient, nothing booked', async () => {
    const res = await promote({ days: 7 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('insufficient');
    expect(await payments().countDocuments()).toBe(0);
  });

  test('turned down at the booking: 409 and the points are back', async () => {
    core.state.balances.set('fan', 20000);
    jest.spyOn(credit, 'bookPointsPromotion').mockResolvedValueOnce({ status: 409, body: { code: 'too_long', maxDays: 0 } });
    const res = await promote();
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('That runs longer than a promotion can. Your points are back.');
    expect(core.bal('fan')).toBe(20000);
    expect(core.state.ledger.map((r) => [r.kind, r.delta, r.ref])).toEqual([
      ['spend', -10000, 'promote:alice/my-video-1'], ['refund', 10000, 'promote:alice/my-video-1'],
    ]);
  });

  test('the booking keeps failing: 503 after the retries, points back', async () => {
    core.state.balances.set('fan', 20000);
    const spy = jest.spyOn(credit, 'bookPointsPromotion').mockRejectedValue(new Error('down'));
    const res = await promote();
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/Your points are back\.$/);
    expect(spy).toHaveBeenCalledTimes(4);
    expect(new Set(spy.mock.calls.map((c) => c[1].spendId)).size).toBe(1);
    expect(core.bal('fan')).toBe(20000);
  });
});

describe('POST /points/promote with the token', () => {
  beforeEach(() => {
    core.state.tokenOn = true;
    core.state.chainBalance = 20000;
    core.state.balances.set('fan', 19000);
  });

  test('burns, then books under the spend id: 201', async () => {
    const res = await promote();
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ promotedUntil: new Date(NOW.getTime() + 2 * DAY).toISOString(), balance: 9000 });
    const [spend] = [...core.state.spends.values()];
    expect(spend).toMatchObject({ status: 'ok', amount: 10000, purpose: { type: 'promote', room: 'promote:alice/my-video-1', author: 'alice', permlink: 'my-video-1', days: 2 } });
    expect((await payments().findOne()).trx_id).toBe(`points:${spend.id}`);
  });

  test('slow chain: 202 pending, the follower books it once', async () => {
    core.state.pending = true;
    const res = await promote();
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pending: true, spendId: expect.any(String) });
    expect(await payments().countDocuments()).toBe(0);
    expect(await core.confirmSpend(res.body.spendId)).toBe('ok');
    expect(core.state.spends.get(res.body.spendId).result).toEqual({ promotedUntil: new Date(NOW.getTime() + 2 * DAY).toISOString() });
    expect(await payments().countDocuments()).toBe(1);
  });

  test('a definitive refusal refunds the burn: 409, spend refunded, points back', async () => {
    jest.spyOn(credit, 'bookPointsPromotion').mockResolvedValueOnce({ status: 409, body: { code: 'ineligible' } });
    const res = await promote();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'failed', message: 'That video cannot be promoted. Your points are back.' });
    const [spend] = [...core.state.spends.values()];
    expect(spend.status).toBe('refunded');
    expect(core.bal('fan')).toBe(19000);
  });

  test('fast: booked at once; a burn that fails on chain after all takes its days back, never into the past', async () => {
    await db().collection('embed-video').updateOne({}, { $set: { promotedUntil: new Date(NOW.getTime() + DAY) } });
    const res = await promote();
    expect(res.status).toBe(201);
    const [spend] = [...core.state.spends.values()];
    expect(spend.fast).toBe(true);
    expect(new Date(await until()).getTime()).toBe(NOW.getTime() + 3 * DAY);
    await core.reverseSpend(spend.id);
    expect(await payments().countDocuments()).toBe(0);
    expect(new Date(await until()).getTime()).toBe(NOW.getTime() + DAY);
    // Nothing booked under that spend any more: a second take-back changes nothing.
    await core.state.undoers.get('promote')(spend);
    expect(new Date(await until()).getTime()).toBe(NOW.getTime() + DAY);

    core.state.balances.set('fan', 19000);
    await db().collection('embed-video').updateOne({}, { $unset: { promotedUntil: '' } });
    const two = await promote();
    expect(two.status).toBe(201);
    await core.reverseSpend([...core.state.spends.values()][1].id);
    expect(new Date(await until()).getTime()).toBe(NOW.getTime());
  });

  test('the completer refuses what is not a promotion', async () => {
    await expect(core.state.completers.get('promote')({ purpose: { type: 'shop' } })).rejects.toThrow('Not a promotion.');
  });
});

describe('PUT /promote/points still books for the points server of old', () => {
  test('the same booking, behind POINTS_AWARD_SECRET', async () => {
    process.env.POINTS_AWARD_SECRET = 'test-points-secret';
    try {
      const old = buildApp(['/', require('../../routes/promote')]);
      const res = await request(old).put('/promote/points').set('x-points-award-secret', 'test-points-secret')
        .send({ author: 'alice', permlink: 'my-video-1', days: '1', spendId: 'old-1', user: 'fan', amount: 5000 });
      expect(res.status).toBe(200);
      expect((await payments().findOne({ trx_id: 'points:old-1' })).points).toBe(5000);
    } finally {
      delete process.env.POINTS_AWARD_SECRET;
    }
  });
});
