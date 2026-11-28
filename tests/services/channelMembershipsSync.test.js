/**
 * Channel memberships sync (services/channelMembershipsSync.js): who ends up in
 * channel-memberships and playlist-purchases after a run, given Okinoko Hasura rows
 * (stubbed fetch). Only offers a channel listed AND provides count; lapsed subs go
 * inactive; a Hasura outage changes nothing.
 */
process.env.MEMBERSHIPS_ENABLED = 'true';

const testDb = require('../helpers/db');
const { NOW, HOUR, DAY, ago, ahead, fakeFetch } = require('./_fixtures');
const { syncChannelMemberships } = require('../../services/channelMembershipsSync');

const db = testDb.use();
const members = () => db().collection('channel-memberships');
const purchases = () => db().collection('playlist-purchases');
const HASURA = 'https://api.okinoko.io/hasura/v1/graphql';
const TOKEN = 'token:vsc1BjSH1ed6mATyc9gCeJSuHW9PERd2x1Bv7p';

const REAL_TIMERS = ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'];

// Hasura state, per table.
let offers;
let subs;
let history;
let onetime;
let realFetch;
let queries;
const answer = (_url, init) => {
  const { query, variables } = JSON.parse(init.body);
  queries.push({ query, variables });
  if (query.includes('oki_subs_offer_current')) return { body: { data: { rows: offers.filter((o) => variables.ids.includes(o.id)) } } };
  if (query.includes('oki_subs_subscription_current')) return { body: { data: { rows: subs.filter((s) => variables.ids.includes(s.offer_id)) } } };
  if (query.includes('oki_subs_subscriber_history')) return { body: { data: { rows: history } } };
  if (query.includes('oki_subs_onetime_purchases')) {
    return { body: { data: { rows: onetime.filter((p) => variables.ids.includes(p.offer_id) && p.indexer_ts > variables.after) } } };
  }
  throw new Error(`unexpected query ${query}`);
};

const unix = (d) => Math.floor(d.getTime() / 1000);
const hasuraTs = (d) => d.toISOString().slice(0, 19);
const offer = (id, provider, asset = 'hbd', type = 'subscription') => ({ id, provider: `hive:${provider}`, asset, type, state: 'active' });
const sub = (who, offerId, extra = {}) => ({
  subscriber: `hive:${who}`, offer_id: offerId, asset: 'hbd', interval: 'monthly', status: 'active', next_billing_at: unix(ahead(20 * DAY)), ...extra,
});
const started = (who, offerId, at) => ({ subscriber: `hive:${who}`, offer_id: offerId, event: 'started', indexer_ts: hasuraTs(at) });
const settings = (channel, offerIds, extra = {}) => ({
  channel, enabled: true, offers: offerIds.map((offerId) => ({ offerId, asset: 'hbd', intervals: [{ interval: 'monthly', price: 5 }] })), ...extra,
});

beforeEach(async () => {
  jest.useFakeTimers({ now: NOW, doNotFake: REAL_TIMERS });
  offers = [offer(10, 'alice'), offer(11, 'alice', TOKEN), offer(12, 'mallory'), offer(20, 'alice', 'hbd', 'one_time'), offer(21, 'mallory', 'hbd', 'one_time')];
  subs = [];
  history = [];
  onetime = [];
  queries = [];
  realFetch = global.fetch;
  global.fetch = fakeFetch([[HASURA, answer]]);
  await db().collection('channel-membership-settings').insertMany([settings('alice', [10, 11]), settings('carol', [12])]);
});
afterEach(() => {
  global.fetch = realFetch;
  jest.useRealTimers();
});

describe('memberships from subscriptions', () => {
  test('native and token subscribers to the channel\'s own offers become members', async () => {
    subs = [sub('bob', 10), sub('dave', 11, { asset: TOKEN, interval: 'yearly', next_billing_at: unix(ahead(300 * DAY)) })];
    history = [started('bob', 10, ago(40 * DAY)), started('dave', 11, ago(5 * DAY))];

    const run = await syncChannelMemberships();

    expect(run).toMatchObject({ channels: 2, active: 2, joined: 2, ended: 0, errors: 0 });
    expect(await members().findOne({ member: 'bob' }, { projection: { _id: 0, createdAt: 0 } })).toEqual({
      channel: 'alice', member: 'bob', offerId: 10, asset: 'hbd', interval: 'monthly',
      since: ago(40 * DAY), months: 1, paidUntil: new Date(unix(ahead(20 * DAY)) * 1000),
      active: true, source: 'subs', updatedAt: NOW, activatedAt: NOW,
    });
    expect(await members().findOne({ member: 'dave' })).toMatchObject({ channel: 'alice', asset: TOKEN, interval: 'yearly', months: 0 });
  });

  test('an offer whose provider is another account unlocks nothing, even when listed', async () => {
    subs = [sub('erin', 12)];
    await syncChannelMemberships();
    expect(await members().countDocuments()).toBe(0);
    // The foreign offer's subscriptions are never even asked for.
    const subsQuery = queries.find((q) => q.query.includes('oki_subs_subscription_current'));
    expect(subsQuery.variables.ids).toEqual([10, 11]);
  });

  test('an offer no enabled channel lists is not read', async () => {
    await db().collection('channel-membership-settings').updateOne({ channel: 'alice' }, { $set: { enabled: false } });
    subs = [sub('bob', 10)];
    await syncChannelMemberships();
    expect(await members().countDocuments()).toBe(0);
  });

  test.each([
    ['status inactive', { status: 'inactive', next_billing_at: 0 }],
    ['next billing more than the grace period ago', { next_billing_at: unix(ago(3 * DAY)) }],
  ])('a sub with %s is no membership', async (_label, extra) => {
    subs = [sub('gina', 10, extra)];
    await syncChannelMemberships();
    expect(await members().countDocuments()).toBe(0);
  });

  test('a sub just past next billing (collection pending) still counts inside the grace period', async () => {
    subs = [sub('hank', 10, { next_billing_at: unix(ago(2 * HOUR)) })];
    await syncChannelMemberships();
    expect(await members().findOne({ member: 'hank' })).toMatchObject({ active: true });
  });

  test('a lapsed sub turns the membership inactive; rejoining starts a new run of months', async () => {
    subs = [sub('bob', 10)];
    history = [started('bob', 10, ago(70 * DAY))];
    await syncChannelMemberships();
    expect(await members().findOne({ member: 'bob' })).toMatchObject({ active: true, months: 2 });

    subs = [sub('bob', 10, { status: 'inactive', next_billing_at: 0 })];
    const lapsed = await syncChannelMemberships();
    expect(lapsed).toMatchObject({ active: 0, ended: 1 });
    expect(await members().findOne({ member: 'bob' })).toMatchObject({ active: false, endedAt: NOW });

    subs = [sub('bob', 10)];
    history = [{ ...started('bob', 10, ago(HOUR)), event: 'reactivated' }, started('bob', 10, ago(70 * DAY))];
    const back = await syncChannelMemberships();
    expect(back.joined).toBe(1);
    const row = await members().findOne({ member: 'bob' });
    expect(row).toMatchObject({ active: true, since: ago(HOUR), months: 0, activatedAt: NOW });
    expect(row).not.toHaveProperty('endedAt');
    expect(await members().countDocuments()).toBe(1);
  });

  test('a member who stays keeps their since, and the months move on', async () => {
    subs = [sub('bob', 10)];
    history = [started('bob', 10, ago(25 * DAY))];
    await syncChannelMemberships();
    jest.setSystemTime(ahead(10 * DAY));
    history = [];
    const run = await syncChannelMemberships();
    expect(run.joined).toBe(0);
    expect(await members().findOne({ member: 'bob' })).toMatchObject({ since: ago(25 * DAY), months: 1, activatedAt: NOW });
  });

  test('two subs to one channel make one row, the one paid furthest ahead', async () => {
    subs = [sub('bob', 10), sub('bob', 11, { asset: TOKEN, next_billing_at: unix(ahead(90 * DAY)) })];
    await syncChannelMemberships();
    expect(await members().find({ member: 'bob' }).toArray()).toEqual([expect.objectContaining({ offerId: 11, asset: TOKEN })]);
  });

  test('accounts that asked to be erased are not synced back', async () => {
    await db().collection('gdpr-suppressed').insertOne({ _id: 'zed', suppressedAt: NOW });
    subs = [sub('zed', 10), sub('bob', 10)];
    await syncChannelMemberships();
    expect((await members().find().toArray()).map((r) => r.member)).toEqual(['bob']);
  });

  test('a Hasura outage changes nothing', async () => {
    await members().insertOne({ channel: 'alice', member: 'bob', active: true, source: 'subs', since: ago(DAY) });
    global.fetch = fakeFetch([[HASURA, () => ({ status: 503, body: 'down' })]]);
    const run = await syncChannelMemberships();
    expect(run.errors).toBe(1);
    expect(await members().findOne({ member: 'bob' })).toMatchObject({ active: true });
  });

  test('switched off (MEMBERSHIPS_ENABLED not true) it does nothing at all', async () => {
    process.env.MEMBERSHIPS_ENABLED = 'false';
    try {
      expect(await syncChannelMemberships()).toMatchObject({ skipped: true });
      expect(queries).toHaveLength(0);
    } finally {
      process.env.MEMBERSHIPS_ENABLED = 'true';
    }
  });
});

describe('paid playlist purchases', () => {
  beforeEach(async () => {
    await db().collection('paid-playlists').insertMany([
      { playlistId: 'playlist-0001', channel: 'alice', offerId: 20, asset: 'hbd', price: 3 },
      { playlistId: 'playlist-0002', channel: 'carol', offerId: 21, asset: 'hbd', price: 3 },
    ]);
  });
  const paidEvent = (who, offerId, at, n = 1) => ({
    buyer: `hive:${who}`, offer_id: offerId, provider: offers.find((o) => o.id === offerId).provider,
    asset: 'hbd', amount: 3, indexer_ts: hasuraTs(at), indexer_tx_hash: `trx${n}`,
  });

  test('an offer-paid event for the channel\'s own one-time offer is a lifetime purchase', async () => {
    onetime = [paidEvent('bob', 20, ago(HOUR))];
    const run = await syncChannelMemberships();
    expect(run.purchases).toBe(1);
    expect(await purchases().findOne({}, { projection: { _id: 0 } })).toEqual({
      playlistId: 'playlist-0001', buyer: 'bob', channel: 'alice', offerId: 20, asset: 'hbd', amount: 3, trxId: 'trx1', at: ago(HOUR),
    });
  });

  test('a playlist whose offer belongs to someone else records nothing', async () => {
    onetime = [paidEvent('bob', 21, ago(HOUR))];
    await syncChannelMemberships();
    expect(await purchases().countDocuments()).toBe(0);
  });

  test('re-reading the same events is harmless, and later runs only ask for newer ones', async () => {
    onetime = [paidEvent('bob', 20, ago(3 * HOUR)), paidEvent('bob', 20, ago(2 * HOUR), 2)];
    await syncChannelMemberships();
    await syncChannelMemberships();
    expect(await purchases().find().toArray()).toEqual([expect.objectContaining({ buyer: 'bob', trxId: 'trx1' })]);
    const asks = queries.filter((q) => q.query.includes('oki_subs_onetime_purchases'));
    expect(asks[0].variables.after).toBe('1970-01-01T00:00:00');
    expect(asks[1].variables.after).toBe(hasuraTs(ago(4 * HOUR)));
  });

  test('lapsing membership never takes a bought playlist away', async () => {
    subs = [sub('bob', 10)];
    onetime = [paidEvent('bob', 20, ago(HOUR))];
    await syncChannelMemberships();
    subs = [];
    await syncChannelMemberships();
    expect(await members().findOne({ member: 'bob' })).toMatchObject({ active: false });
    expect(await purchases().countDocuments({ buyer: 'bob' })).toBe(1);
  });
});

describe('indexes (built by connectToMongo while MEMBERSHIPS_ENABLED is on)', () => {
  test('one row per (channel, member), per (playlist, buyer), per playlist', async () => {
    await require('../../utils/memberships').ensureMembershipIndexes(db()); // idempotent; connectToMongo does not wait for its builds
    const names = async (coll) => (await db().collection(coll).listIndexes().toArray()).map((i) => i.name);
    expect(await names('channel-memberships')).toEqual(expect.arrayContaining(['cm_channel_member_unique', 'cm_member_active', 'cm_channel_active_since', 'cm_activated']));
    expect(await names('channel-membership-settings')).toEqual(expect.arrayContaining(['cms_channel_unique']));
    expect(await names('paid-playlists')).toEqual(expect.arrayContaining(['pp_playlist_unique', 'pp_channel', 'pp_offer']));
    expect(await names('playlist-purchases')).toEqual(expect.arrayContaining(['ppu_playlist_buyer_unique', 'ppu_buyer', 'ppu_at']));
    expect(await names('paid-posts')).toEqual(expect.arrayContaining(['ppo_video_unique', 'ppo_offer_unique', 'ppo_author_permlink', 'ppo_channel']));
    expect(await names('post-purchases')).toEqual(expect.arrayContaining(['pop_video_buyer_unique', 'pop_buyer', 'pop_at']));
    await members().insertOne({ channel: 'alice', member: 'bob' });
    await expect(members().insertOne({ channel: 'alice', member: 'bob' })).rejects.toThrow(/duplicate key/);
  });
});

describe('one-time post purchases', () => {
  beforeEach(async () => {
    offers.push(offer(30, 'alice', TOKEN, 'one_time'), offer(31, 'mallory', 'hbd', 'one_time'));
    await db().collection('paid-posts').insertMany([
      { videoId: 'asset01', author: 'alice', permlink: 'my-post', channel: 'alice', offerId: 30, asset: TOKEN, price: 250 },
      { videoId: 'asset09', author: 'carol', permlink: 'her-post', channel: 'carol', offerId: 31, asset: 'hbd', price: 1 },
    ]);
  });
  const paid = (who, offerId, n = 1) => ({
    buyer: `hive:${who}`, offer_id: offerId, provider: offers.find((o) => o.id === offerId).provider,
    asset: offers.find((o) => o.id === offerId).asset, amount: '250.000', indexer_ts: hasuraTs(ago(HOUR)), indexer_tx_hash: `ptrx${n}`,
  });
  const postPurchases = () => db().collection('post-purchases');

  test('a buyer of the author\'s own one-time offer unlocks the post, no membership needed', async () => {
    onetime = [paid('walkin', 30)];
    const run = await syncChannelMemberships();
    expect(run.purchases).toBe(1);
    expect(await postPurchases().findOne({}, { projection: { _id: 0 } })).toEqual({
      videoId: 'asset01', buyer: 'walkin', channel: 'alice', offerId: 30, asset: TOKEN, amount: 250, trxId: 'ptrx1', at: ago(HOUR),
    });
    expect(await members().countDocuments()).toBe(0);
  });

  test('an offer provided by someone else unlocks nothing', async () => {
    onetime = [paid('walkin', 31)];
    await syncChannelMemberships();
    expect(await postPurchases().countDocuments()).toBe(0);
  });

  test('paying twice keeps one row (the first)', async () => {
    onetime = [paid('walkin', 30, 1), { ...paid('walkin', 30, 2), indexer_ts: hasuraTs(ago(30 * 60 * 1000)) }];
    await syncChannelMemberships();
    await syncChannelMemberships();
    expect(await postPurchases().find().toArray()).toEqual([expect.objectContaining({ trxId: 'ptrx1' })]);
  });

  test('post and playlist purchases are kept apart', async () => {
    await db().collection('paid-playlists').insertOne({ playlistId: 'playlist-0001', channel: 'alice', offerId: 20, asset: 'hbd', price: 3 });
    onetime = [paid('walkin', 30), { ...paid('pat', 20, 2), provider: 'hive:alice' }];
    const run = await syncChannelMemberships();
    expect(run.purchases).toBe(2);
    expect((await postPurchases().find().toArray()).map((r) => r.buyer)).toEqual(['walkin']);
    expect((await purchases().find().toArray()).map((r) => r.buyer)).toEqual(['pat']);
  });
});
