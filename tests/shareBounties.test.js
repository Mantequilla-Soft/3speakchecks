/**
 * Share & earn (services/shareBounties.js, routes/shareBounties.js): funding found
 * on chain and credited once, views counted from the player's share_views rows,
 * the split at the end of the window, and the payouts. Real MongoDB, fake chain.
 */
process.env.SHARE_BOUNTIES_ENABLED = 'true';
process.env.SHARE_BOUNTY_ACCOUNT = 'threespeakfund';

jest.mock('../utils/hive', () => ({
  transfersSince: jest.fn(async () => []), hiveRpcBatch: jest.fn(), historySince: jest.fn(),
  // The real finder; each test hands payPending its chain as deps.sentTransfersSince.
  sentTransferFinder: jest.requireActual('../utils/hive').sentTransferFinder,
}));
jest.mock('../utils/hiddenCreators', () => ({ isHiddenSync: jest.fn(() => false), hiddenListSync: jest.fn(() => []) }));
jest.mock('../utils/rewardRefusal', () => ({ creatorRewardBlocked: jest.fn(async () => false), contentDeclinesRewards: jest.fn(async () => false) }));
jest.mock('../utils/webPush', () => ({ sendToUser: jest.fn(async () => ({ sent: 1, gone: 0 })) }));
// The session vouch: 'ok' proves `user`, anything else proves nobody.
jest.mock('../utils/progressVouch', () => ({ proveProgressUser: jest.fn(async (b) => (b && b.signature === 'ok' ? b.user : null)) }));

const request = require('supertest');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const { transfersSince } = require('../utils/hive');
const { isHiddenSync } = require('../utils/hiddenCreators');
const { creatorRewardBlocked, contentDeclinesRewards } = require('../utils/rewardRefusal');
const push = require('../utils/webPush');
const sb = require('../services/shareBounties');
const router = require('../routes/shareBounties');

const db = testDb.use();
const app = buildApp(['/', router]);

const DAY = 86400000;
const T0 = new Date('2026-11-20T12:00:00Z');
let seq = 0;

/** A transfer as condenser_api.get_account_history returns it. */
function transfer({ from = 'badadib', to = 'threespeakfund', amount = '2.000 HBD', memo = 'share-bounty @badadib/my-post', at = T0, txid } = {}) {
  seq += 1;
  return [seq, {
    trx_id: txid || `tx${seq}`, timestamp: at.toISOString().slice(0, 19),
    op: ['transfer', { from, to, amount, memo }],
  }];
}

async function seedVideo() {
  await db().collection('embed-video').insertOne({
    owner: 'badadib', permlink: 'asset1', hive_author: 'badadib', hive_permlink: 'my-post',
    hive_title: 'My post', thumbnail_url: 'https://img/x.jpg', short: false, status: 'published',
  });
  await db().collection('videos').insertOne({ owner: 'badadib', permlink: 'old-one', title: 'Old', thumbnail: 'https://img/o.jpg' });
}

/** A share view as the player writes it. */
function shareView({ sharer = 'alice', key, signed = false, at = new Date(T0.getTime() + DAY), ua = 'Mozilla/5.0', owner = 'badadib', permlink = 'asset1' } = {}) {
  seq += 1;
  return { sid: `s${seq}`, owner, permlink, type: 'embed', sharer, key: key || `k${seq}`, signed, day: at.toISOString().slice(0, 10), userAgent: ua, startedAt: at, at };
}

async function openBounty(amount = '2.000 HBD') {
  expect(await sb.creditTransfer(db(), transfer({ amount }))).toBe('opened');
  return db().collection(sb.BOUNTIES).findOne({ status: 'active' });
}

// The chain's median price in these tests: 1 HIVE = 0.25 HBD, so 1 HBD opens
// with 4 HIVE and a view pays 0.02 HIVE.
const PRICE = 0.25;

beforeEach(async () => {
  sb._test.reset();
  sb._test.setPrice(PRICE);
  router._test.reset();
  transfersSince.mockReset().mockResolvedValue([]);
  isHiddenSync.mockReset().mockReturnValue(false);
  creatorRewardBlocked.mockReset().mockResolvedValue(false);
  contentDeclinesRewards.mockReset().mockResolvedValue(false);
  push.sendToUser.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await seedVideo();
  await sb.ensureIndexes(db());
});

describe('the memo', () => {
  it('names one video', () => {
    expect(sb.memoFor('badadib', 'my-post')).toBe('share-bounty @badadib/my-post');
    expect(sb.parseMemo(' Share-Bounty @BadAdib/My-Post ')).toEqual({ author: 'badadib', permlink: 'my-post' });
    expect(sb.parseMemo('share-bounty badadib/my-post')).toEqual({ author: 'badadib', permlink: 'my-post' });
    expect(sb.parseMemo('share-bounty @badadib/my-post and more')).toBeNull();
    expect(sb.parseMemo('ad:123')).toBeNull();
    expect(sb.parseMemo(undefined)).toBeNull();
  });
});

describe('funding', () => {
  it('the creator\'s first 2 HBD opens a 7 day bounty with the video\'s player keys', async () => {
    const b = await openBounty();
    expect(b).toMatchObject({
      author: 'badadib', permlink: 'my-post', funder: 'badadib', funded: 2, fundings: 1, status: 'active',
      playerOwner: 'badadib', playerPermlink: 'asset1', playerType: 'embed', title: 'My post', thumbnail: 'https://img/x.jpg', short: false, feePct: 10,
    });
    expect(b.startsAt.toISOString()).toBe(T0.toISOString());
    expect(b.endsAt.getTime() - b.startsAt.getTime()).toBe(7 * DAY);
    const f = await db().collection(sb.FUNDINGS).findOne({});
    expect(f).toMatchObject({ status: 'credited', from: 'badadib', amount: 2, symbol: 'HBD' });
    expect(String(f.bountyId)).toBe(String(b._id));
  });

  it('a legacy video works the same', async () => {
    expect(await sb.creditTransfer(db(), transfer({ memo: 'share-bounty @badadib/old-one', amount: '3.000 HBD' }))).toBe('opened');
    expect(await db().collection(sb.BOUNTIES).findOne({ permlink: 'old-one' })).toMatchObject({ playerType: 'legacy', playerPermlink: 'old-one', title: 'Old' });
  });

  it('a later transfer tops it up, any amount; the same transfer twice counts once', async () => {
    await openBounty();
    const top = transfer({ amount: '0.500 HBD' });
    expect(await sb.creditTransfer(db(), top)).toBe('topped_up');
    expect(await sb.creditTransfer(db(), top)).toBe('seen');
    expect(await db().collection(sb.BOUNTIES).findOne({})).toMatchObject({ funded: 2.5, fundings: 2 });
  });

  it('two first fundings at once: one bounty holding both', async () => {
    const r = await Promise.all([sb.creditTransfer(db(), transfer()), sb.creditTransfer(db(), transfer({ amount: '4.000 HBD' }))]);
    expect(r.sort()).toEqual(['opened', 'topped_up']);
    const all = await db().collection(sb.BOUNTIES).find({}).toArray();
    expect(all).toHaveLength(1);
    expect(all[0].funded).toBe(6);
  });

  it('what cannot fund anything is sent back, in what was sent', async () => {
    const cases = [
      [transfer({ amount: '3.000 HIVE' }), 'below_the_minimum', 'HIVE'],
      [transfer({ memo: 'share-bounty @badadib/nothing-here' }), 'no_such_video', 'HBD'],
      [transfer({ amount: '0.500 HBD' }), 'below_the_minimum', 'HBD'],
    ];
    for (const [t, reason, symbol] of cases) {
      expect(await sb.creditTransfer(db(), t)).toBe('returned');
      const p = await db().collection(sb.PAYOUTS).findOne({ _id: `return:${t[1].trx_id}` });
      expect(p).toMatchObject({ kind: 'return', to: t[1].op[1].from, symbol, status: 'pending' });
      expect(p.memo).toContain(reason.replace(/_/g, ' '));
      expect((await db().collection(sb.FUNDINGS).findOne({ _id: t[1].trx_id })).reason).toBe(reason);
    }
    expect(await db().collection(sb.BOUNTIES).countDocuments()).toBe(0);
  });

  it('other transfers are not ours to look at', async () => {
    expect(await sb.creditTransfer(db(), transfer({ to: 'someoneelse' }))).toBe('ignored');
    expect(await sb.creditTransfer(db(), transfer({ memo: 'ad:abc' }))).toBe('ignored');
    expect(await sb.creditTransfer(db(), [1, { op: ['vote', {}] }])).toBe('ignored');
    expect(await sb.creditTransfer(db(), null)).toBe('ignored');
    expect(await db().collection(sb.FUNDINGS).countDocuments()).toBe(0);
  });

  it('the scan reads the account once at a time, three days back after a restart, then from where it stopped', async () => {
    transfersSince.mockResolvedValue([transfer(), transfer({ amount: '1.000 HIVE' })]);
    const [a, b] = await Promise.all([sb.scanFundings(db()), sb.scanFundings(db())]);
    expect(a).toBe(b);
    // The HBD opens the pool; the HIVE (below what opens one) tops it up.
    expect(a).toEqual({ opened: 1, topped_up: 1 });
    expect(transfersSince).toHaveBeenCalledTimes(1);
    const [account, since] = transfersSince.mock.calls[0];
    expect(account).toBe('threespeakfund');
    expect(Date.now() - since).toBeGreaterThanOrEqual(3 * DAY - 1000);
    await sb.scanFundings(db());
    expect(Date.now() - transfersSince.mock.calls[1][1]).toBeLessThan(11 * 60 * 1000);
  });
});

describe('funding by anyone', () => {
  it('anyone may open or top up a pool on any video; every funder is listed; the creator is told about others', async () => {
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory' }))).toBe('opened');
    expect(push.sendToUser).toHaveBeenCalledTimes(1);
    const [to, payload] = push.sendToUser.mock.calls[0];
    expect(to).toBe('badadib');
    expect(payload).toMatchObject({ title: '@mallory funded Share & earn on your video', url: '/watch?v=badadib/my-post' });
    expect(payload.body).toBe('2.000 HBD for the people who share "My post"');
    expect(await sb.creditTransfer(db(), transfer({ amount: '0.500 HBD' }))).toBe('topped_up'); // the creator's own: no buzz
    expect(await sb.creditTransfer(db(), transfer({ from: 'carol', amount: '1.250 HBD' }))).toBe('topped_up');
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
    const b = await db().collection(sb.BOUNTIES).findOne({});
    expect(b).toMatchObject({ funder: 'mallory', funders: ['mallory', 'badadib', 'carol'], funded: 3.75, fundings: 3 });
    expect((await sb.contributions(db(), [b._id])).get(String(b._id))).toEqual([
      { name: 'mallory', amount: 2, hive: 0, points: 0 }, { name: 'carol', amount: 1.25, hive: 0, points: 0 }, { name: 'badadib', amount: 0.5, hive: 0, points: 0 },
    ]);
  });

  it('a failing push never undoes the funding', async () => {
    push.sendToUser.mockRejectedValueOnce(new Error('push down'));
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory' }))).toBe('opened');
    expect(await db().collection(sb.FUNDINGS).findOne({ from: 'mallory' })).toMatchObject({ status: 'credited' });
  });

  it('the creator can refuse pools from others; blocked, declined or hidden creators get none; their own money always works', async () => {
    const refusedWith = async (reason) => {
      const t = transfer({ from: 'mallory' });
      expect(await sb.creditTransfer(db(), t)).toBe('returned');
      expect(await db().collection(sb.FUNDINGS).findOne({ _id: t[1].trx_id })).toMatchObject({ status: 'returned', reason });
      expect((await db().collection(sb.PAYOUTS).findOne({ _id: `return:${t[1].trx_id}` })).memo).toContain(reason.replace(/_/g, ' '));
    };
    expect(await sb.getPrefs(db(), 'badadib')).toEqual({ acceptOthers: true });
    expect(await sb.setPrefs(db(), 'badadib', { acceptOthers: false })).toEqual({ acceptOthers: false });
    await refusedWith('creator_declined');
    expect(await sb.creditTransfer(db(), transfer())).toBe('opened');            // the creator's own
    await refusedWith('creator_declined');                                        // a top-up from others too
    await sb.setPrefs(db(), 'badadib', { acceptOthers: true });
    creatorRewardBlocked.mockResolvedValueOnce(true);
    await refusedWith('not_open_to_pools');
    contentDeclinesRewards.mockResolvedValueOnce(true);
    await refusedWith('not_open_to_pools');
    expect(contentDeclinesRewards).toHaveBeenLastCalledWith({ kind: 'video', owner: 'badadib', permlink: 'asset1' });
    isHiddenSync.mockReturnValueOnce(true);
    await refusedWith('not_open_to_pools');
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory' }))).toBe('topped_up');
    expect(push.sendToUser).toHaveBeenCalledTimes(1);
  });
});

describe('counting views', () => {
  it('each viewer once per video per day, the first sharer keeps them; crawlers and the creator\'s own link do not count', async () => {
    const b = await openBounty();
    const d1 = new Date(T0.getTime() + DAY);
    const d2 = new Date(T0.getTime() + 2 * DAY);
    await db().collection(sb.VIEWS).insertMany([
      shareView({ sharer: 'alice', key: 'v1', at: d1 }),
      shareView({ sharer: 'bob', key: 'v1', at: new Date(d1.getTime() + 1000) }), // same viewer, same day
      shareView({ sharer: 'bob', key: 'v1', at: d2 }),                           // next day: counts again
      shareView({ sharer: 'bob', key: 'v2', at: d1, signed: true }),
      shareView({ sharer: 'carol', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }),
      shareView({ sharer: 'badadib' }),
      shareView({ sharer: 'x' }),
      { ...shareView({ sharer: 'dave' }), key: '' },
      shareView({ sharer: 'erin', at: new Date(T0.getTime() - 1000) }),         // before the bounty
      shareView({ sharer: 'erin', at: new Date(T0.getTime() + 8 * DAY) }),     // after it
      shareView({ sharer: 'erin', permlink: 'other' }),
    ]);
    const t = await sb.tally(db(), b, { until: new Date(T0.getTime() + 30 * DAY) });
    expect(t.views).toBe(3);
    expect(t.weight).toBe(3); // signed in or not, a view is one view
    expect(t.sharers).toEqual([
      { sharer: 'bob', views: 2, signedViews: 1, weight: 2 },
      { sharer: 'alice', views: 1, signedViews: 0, weight: 1 },
    ]);
  });

  it('nobody who put money into the pool earns from it, even after topping up late', async () => {
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory' }))).toBe('opened');
    const at = (i) => new Date(T0.getTime() + DAY + i);
    await db().collection(sb.VIEWS).insertMany([
      shareView({ sharer: 'mallory', at: at(1) }), shareView({ sharer: 'badadib', at: at(2) }),
      shareView({ sharer: 'alice', at: at(3) }), shareView({ sharer: 'bob', at: at(4) }),
    ]);
    const until = new Date(T0.getTime() + 30 * DAY);
    let b = await db().collection(sb.BOUNTIES).findOne({});
    expect((await sb.tally(db(), b, { until })).sharers.map((s) => s.sharer)).toEqual(['alice', 'bob']);
    expect(await sb.creditTransfer(db(), transfer({ from: 'alice', amount: '0.100 HBD' }))).toBe('topped_up');
    b = await db().collection(sb.BOUNTIES).findOne({});
    expect((await sb.tally(db(), b, { until })).sharers.map((s) => s.sharer)).toEqual(['bob']);
    // A pool from before `funders` existed: the opener is the funder.
    expect(sb.fundersOf({ funder: 'zed' })).toEqual(['zed']);
    expect(sb.fundersOf({})).toEqual([]);
  });

  it('there is no cap on how many viewers one sharer brings', async () => {
    const b = await openBounty();
    const d1 = new Date(T0.getTime() + DAY);
    await db().collection(sb.VIEWS).insertMany([1, 2, 3, 4, 5].map((i) => shareView({ at: new Date(d1.getTime() + i) })));
    await db().collection(sb.VIEWS).insertOne(shareView({ at: new Date(d1.getTime() + DAY) }));
    const t = await sb.tally(db(), b, { until: new Date(T0.getTime() + 30 * DAY) });
    expect(t.sharers[0].views).toBe(6);
  });

  it('without `until`, only what has happened so far', async () => {
    const b = await openBounty();
    await db().collection(sb.VIEWS).insertOne(shareView({ at: new Date(Date.now() + DAY) }));
    await db().collection(sb.BOUNTIES).updateOne({ _id: b._id }, { $set: { startsAt: new Date(Date.now() - DAY), endsAt: new Date(Date.now() + 6 * DAY) } });
    const t = await sb.tally(db(), await db().collection(sb.BOUNTIES).findOne({ _id: b._id }));
    expect(t.views).toBe(0);
  });
});

describe('the split', () => {
  const s = (sharer, weight, views = weight) => ({ sharer, weight, views });

  it('below the per-view cap each view earns the cap; the fee is 10% of what is spent; the rest goes back', () => {
    const p = sb.plan(2, [s('bob', 30), s('alice', 10)]);
    expect(p.rewards).toEqual([
      { to: 'bob', amount: 0.15, views: 30, weight: 30 },
      { to: 'alice', amount: 0.05, views: 10, weight: 10 },
    ]);
    expect(p.paid).toBe(0.2);
    expect(p.fee).toBe(0.022);
    expect(p.refund).toBe(1.778);
  });

  it('a pool too small for the views is shared by views, and the fee is 10% of the pool', () => {
    const p = sb.plan(2, [s('bob', 600), s('alice', 200)]);
    expect(p.rewards.map((r) => r.amount)).toEqual([1.35, 0.45]);
    expect(p.paid).toBe(1.8);
    expect(p.fee).toBe(0.2);
    expect(p.refund).toBe(0);
  });

  it('crumbs under the minimum and names that are not accounts are not paid; nobody earning costs nothing', () => {
    const p = sb.plan(2, [s('bob', 10), s('tiny', 0.4), s('ghost', 10)], { valid: new Set(['bob', 'tiny']) });
    expect(p.rewards.map((r) => r.to)).toEqual(['bob']);
    expect(sb.plan(2, [])).toEqual({ rewards: [], paid: 0, fee: 0, refund: 2 });
  });

  it('the refund is split by what each funder put in, and the parts add up exactly', () => {
    expect(sb.splitRefund(1, [{ name: 'a', amount: 2 }, { name: 'b', amount: 1 }])).toEqual([{ to: 'a', amount: 0.667 }, { to: 'b', amount: 0.333 }]);
    const parts = [{ name: 'x', amount: 1 }, { name: 'y', amount: 1 }, { name: 'z', amount: 1 }, { name: 'x', amount: 0.5 }];
    const out = sb.splitRefund(2.983, parts);
    expect(out.map((r) => r.to)).toEqual(['x', 'y', 'z']);
    expect(Math.round(out.reduce((n, r) => n + r.amount, 0) * 1000)).toBe(2983);
    expect(sb.splitRefund(0, parts)).toEqual([]);
    expect(sb.splitRefund(1, [])).toEqual([]);
    // A share that rounds to nothing is not sent; its crumb went to the biggest funder.
    expect(sb.splitRefund(0.002, [{ name: 'big', amount: 100 }, { name: 'tiny', amount: 0.1 }])).toEqual([{ to: 'big', amount: 0.002 }]);
  });

  it('a single view (0.005 HBD) is enough to be paid', () => {
    expect(sb.CONFIG.minPayout).toBe(0.005);
    expect(sb.plan(2, [s('alice', 1)]).rewards).toEqual([{ to: 'alice', amount: 0.005, views: 1, weight: 1 }]);
  });
});

describe('settling', () => {
  const round = (n) => Math.round(n * 1000) / 1000;
  const fakeClient = (accounts = ['bob', 'alice']) => ({
    database: { getAccounts: jest.fn(async (names) => names.filter((n) => accounts.includes(n)).map((name) => ({ name }))) },
    broadcast: { sendOperations: jest.fn(async () => ({ id: 'tx' })) },
  });

  async function endedBounty() {
    const b = await openBounty();
    await db().collection(sb.VIEWS).insertMany([
      ...Array.from({ length: 3 }, (_, i) => shareView({ sharer: 'bob', at: new Date(T0.getTime() + DAY + i) })),
      shareView({ sharer: 'alice', signed: true }),
      shareView({ sharer: 'ghost' }),
    ]);
    return b;
  }
  const after = (b, ms = 20 * 60 * 1000) => new Date(b.endsAt.getTime() + ms);

  it('waits for the grace period after the window, then writes the rewards and the refund once', async () => {
    const b = await endedBounty();
    const client = fakeClient();
    expect(await sb.settleDue(db(), { client, now: after(b, 5 * 60 * 1000) })).toBe(0);
    expect(await sb.settleDue(db(), { client, now: after(b) })).toBe(1);
    const rows = await db().collection(sb.PAYOUTS).find({}).sort({ _id: 1 }).toArray();
    expect(rows.map((r) => [r.kind, r.to, r.amount])).toEqual([
      ['refund', 'badadib', 1.978],
      ['reward', 'alice', 0.005], // one view is enough to be paid
      ['reward', 'bob', 0.015],
    ]);
    expect(rows[1].memo).toBe('3Speak Share & earn: your reward for sharing @badadib/my-post');
    const settled = await db().collection(sb.BOUNTIES).findOne({ _id: b._id });
    expect(settled).toMatchObject({ status: 'settled', result: { views: 5, weight: 5, sharers: 2, paid: 0.02, fee: 0.002, refund: 1.978 } });
    // Run again: nothing new is planned.
    await db().collection(sb.BOUNTIES).updateOne({ _id: b._id }, { $set: { status: 'settling' } });
    await sb.settleDue(db(), { client, now: after(b) });
    expect(await db().collection(sb.PAYOUTS).countDocuments()).toBe(3);
  });

  it('the refund carries the fee off what was paid', async () => {
    const b = await endedBounty();
    await sb.settleDue(db(), { client: fakeClient(), now: after(b) });
    const refund = await db().collection(sb.PAYOUTS).findOne({ kind: 'refund' });
    const result = (await db().collection(sb.BOUNTIES).findOne({ _id: b._id })).result;
    expect(refund.amount).toBe(result.refund);
    expect(result.paid + result.fee + result.refund).toBeCloseTo(2, 3);
  });

  it('when accounts cannot be checked it tries again next run, and a half-done bounty is finished', async () => {
    const b = await endedBounty();
    const broken = { database: { getAccounts: jest.fn(async () => { throw new Error('node down'); }) } };
    expect(await sb.settleDue(db(), { client: broken, now: after(b) })).toBe(0);
    expect((await db().collection(sb.BOUNTIES).findOne({ _id: b._id })).status).toBe('settling');
    expect(await db().collection(sb.PAYOUTS).countDocuments()).toBe(0);
    expect(await sb.settleDue(db(), { client: fakeClient(), now: after(b) })).toBe(1);
    expect((await db().collection(sb.BOUNTIES).findOne({ _id: b._id })).status).toBe('settled');
  });

  it('a bounty nobody shared goes back in full', async () => {
    const b = await openBounty('3.000 HBD');
    await sb.settleDue(db(), { client: fakeClient(), now: after(b) });
    const rows = await db().collection(sb.PAYOUTS).find({}).toArray();
    expect(rows.map((r) => [r.kind, r.to, r.amount])).toEqual([['refund', 'badadib', 3]]);
  });

  it('with several funders the refund goes back to each by what they put in, once', async () => {
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory' }))).toBe('opened');
    expect(await sb.creditTransfer(db(), transfer({ from: 'carol', amount: '1.000 HBD' }))).toBe('topped_up');
    const b = await db().collection(sb.BOUNTIES).findOne({});
    await db().collection(sb.VIEWS).insertMany(Array.from({ length: 3 }, (_, i) => shareView({ sharer: 'bob', at: new Date(T0.getTime() + DAY + i) })));
    await sb.settleDue(db(), { client: fakeClient(), now: after(b) });
    const rows = await db().collection(sb.PAYOUTS).find({}).sort({ _id: 1 }).toArray();
    expect(rows.map((r) => [r._id.split(':').slice(1).join(':'), r.amount])).toEqual([
      ['refund:carol', 0.994], ['refund:mallory', 1.989], ['reward:bob', 0.015],
    ]);
    expect(rows[1].memo).toBe('3Speak Share & earn: the unused part of what you put into the pool for @badadib/my-post');
    const { result } = await db().collection(sb.BOUNTIES).findOne({ _id: b._id });
    expect(result).toMatchObject({ paid: 0.015, fee: 0.002, refund: 2.983, refunds: 2 });
    expect(round(0.994 + 1.989)).toBe(result.refund);
    await db().collection(sb.BOUNTIES).updateOne({ _id: b._id }, { $set: { status: 'settling' } });
    await sb.settleDue(db(), { client: fakeClient(), now: after(b) });
    expect(await db().collection(sb.PAYOUTS).countDocuments()).toBe(3);
  });

  it('a pool without funding rows (older data) refunds its opener', async () => {
    const b = await openBounty('3.000 HBD');
    await db().collection(sb.FUNDINGS).deleteMany({});
    await sb.settleDue(db(), { client: fakeClient(), now: after(b) });
    expect((await db().collection(sb.PAYOUTS).find({}).toArray()).map((r) => [r.to, r.amount])).toEqual([['badadib', 3]]);
  });

  it('the creator can end a pool someone else funded: it settles like any other, from that moment', async () => {
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory' }))).toBe('opened');
    const endAt = new Date(T0.getTime() + 2 * DAY);
    await db().collection(sb.VIEWS).insertMany([
      shareView({ sharer: 'bob', at: new Date(T0.getTime() + DAY) }),
      shareView({ sharer: 'bob', at: new Date(T0.getTime() + 3 * DAY) }), // after the end: not counted
    ]);
    expect(await sb.endEarly(db(), { author: 'badadib', permlink: 'my-post', by: 'carol', now: endAt })).toEqual({ ok: false, error: 'not_the_creator' });
    expect(await sb.endEarly(db(), { author: 'badadib', permlink: 'nothing', by: 'badadib', now: endAt })).toEqual({ ok: false, error: 'no_running_pool' });
    const r = await sb.endEarly(db(), { author: 'badadib', permlink: 'my-post', by: 'badadib', now: endAt });
    expect(r.ok).toBe(true);
    expect(r.bounty).toMatchObject({ endedEarly: true, endedBy: 'badadib', status: 'active' });
    expect(r.bounty.endsAt.toISOString()).toBe(endAt.toISOString());
    expect(await sb.settleDue(db(), { client: fakeClient(), now: new Date(endAt.getTime() + 5 * 60 * 1000) })).toBe(0); // grace
    expect(await sb.settleDue(db(), { client: fakeClient(), now: new Date(endAt.getTime() + 20 * 60 * 1000) })).toBe(1);
    const rows = await db().collection(sb.PAYOUTS).find({}).sort({ _id: 1 }).toArray();
    expect(rows.map((x) => [x.kind, x.to, x.amount])).toEqual([['refund', 'mallory', 1.994], ['reward', 'bob', 0.005]]);
  });

  it('a pool only the creator funded is theirs to let run', async () => {
    await openBounty();
    expect(await sb.endEarly(db(), { author: 'badadib', permlink: 'my-post', by: 'badadib' })).toEqual({ ok: false, error: 'own_pool' });
  });

  it('a new funding after the window opens a new bounty', async () => {
    const b = await openBounty();
    await sb.settleDue(db(), { client: fakeClient(), now: after(b) });
    expect(await sb.creditTransfer(db(), transfer({ at: after(b) }))).toBe('opened');
    expect(await db().collection(sb.BOUNTIES).countDocuments()).toBe(2);
  });
});

describe('paying', () => {
  async function pendingRows() {
    await db().collection(sb.PAYOUTS).insertMany([
      { _id: 'a', kind: 'reward', to: 'bob', amount: 0.06, symbol: 'HBD', memo: 'm1', status: 'pending', attempts: 0, createdAt: new Date() },
      { _id: 'b', kind: 'return', to: 'mallory', amount: 5, symbol: 'HIVE', memo: 'm2', status: 'pending', attempts: 0, createdAt: new Date() },
    ]);
  }

  it('without an active key nothing moves', async () => {
    await pendingRows();
    expect(await sb.payPending(db())).toEqual({ sent: 0, pointsPaid: 0, dryRun: true });
    expect(await db().collection(sb.PAYOUTS).countDocuments({ status: 'pending' })).toBe(2);
    await db().collection(sb.PAYOUTS).deleteMany({});
    expect(await sb.payPending(db())).toEqual({ sent: 0, pointsPaid: 0, dryRun: true });
  });

  it('sends each row once, in its own asset, from the bounty account', async () => {
    await pendingRows();
    const client = { broadcast: { sendOperations: jest.fn(async () => ({})) } };
    expect(await sb.payPending(db(), { client, key: 'k' })).toEqual({ sent: 2, pointsPaid: 0, dryRun: false });
    expect(client.broadcast.sendOperations.mock.calls.map((c) => c[0][0][1])).toEqual([
      { from: 'threespeakfund', to: 'bob', amount: '0.060 HBD', memo: 'm1' },
      { from: 'threespeakfund', to: 'mallory', amount: '5.000 HIVE', memo: 'm2' },
    ]);
    expect(await db().collection(sb.PAYOUTS).countDocuments({ status: 'paid' })).toBe(2);
    expect(await sb.payPending(db(), { client, key: 'k' })).toEqual({ sent: 0, pointsPaid: 0, dryRun: false });
  });

  it('a failing transfer is retried, then parked for a person; one cut off mid-send is parked at once', async () => {
    await pendingRows();
    await db().collection(sb.PAYOUTS).insertOne({ _id: 'c', to: 'x', amount: 1, symbol: 'HBD', status: 'sending', sendStartedAt: new Date(Date.now() - 3600000) });
    const client = { broadcast: { sendOperations: jest.fn(async () => { throw new Error('rpc down'); }) } };
    for (let i = 0; i < 3; i += 1) await sb.payPending(db(), { client, key: 'k', sentTransfersSince: async () => [] });
    const rows = await db().collection(sb.PAYOUTS).find({}).sort({ _id: 1 }).toArray();
    expect(rows.map((r) => [r._id, r.status, r.attempts])).toEqual([['a', 'review', 3], ['b', 'review', 3], ['c', 'review', undefined]]);
    expect(rows[0].lastError).toBe('rpc down');
    expect(rows[2].lastError).toMatch(/interrupted/);
  });

  /** A client whose transfers reach the chain; `garbled(op)` ones still answer with an error. */
  function chainClient(garbled = () => false) {
    const chain = [];
    let n = 0;
    const client = {
      broadcast: {
        sendOperations: jest.fn(async (ops) => {
          const op = ops[0][1];
          n += 1;
          chain.push({ trx_id: `chain-${n}`, at: Date.now(), to: op.to, amount: op.amount, memo: op.memo });
          if (garbled(op)) throw new Error('Unable to parse endpoint data');
          return { id: `chain-${n}` };
        }),
      },
    };
    const reads = [];
    const sentTransfersSince = async (account, sinceMs) => { reads.push({ account, sinceMs }); return chain.filter((t) => t.at >= sinceMs); };
    return { client, chain, reads, sentTransfersSince };
  }

  it('a transfer that landed although the node answered an error is found on chain, not sent twice', async () => {
    await pendingRows();
    const c = chainClient((op) => op.to === 'bob');
    expect(await sb.payPending(db(), { client: c.client, key: 'k', sentTransfersSince: c.sentTransfersSince })).toEqual({ sent: 1, pointsPaid: 0, dryRun: false });
    const bob = await db().collection(sb.PAYOUTS).findOne({ _id: 'a' });
    expect(bob).toMatchObject({ status: 'pending', attempts: 1, lastError: 'Unable to parse endpoint data' });
    expect(bob.firstSendAt).toBeInstanceOf(Date);
    expect(await db().collection(sb.PAYOUTS).findOne({ _id: 'b' })).toMatchObject({ status: 'paid', trxId: 'chain-2' });

    expect(await sb.payPending(db(), { client: c.client, key: 'k', sentTransfersSince: c.sentTransfersSince })).toEqual({ sent: 1, pointsPaid: 0, dryRun: false });
    expect(c.client.broadcast.sendOperations).toHaveBeenCalledTimes(2);
    expect(await db().collection(sb.PAYOUTS).findOne({ _id: 'a' })).toMatchObject({ status: 'paid', trxId: 'chain-1', attempts: 2 });
    expect(c.reads).toEqual([{ account: 'threespeakfund', sinceMs: bob.firstSendAt.getTime() - 60000 }]);
  });

  it('a same-looking transfer another row owns is not taken; a row that did not land is sent again', async () => {
    const at = new Date();
    await db().collection(sb.PAYOUTS).insertMany([
      { _id: 'one', kind: 'reward', to: 'bob', amount: 0.005, symbol: 'HBD', memo: 'same', status: 'paid', trxId: 'chain-old', attempts: 1, createdAt: at },
      { _id: 'two', kind: 'reward', to: 'bob', amount: 0.005, symbol: 'HBD', memo: 'same', status: 'pending', attempts: 1, lastError: 'timeout', firstSendAt: at, createdAt: at },
    ]);
    const c = chainClient();
    c.chain.push({ trx_id: 'chain-old', at: at.getTime(), to: 'bob', amount: '0.005 HBD', memo: 'same' });
    expect(await sb.payPending(db(), { client: c.client, key: 'k', sentTransfersSince: c.sentTransfersSince })).toEqual({ sent: 1, pointsPaid: 0, dryRun: false });
    expect(c.client.broadcast.sendOperations).toHaveBeenCalledTimes(1);
    expect(await db().collection(sb.PAYOUTS).findOne({ _id: 'two' })).toMatchObject({ status: 'paid', trxId: 'chain-1' });
  });

  it('when the chain cannot be read the row is held for the next run, nothing is sent, no attempt is counted', async () => {
    await db().collection(sb.PAYOUTS).insertOne({ _id: 'x', kind: 'reward', to: 'bob', amount: 1, symbol: 'HBD', memo: 'm', status: 'pending', attempts: 1, lastError: 'timeout', sendStartedAt: new Date(), createdAt: new Date() });
    const client = { broadcast: { sendOperations: jest.fn(async () => ({ id: 't' })) } };
    const down = async () => { throw new Error('history of @threespeakfund unavailable'); };
    expect(await sb.payPending(db(), { client, key: 'k', sentTransfersSince: down })).toEqual({ sent: 0, pointsPaid: 0, dryRun: false });
    expect(client.broadcast.sendOperations).not.toHaveBeenCalled();
    expect(await db().collection(sb.PAYOUTS).findOne({ _id: 'x' })).toMatchObject({ status: 'pending', attempts: 1, lastCheckError: expect.stringContaining('unavailable') });
  });

  it('runOnce does all three and survives each failing', async () => {
    transfersSince.mockRejectedValue(new Error('rpc'));
    await expect(sb.runOnce()).resolves.toBeUndefined();
    transfersSince.mockResolvedValue([transfer()]);
    await sb.runOnce();
    expect(await db().collection(sb.BOUNTIES).countDocuments()).toBe(1);
  });

  it('schedule starts the timer', () => {
    jest.useFakeTimers();
    const t = sb.schedule();
    expect(t).toBeTruthy();
    clearTimeout(t);
    jest.useRealTimers();
  });
});

describe('routes', () => {
  async function liveBounty({ amount = '2.000 HBD', memo = 'share-bounty @badadib/my-post' } = {}) {
    const now = new Date();
    expect(await sb.creditTransfer(db(), transfer({ amount, memo, at: new Date(now.getTime() - DAY) }))).toBe('opened');
  }

  it('the list: running bounties with views so far and what is left, hidden creators left out, cached a minute', async () => {
    await liveBounty();
    await db().collection(sb.VIEWS).insertMany([shareView({ at: new Date() }), shareView({ at: new Date(), signed: true })]);
    const r = await request(app).get('/share-bounties').expect(200);
    expect(r.body).toMatchObject({ success: true, enabled: true, account: 'threespeakfund', minHbd: 1, days: 7, feePct: 10 });
    expect(r.body.bounties).toEqual([expect.objectContaining({
      author: 'badadib', permlink: 'my-post', title: 'My post', thumbnail: 'https://img/x.jpg', short: false, funded: 2, status: 'active', views: 2, sharers: 1,
    })]);
    // 2 views at 0.005 = 0.01 paid, fee 0.001: 1.989 still up for grabs.
    expect(r.body.bounties[0].estRemaining).toBeCloseTo(1.989, 3);
    isHiddenSync.mockReturnValue(true);
    expect((await request(app).get('/share-bounties').expect(200)).body.bounties).toHaveLength(1); // cached
    router._test.reset();
    expect((await request(app).get('/share-bounties?limit=5').expect(200)).body.bounties).toEqual([]);
  });

  it('one video: the memo to fund it, and its bounty with the top sharers', async () => {
    let r = await request(app).get('/share-bounties/video/badadib/my-post').expect(200);
    expect(r.body).toMatchObject({ memo: 'share-bounty @badadib/my-post', bounty: null, minHbd: 1 });
    await liveBounty();
    await db().collection(sb.VIEWS).insertOne(shareView({ at: new Date() }));
    r = await request(app).get('/share-bounties/video/BadAdib/My-Post').expect(200);
    expect(r.body.bounty).toMatchObject({ funded: 2, views: 1, topSharers: [{ sharer: 'alice', views: 1 }] });
    await request(app).get('/share-bounties/video/x/my-post').expect(400);
    await request(app).get('/share-bounties/video/badadib/bad%20link').expect(400);
  });

  it('one sharer: what is running with their views and estimate, and what they were paid', async () => {
    await liveBounty();
    await db().collection(sb.VIEWS).insertMany([shareView({ at: new Date() }), shareView({ at: new Date(), signed: true })]);
    const old = await db().collection(sb.BOUNTIES).insertOne({ author: 'badadib', permlink: 'old-one', title: 'Old', status: 'settled' });
    await db().collection(sb.PAYOUTS).insertMany([
      { _id: 'p1', kind: 'reward', bountyId: old.insertedId, to: 'alice', amount: 0.5, status: 'paid', paidAt: new Date(), createdAt: new Date() },
      { _id: 'p2', kind: 'reward', bountyId: old.insertedId, to: 'alice', amount: 0.1, status: 'pending', createdAt: new Date(Date.now() - 1000) },
      { _id: 'p3', kind: 'refund', to: 'alice', amount: 9, status: 'paid', createdAt: new Date() },
    ]);
    const r = await request(app).get('/share-bounties/sharer/@Alice').expect(200);
    expect(r.body.active).toEqual([expect.objectContaining({ permlink: 'my-post', myViews: 2, myEstimate: 0.01 })]);
    expect(r.body.paid).toEqual([
      expect.objectContaining({ author: 'badadib', permlink: 'old-one', title: 'Old', amount: 0.5, status: 'paid' }),
      expect.objectContaining({ amount: 0.1, status: 'pending', paidAt: null }),
    ]);
    expect(r.body.totals).toEqual({ pending: 0.11, paid: 0.5 });
    const nobody = await request(app).get('/share-bounties/sharer/nobody').expect(200);
    expect(nobody.body).toMatchObject({ active: [], paid: [], totals: { pending: 0, paid: 0 } });
    await request(app).get('/share-bounties/sharer/x').expect(400);
  });

  it('a pool lists everyone who funded it, biggest first', async () => {
    const now = new Date();
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory', at: new Date(now.getTime() - DAY) }))).toBe('opened');
    expect(await sb.creditTransfer(db(), transfer({ from: 'carol', amount: '3.000 HBD', at: new Date(now.getTime() - DAY) }))).toBe('topped_up');
    const list = await request(app).get('/share-bounties').expect(200);
    expect(list.body.bounties[0]).toMatchObject({ funded: 5, endedEarly: false, funders: [{ name: 'carol', amount: 3, hive: 0, points: 0 }, { name: 'mallory', amount: 2, hive: 0, points: 0 }] });
    const one = await request(app).get('/share-bounties/video/badadib/my-post').expect(200);
    expect(one.body.bounty.funders.map((f) => f.name)).toEqual(['carol', 'mallory']);
  });

  it('one video says whether others may fund it', async () => {
    let r = await request(app).get('/share-bounties/video/badadib/my-post').expect(200);
    expect(r.body).toMatchObject({ acceptsOthers: true });
    expect(r.body.othersRefused).toBeUndefined();
    await sb.setPrefs(db(), 'badadib', { acceptOthers: false });
    r = await request(app).get('/share-bounties/video/badadib/my-post').expect(200);
    expect(r.body).toMatchObject({ acceptsOthers: false, othersRefused: 'creator_declined' });
    r = await request(app).get('/share-bounties/video/badadib/nothing-here').expect(200);
    expect(r.body).toMatchObject({ acceptsOthers: false, othersRefused: 'no_such_video' });
  });

  it('the creator setting: read by anyone, changed only by the signed-in creator', async () => {
    expect((await request(app).get('/share-bounties/prefs/BadAdib').expect(200)).body).toEqual({ success: true, account: 'badadib', acceptOthers: true });
    await request(app).get('/share-bounties/prefs/x').expect(400);
    await request(app).post('/share-bounties/prefs').send({ user: 'badadib', signature: 'forged', acceptOthers: false }).expect(401);
    await request(app).post('/share-bounties/prefs').send({ user: 'badadib', signature: 'ok', acceptOthers: 'no' }).expect(400);
    const r = await request(app).post('/share-bounties/prefs').send({ user: 'badadib', signature: 'ok', acceptOthers: false }).expect(200);
    expect(r.body).toEqual({ success: true, account: 'badadib', acceptOthers: false });
    expect((await request(app).get('/share-bounties/prefs/badadib').expect(200)).body.acceptOthers).toBe(false);
  });

  it('the creator ends a pool someone else funded on their own video', async () => {
    await request(app).post('/share-bounties/end').send({ user: 'badadib', signature: 'forged', permlink: 'my-post' }).expect(401);
    await request(app).post('/share-bounties/end').send({ user: 'badadib', signature: 'ok', permlink: 'bad link' }).expect(400);
    await request(app).post('/share-bounties/end').send({ user: 'badadib', signature: 'ok', permlink: 'my-post' }).expect(404);
    await liveBounty();
    expect((await request(app).post('/share-bounties/end').send({ user: 'badadib', signature: 'ok', permlink: 'my-post' }).expect(409)).body.error).toBe('own_pool');
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory', at: new Date() }))).toBe('topped_up');
    // Someone else cannot end it: the vouch names them, and it is not their video.
    await request(app).post('/share-bounties/end').send({ user: 'mallory', signature: 'ok', permlink: 'my-post' }).expect(404);
    const r = await request(app).post('/share-bounties/end').send({ user: 'badadib', signature: 'ok', permlink: 'my-post' }).expect(200);
    expect(r.body.bounty).toMatchObject({ endedEarly: true, permlink: 'my-post' });
  });

  it('the bell: someone else funded your video (your own fundings are not news)', async () => {
    const now = new Date();
    expect(await sb.creditTransfer(db(), transfer({ at: new Date(now.getTime() - 2 * DAY) }))).toBe('opened');
    expect(await sb.creditTransfer(db(), transfer({ from: 'mallory', amount: '1.500 HBD', at: new Date(now.getTime() - DAY), txid: 'tx-m' }))).toBe('topped_up');
    const items = await router.fundingSource({ user: 'badadib', now: now.getTime() });
    expect(items).toEqual([{
      id: 'share-funded:tx-m', type: 'share_funded', actor: 'mallory', title: 'My post', url: '/watch?v=badadib/my-post',
      thumbnail: 'https://img/x.jpg', at: new Date(now.getTime() - DAY).toISOString().slice(0, 19) + '.000Z',
      author: 'badadib', permlink: 'my-post', amount: 1.5, symbol: 'HBD',
    }]);
    expect(await router.fundingSource({ user: 'mallory', now: now.getTime() })).toEqual([]);
    expect(await router.fundingSource({ user: 'badadib', now: now.getTime() + 30 * DAY })).toEqual([]);
  });

  it('a claim scans the chain now, at most once per 15 s, and answers with the bounty', async () => {
    transfersSince.mockResolvedValue([transfer({ at: new Date(Date.now() - 60000) })]);
    let r = await request(app).post('/share-bounties/claim').send({ author: 'badadib', permlink: 'my-post' }).expect(200);
    expect(r.body).toMatchObject({ found: true, bounty: { funded: 2 } });
    r = await request(app).post('/share-bounties/claim').send({ author: 'badadib', permlink: 'old-one' }).expect(200);
    expect(r.body).toEqual({ success: true, found: false, bounty: null });
    expect(transfersSince).toHaveBeenCalledTimes(1);
    await request(app).post('/share-bounties/claim').send({ author: 'badadib' }).expect(400);
  });

  it('a chain that cannot be read is a 502 for a claim', async () => {
    transfersSince.mockRejectedValue(new Error('rpc'));
    await request(app).post('/share-bounties/claim').send({ author: 'badadib', permlink: 'my-post' }).expect(502);
  });

  it('a database failure is a 500, not a crash', async () => {
    const spy = jest.spyOn(sb, 'tally').mockRejectedValue(new Error('boom'));
    await liveBounty();
    await request(app).get('/share-bounties').expect(500);
    await request(app).get('/share-bounties/video/badadib/my-post').expect(500);
    await db().collection(sb.VIEWS).insertOne(shareView({ at: new Date() }));
    await request(app).get('/share-bounties/sharer/alice').expect(500);
    spy.mockRestore();
  });
});

describe('switched off', () => {
  it('every route answers empty, a claim is refused, and no timer runs', async () => {
    let off;
    let offRouter;
    jest.isolateModules(() => {
      const saved = process.env.SHARE_BOUNTIES_ENABLED;
      delete process.env.SHARE_BOUNTIES_ENABLED;
      off = require('../services/shareBounties');
      offRouter = require('../routes/shareBounties');
      process.env.SHARE_BOUNTIES_ENABLED = saved;
    });
    const offApp = buildApp(['/', offRouter]);
    expect((await request(offApp).get('/share-bounties').expect(200)).body).toMatchObject({ enabled: false, bounties: [] });
    expect((await request(offApp).get('/share-bounties/video/badadib/my-post').expect(200)).body).toMatchObject({ enabled: false, bounty: null, memo: 'share-bounty @badadib/my-post' });
    expect((await request(offApp).get('/share-bounties/sharer/alice').expect(200)).body).toMatchObject({ active: [], paid: [] });
    await request(offApp).post('/share-bounties/claim').send({ author: 'badadib', permlink: 'my-post' }).expect(503);
    await request(offApp).post('/share-bounties/end').send({ user: 'badadib', signature: 'ok', permlink: 'my-post' }).expect(503);
    expect((await request(offApp).get('/share-bounties/video/badadib/my-post').expect(200)).body.acceptsOthers).toBe(false);
    expect(await offRouter.fundingSource({ user: 'badadib' })).toEqual([]);
    expect(off.schedule()).toBeNull();
    await off.runOnce();
    expect(transfersSince).not.toHaveBeenCalled();
  });
});
