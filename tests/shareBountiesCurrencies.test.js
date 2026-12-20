/**
 * Share & earn with HIVE and 3Speak Points (owner, 2026-12-20): a pool holds up to
 * three pots (HBD, HIVE, points), each paid out in its own currency on the same
 * views. HIVE comes in by transfer like HBD, priced off the chain feed; points go
 * in through POST /share-bounties/fund-points (services/shareBountyPoints.js) and
 * come out through the points ledger. Real MongoDB, fake chain, fake points core.
 */
process.env.SHARE_BOUNTIES_ENABLED = 'true';
process.env.SHARE_BOUNTY_ACCOUNT = 'threespeakfund';
process.env.POINTS_ENABLED = 'true';

jest.mock('../utils/hive', () => ({
  transfersSince: jest.fn(async () => []), hiveRpcBatch: jest.fn(), historySince: jest.fn(),
  sentTransferFinder: jest.requireActual('../utils/hive').sentTransferFinder,
}));
jest.mock('../utils/hiddenCreators', () => ({ isHiddenSync: jest.fn(() => false), hiddenListSync: jest.fn(() => []) }));
jest.mock('../utils/rewardRefusal', () => ({ creatorRewardBlocked: jest.fn(async () => false), contentDeclinesRewards: jest.fn(async () => false) }));
jest.mock('../utils/webPush', () => ({ sendToUser: jest.fn(async () => ({ sent: 1, gone: 0 })) }));
jest.mock('../utils/progressVouch', () => ({ proveProgressUser: jest.fn(async (b) => (b && b.signature === 'ok' ? b.user : null)) }));
jest.mock('../services/points/points', () => require('./points/_fakeCore').points);
jest.mock('../services/points/token', () => require('./points/_fakeCore').token);
jest.mock('../services/points/http', () => require('./points/_fakeCore').http);
jest.mock('../utils/pointsAuth', () => require('./points/_fakeCore').auth);

const request = require('supertest');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const push = require('../utils/webPush');
const core = require('./points/_fakeCore');
const sb = require('../services/shareBounties');
const router = require('../routes/shareBounties');
const pointsRouter = require('../routes/shareBountyPoints');

const db = testDb.use();
const app = buildApp(['/', router], ['/', pointsRouter]);

const DAY = 86400000;
const T0 = new Date('2026-11-20T12:00:00Z');
// 1 HIVE = 0.25 HBD: 1 HBD opens with 4 HIVE, 0.005 HBD a view is 0.02 HIVE.
const PRICE = 0.25;
let seq = 0;

function transfer({ from = 'badadib', amount = '2.000 HBD', memo = 'share-bounty @badadib/my-post', at = T0, txid } = {}) {
  seq += 1;
  return [seq, {
    trx_id: txid || `tx${seq}`, timestamp: at.toISOString().slice(0, 19),
    op: ['transfer', { from, to: 'threespeakfund', amount, memo }],
  }];
}

function shareView({ sharer = 'alice', at = new Date(T0.getTime() + DAY), owner = 'badadib', permlink = 'asset1' } = {}) {
  seq += 1;
  return { sid: `s${seq}`, owner, permlink, type: 'embed', sharer, key: `k${seq}`, signed: false, day: at.toISOString().slice(0, 10), userAgent: 'Mozilla/5.0', startedAt: at, at };
}

const pool = () => db().collection(sb.BOUNTIES).findOne({ status: 'active' });
const fundPoints = (body = {}, who = 'fan') => request(app).post('/share-bounties/fund-points').set('x-test-user', who)
  .send({ author: 'badadib', permlink: 'my-post', amount: 1000, ...body });

beforeEach(async () => {
  sb._test.reset();
  sb._test.setPrice(PRICE);
  router._test.reset();
  core.reset();
  core.state.tokenOn = true;
  core.state.chainBalance = 1e9;
  push.sendToUser.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await db().collection('embed-video').insertOne({
    owner: 'badadib', permlink: 'asset1', hive_author: 'badadib', hive_permlink: 'my-post',
    hive_title: 'My post', thumbnail_url: 'https://img/x.jpg', short: false, status: 'published',
  });
  await sb.ensureIndexes(db());
});

describe('the HIVE price', () => {
  it('is HBD per HIVE from the median feed; a feed in other assets or empty is no price', () => {
    expect(sb.parsePrice({ base: '0.250 HBD', quote: '1.000 HIVE' })).toBe(0.25);
    expect(sb.parsePrice({ base: '1.000 HIVE', quote: '0.250 HBD' })).toBe(0);
    expect(sb.parsePrice(null)).toBe(0);
  });

  it('gives what a view pays and what opens a pool, in HIVE', () => {
    expect(sb.hiveRatesAt(0.25)).toEqual({ perView: 0.02, minOpen: 4 });
    expect(sb.hiveRatesAt(0.0321)).toEqual({ perView: 0.156, minOpen: 31.153 });
    expect(sb.hiveRatesAt(0)).toBeNull();
  });

  it('reads the feed once per half hour, keeps the last price when a read fails, and has none before the first', async () => {
    sb._test.reset();
    const feed = { call: jest.fn(async () => ({ base: '0.032 HBD', quote: '1.000 HIVE' })) };
    expect(await sb.hivePrice({ client: feed })).toBe(0.032);
    expect(await sb.hivePrice({ client: feed })).toBe(0.032);
    expect(feed.call).toHaveBeenCalledTimes(1);
    expect(feed.call).toHaveBeenCalledWith('condenser_api', 'get_current_median_history_price', []);
    sb._test.reset();
    const down = { call: jest.fn(async () => { throw new Error('node down'); }) };
    await expect(sb.hivePrice({ client: down })).rejects.toThrow('node down');
    await expect(sb.hivePrice({ client: { call: async () => ({ base: '1 HIVE', quote: '1 HBD' }) } })).rejects.toThrow('no HIVE price');
    sb._test.setPrice(0.03);
    // An old price is read again; the node fails; the old one stays.
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000);
    expect(await sb.hivePrice({ client: down })).toBe(0.03);
    Date.now.mockRestore();
  });

  it('a HIVE transfer while no price was ever read waits: nothing is written, the next scan reads it again', async () => {
    sb._test.reset(); // no price, and the node fails
    const t = transfer({ amount: '10.000 HIVE' });
    await expect(sb.creditTransfer(db(), t, { hivePrice: async () => { throw new Error('node down'); } })).rejects.toThrow('node down');
    expect(await db().collection(sb.FUNDINGS).countDocuments()).toBe(0);
    expect(await sb.creditTransfer(db(), t, { hivePrice: async () => PRICE })).toBe('opened');
  });
});

describe('funding with HIVE', () => {
  it('opens a pool from its HIVE minimum and locks what a view pays in HIVE', async () => {
    expect(await sb.creditTransfer(db(), transfer({ amount: '3.999 HIVE' }))).toBe('returned');
    expect(await sb.creditTransfer(db(), transfer({ amount: '4.000 HIVE' }))).toBe('opened');
    const b = await pool();
    expect(b).toMatchObject({ funded: 0, fundedHive: 4, fundedPoints: 0, hivePerView: 0.02 });
    // A later price never moves the pool's rate.
    sb._test.setPrice(0.5);
    expect(await sb.creditTransfer(db(), transfer({ from: 'carol', amount: '1.000 HIVE' }))).toBe('topped_up');
    expect(await pool()).toMatchObject({ fundedHive: 5, hivePerView: 0.02, funders: ['badadib', 'carol'] });
  });

  it('tops up an HBD pool in any amount, setting the HIVE rate then; the creator hears about HIVE from others', async () => {
    expect(await sb.creditTransfer(db(), transfer())).toBe('opened');
    expect((await pool()).hivePerView).toBeUndefined();
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory', amount: '0.500 HIVE' }))).toBe('topped_up');
    expect(await pool()).toMatchObject({ funded: 2, fundedHive: 0.5, hivePerView: 0.02 });
    expect(push.sendToUser).toHaveBeenCalledWith('badadib', expect.objectContaining({ body: expect.stringContaining('0.500 HIVE') }));
    const list = await sb.contributions(db(), [(await pool())._id]);
    expect([...list.values()][0]).toEqual([
      { name: 'badadib', amount: 2, hive: 0, points: 0 },
      { name: 'mallory', amount: 0, hive: 0.5, points: 0 },
    ]);
  });
});

describe('funding with points', () => {
  it('opens a pool with at least the points minimum, once per spend; the rate is locked', async () => {
    await expect(sb.creditPointsFunding(db(), { spendId: 'sp-a', from: 'fan', amount: 999, author: 'badadib', permlink: 'my-post' }))
      .rejects.toMatchObject({ code: 'below_the_minimum', status: 409 });
    expect((await db().collection(sb.FUNDINGS).findOne({ _id: 'points:sp-a' })).status).toBe('refused');
    expect(await sb.creditPointsFunding(db(), { spendId: 'sp-b', from: 'fan', amount: 1000, author: 'badadib', permlink: 'my-post' })).toEqual({ outcome: 'opened' });
    // The completer running twice books it once.
    expect(await sb.creditPointsFunding(db(), { spendId: 'sp-b', from: 'fan', amount: 1000, author: 'badadib', permlink: 'my-post' })).toEqual({ outcome: 'opened' });
    expect(await pool()).toMatchObject({ funded: 0, fundedPoints: 1000, pointsPerView: 10, fundings: 1, funders: ['fan'] });
    // A running pool takes any whole number of points.
    expect(await sb.creditPointsFunding(db(), { spendId: 'sp-c', from: 'carol', amount: 5, author: 'badadib', permlink: 'my-post' })).toEqual({ outcome: 'topped_up' });
    expect((await pool()).fundedPoints).toBe(1005);
  });

  it('a refused spend asked again says why again, and books nothing', async () => {
    await sb.setPrefs(db(), 'badadib', { acceptOthers: false });
    const args = { spendId: 'sp-x', from: 'fan', amount: 2000, author: 'badadib', permlink: 'my-post' };
    await expect(sb.creditPointsFunding(db(), args)).rejects.toMatchObject({ code: 'creator_declined' });
    await sb.setPrefs(db(), 'badadib', { acceptOthers: true });
    await expect(sb.creditPointsFunding(db(), args)).rejects.toMatchObject({ code: 'creator_declined' });
    expect(await pool()).toBeNull();
  });

  it('a burn that failed on chain after the fast answer leaves the pool again', async () => {
    await sb.creditPointsFunding(db(), { spendId: 'sp-1', from: 'fan', amount: 1500, author: 'badadib', permlink: 'my-post' });
    await sb.creditPointsFunding(db(), { spendId: 'sp-2', from: 'carol', amount: 200, author: 'badadib', permlink: 'my-post' });
    expect(await sb.undoPointsFunding(db(), 'sp-2')).toBe(true);
    expect(await sb.undoPointsFunding(db(), 'sp-2')).toBe(false);
    expect(await pool()).toMatchObject({ fundedPoints: 1500, fundings: 1 });
    expect((await db().collection(sb.FUNDINGS).findOne({ _id: 'points:sp-2' })).status).toBe('reversed');
  });
});

describe('POST /share-bounties/fund-points', () => {
  it('burns the points and books them into the pool', async () => {
    const res = await fundPoints().expect(201);
    expect(res.body).toMatchObject({ ok: true, outcome: 'opened' });
    expect(await pool()).toMatchObject({ fundedPoints: 1000, funders: ['fan'] });
    expect(core.state.ledger.find((r) => r.kind === 'spend' || r.delta === -1000)).toBeTruthy();
    // The creator is told: someone else put points on their video.
    expect(push.sendToUser).toHaveBeenCalledWith('badadib', expect.objectContaining({ body: expect.stringContaining('1,000 points') }));
  });

  it('refuses before any burn: no video, below the minimum, a creator who takes no pools from others, not whole numbers', async () => {
    await fundPoints({ permlink: 'nothing-here' }).expect(404);
    expect((await fundPoints({ amount: 999 }).expect(409)).body.code).toBe('below_the_minimum');
    expect((await fundPoints({ amount: 10.5 }).expect(400)).body.code).toBe('invalid');
    await sb.setPrefs(db(), 'badadib', { acceptOthers: false });
    expect((await fundPoints().expect(409)).body.code).toBe('creator_declined');
    // The creator may still fund their own video.
    await fundPoints({}, 'badadib').expect(201);
    expect(core.state.spends.size).toBe(1);
  });

  it('a burn that waits for Magi answers 202; the pool gets the points when it is confirmed', async () => {
    core.state.pending = true;
    const res = await fundPoints().expect(202);
    expect(res.body.spendId).toBeTruthy();
    expect(await pool()).toBeNull();
    await core.confirmSpend(res.body.spendId);
    expect((await pool()).fundedPoints).toBe(1000);
  });

  it('a pool that cannot take them any more by the time the burn is confirmed: the points come back', async () => {
    core.state.pending = true;
    const res = await fundPoints().expect(202);
    await sb.setPrefs(db(), 'badadib', { acceptOthers: false });
    expect(await core.confirmSpend(res.body.spendId)).toBe('refunded');
    expect(await pool()).toBeNull();
    expect(core.state.ledger.some((r) => r.kind === 'refund' && r.delta === 1000)).toBe(true);
  });

  it('a fast answer whose burn then fails on chain: the spend comes back and the pool loses the points', async () => {
    await fundPoints({ amount: 3000 }).expect(201);
    const [spend] = [...core.state.spends.values()];
    await core.reverseSpend(spend.id);
    expect(await pool()).toMatchObject({ fundedPoints: 0, fundings: 0 });
  });

  it('when booking fails after a Mongo spend, the points come back (409 for a refusal, 503 otherwise)', async () => {
    core.state.tokenOn = false;
    core.state.balances.set('fan', 5000);
    const spy = jest.spyOn(sb, 'creditPointsFunding').mockRejectedValueOnce(new sb.ShareFundError(409, 'creator_declined', 'no'));
    expect((await fundPoints().expect(409)).body.code).toBe('creator_declined');
    expect(core.bal('fan')).toBe(5000);
    spy.mockRejectedValueOnce(new Error('db gone'));
    expect((await fundPoints().expect(503)).body.code).toBe('unavailable');
    expect(core.bal('fan')).toBe(5000);
    spy.mockRestore();
  });

  it('checks what it is sent', async () => {
    for (const body of [{ author: 'X!' }, { permlink: 'Bad Link' }, { amount: '1000' }, { amount: 0 }, { burnTx: 'nope' }]) {
      expect((await fundPoints(body).expect(400)).body.code).toBe('invalid');
    }
    expect(core.state.spends.size).toBe(0);
  });

  it('an unexpected error is a 500, with nothing spent', async () => {
    const spy = jest.spyOn(sb, 'checkPointsFunding').mockRejectedValueOnce(new Error('boom'));
    expect((await fundPoints().expect(500)).body.code).toBe('internal');
    expect(core.state.spends.size).toBe(0);
    spy.mockRestore();
  });

  it('without the token the Mongo balance pays, and comes back when the pool turns it down', async () => {
    core.state.tokenOn = false;
    core.state.balances.set('fan', 3000);
    expect((await fundPoints().expect(201)).body).toEqual({ ok: true, outcome: 'opened', balance: 2000 });
    expect((await fundPoints({ amount: 5000 }).expect(400)).body.code).toBe('insufficient');
    expect(core.bal('fan')).toBe(2000);
  });
});

describe('settling a pool in three currencies', () => {
  const fakeClient = () => ({
    database: { getAccounts: jest.fn(async (names) => names.filter((n) => n !== 'ghost').map((name) => ({ name }))) },
    broadcast: { sendOperations: jest.fn(async () => ({ id: 'tx' })) },
  });

  async function mixedPool() {
    expect(await sb.creditTransfer(db(), transfer({ amount: '1.000 HBD' }))).toBe('opened');
    expect(await sb.creditTransfer(db(), transfer({ from: 'carol', amount: '2.000 HIVE' }))).toBe('topped_up');
    await sb.creditPointsFunding(db(), { spendId: 'sp-1', from: 'fan', amount: 1000, author: 'badadib', permlink: 'my-post', now: T0 });
    await db().collection(sb.VIEWS).insertMany([
      ...Array.from({ length: 3 }, (_, i) => shareView({ sharer: 'bob', at: new Date(T0.getTime() + DAY + i) })),
      shareView({ sharer: 'alice' }),
      shareView({ sharer: 'ghost' }),
    ]);
    return pool();
  }

  it('pays every pot on the same views at its own rate, and gives back each currency to who put it in', async () => {
    const b = await mixedPool();
    expect(await sb.settleDue(db(), { client: fakeClient(), now: new Date(b.endsAt.getTime() + 20 * 60 * 1000) })).toBe(1);
    const rows = await db().collection(sb.PAYOUTS).find({}).sort({ _id: 1 }).toArray();
    const id = String(b._id);
    expect(rows.map((r) => [r._id.slice(id.length + 1), r.amount, r.symbol])).toEqual([
      ['refund:badadib', 0.978, 'HBD'],
      ['refund:hive:carol', 1.911, 'HIVE'],
      ['refund:points:fan', 956, 'POINTS'],
      ['reward:alice', 0.005, 'HBD'],
      ['reward:bob', 0.015, 'HBD'],
      ['reward:hive:alice', 0.02, 'HIVE'],
      ['reward:hive:bob', 0.06, 'HIVE'],
      ['reward:points:alice', 10, 'POINTS'],
      ['reward:points:bob', 30, 'POINTS'],
    ]);
    expect(rows.every((r) => r.ref === 'share:badadib/my-post')).toBe(true);
    const settled = await db().collection(sb.BOUNTIES).findOne({ _id: b._id });
    expect(settled.result).toMatchObject({
      views: 5, paid: 0.02, fee: 0.002, refund: 0.978,
      bySymbol: {
        HBD: { sharers: 2, paid: 0.02, fee: 0.002, refund: 0.978, refunds: 1 },
        // The fee is 10% of what is spent (paid + fee): 0.08 paid -> 0.009.
        HIVE: { sharers: 2, paid: 0.08, fee: 0.009, refund: 1.911, refunds: 1 },
        POINTS: { sharers: 2, paid: 40, fee: 4, refund: 956, refunds: 1 },
      },
    });
  });

  it('points rows go to the points ledger (payout, refund), never to a Hive transfer', async () => {
    const b = await mixedPool();
    const client = fakeClient();
    await sb.settleDue(db(), { client, now: new Date(b.endsAt.getTime() + 20 * 60 * 1000) });
    const out = await sb.payPending(db(), { client, key: 'k' });
    expect(out).toEqual({ sent: 6, pointsPaid: 3, dryRun: false });
    expect(client.broadcast.sendOperations.mock.calls.map((c) => c[0][0][1].amount).sort()).toEqual([
      '0.005 HBD', '0.015 HBD', '0.020 HIVE', '0.060 HIVE', '0.978 HBD', '1.911 HIVE',
    ]);
    const moves = core.state.ledger.filter((r) => r.ref === 'share:badadib/my-post').map((r) => [r.user, r.delta, r.kind]).sort();
    expect(moves).toEqual([['alice', 10, 'payout'], ['bob', 30, 'payout'], ['fan', 956, 'refund']]);
    expect(await db().collection(sb.PAYOUTS).countDocuments({ status: 'paid' })).toBe(9);
    // A second run sends nothing again.
    expect(await sb.payPending(db(), { client, key: 'k' })).toEqual({ sent: 0, pointsPaid: 0, dryRun: false });
  });

  it('a points row the ledger refuses is tried again, and goes to review after three tries', async () => {
    const b = await mixedPool();
    const client = fakeClient();
    await sb.settleDue(db(), { client, now: new Date(b.endsAt.getTime() + 20 * 60 * 1000) });
    const applyPoints = jest.fn(async () => { throw new Error('store down'); });
    for (let i = 0; i < 3; i += 1) await sb.payPending(db(), { client, key: 'k', applyPoints });
    expect(applyPoints).toHaveBeenCalledTimes(9);
    const rows = await db().collection(sb.PAYOUTS).find({ symbol: 'POINTS' }).toArray();
    expect(rows.map((r) => [r.status, r.lastError])).toEqual([['review', 'store down'], ['review', 'store down'], ['review', 'store down']]);
    // A points check that throws stops only the points rows.
    const out = await sb.payPending(db(), { client, key: 'k', pointsEnabled: () => { throw new Error('config'); } });
    expect(out.pointsPaid).toBe(0);
  });

  it('points rows wait while points are off here; HBD and HIVE still go', async () => {
    const b = await mixedPool();
    const client = fakeClient();
    await sb.settleDue(db(), { client, now: new Date(b.endsAt.getTime() + 20 * 60 * 1000) });
    expect(await sb.payPending(db(), { client, key: 'k', pointsEnabled: () => false })).toEqual({ sent: 6, pointsPaid: 0, dryRun: false });
    expect(await db().collection(sb.PAYOUTS).countDocuments({ symbol: 'POINTS', status: 'pending' })).toBe(3);
  });
});

describe('what the app reads', () => {
  it('the terms carry each currency; a pool shows every pot and the views it can still pay for', async () => {
    expect(await sb.creditTransfer(db(), transfer({ amount: '1.000 HBD' }))).toBe('opened');
    expect(await sb.creditTransfer(db(), transfer({ from: 'carol', amount: '2.000 HIVE' }))).toBe('topped_up');
    await sb.creditPointsFunding(db(), { spendId: 'sp-1', from: 'fan', amount: 1000, author: 'badadib', permlink: 'my-post' });
    await db().collection(sb.BOUNTIES).updateOne({ status: 'active' }, { $set: { endsAt: new Date(Date.now() + DAY), startsAt: new Date(Date.now() - DAY) } });
    await db().collection(sb.VIEWS).insertOne(shareView({ sharer: 'bob', at: new Date() }));

    const res = await request(app).get('/share-bounties/video/badadib/my-post').expect(200);
    expect(res.body.currencies).toEqual({
      HBD: { minOpen: 1, perView: 0.005 },
      HIVE: { minOpen: 4, perView: 0.02 },
      POINTS: { minOpen: 1000, perView: 10, enabled: true },
    });
    expect(res.body.bounty).toMatchObject({
      funded: 1,
      estRemaining: 0.994,
      pots: {
        HBD: { funded: 1, perView: 0.005, estRemaining: 0.994 },
        HIVE: { funded: 2, perView: 0.02, estRemaining: 1.978 },
        POINTS: { funded: 1000, perView: 10, estRemaining: 989 },
      },
      funders: [
        { name: 'badadib', amount: 1, hive: 0, points: 0 },
        { name: 'carol', amount: 0, hive: 2, points: 0 },
        { name: 'fan', amount: 0, hive: 0, points: 1000 },
      ],
    });
    // 0.994 / 0.005 + 1.978 / 0.02 + 989 / 10 = 198.8 + 98.9 + 98.9 views.
    expect(res.body.bounty.viewsLeft).toBe(396);

    const me = await request(app).get('/share-bounties/sharer/bob').expect(200);
    expect(me.body.active[0].pots).toMatchObject({ HBD: { myEstimate: 0.005 }, HIVE: { myEstimate: 0.02 }, POINTS: { myEstimate: 10 } });
    expect(me.body.totals).toEqual({ pending: 0.005, paid: 0 });
    expect(me.body.totalsBy).toEqual({ HBD: { pending: 0.005, paid: 0 }, HIVE: { pending: 0.02, paid: 0 }, POINTS: { pending: 10, paid: 0 } });
  });

  it('a pool funded only with points lists first when it can pay for more views', async () => {
    await sb.creditPointsFunding(db(), { spendId: 'sp-1', from: 'fan', amount: 5000, author: 'badadib', permlink: 'my-post' });
    await db().collection(sb.BOUNTIES).updateOne({ status: 'active' }, { $set: { endsAt: new Date(Date.now() + DAY) } });
    const res = await request(app).get('/share-bounties').expect(200);
    expect(res.body.bounties[0]).toMatchObject({ funded: 0, pots: { POINTS: { funded: 5000 } }, viewsLeft: 500 });
    expect(res.body.bounties[0].pots.HBD).toBeUndefined();
  });
});
