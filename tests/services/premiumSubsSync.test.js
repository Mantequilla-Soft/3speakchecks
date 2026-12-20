/**
 * Premium sync from Okinoko subscriptions (services/premiumSubsSync.js): who ends
 * up with embed-users.premium after a run, given recurring subs and one-time
 * passes from Hasura (stubbed fetch). Rows the sync does not own (manual grants,
 * other sources) must never be touched, and a Hasura outage must change nothing.
 */
const { Collection } = require('mongodb');
const testDb = require('../helpers/db');
const { NOW, MINUTE, HOUR, DAY, ago, ahead, fakeFetch } = require('./_fixtures');
const { syncPremiumFromSubs } = require('../../services/premiumSubsSync');

const db = testDb.use();
const users = () => db().collection('embed-users');
const HASURA = 'https://api.okinoko.io/hasura/v1/graphql';

const REAL_TIMERS = ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'];

/** Hasura answers: `subs` rows for the subscription query, `passes` rows for the one-time query. */
let subs;
let passes;
let realFetch;
function hasura(handler) {
  global.fetch = fakeFetch([[HASURA, handler]]);
}
const answer = (_url, init) => {
  const { query } = JSON.parse(init.body);
  return { body: { data: { rows: query.includes('oki_subs_subscription_current') ? subs : passes } } };
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: REAL_TIMERS });
  subs = [];
  passes = [];
  realFetch = global.fetch;
  hasura(answer);
});
afterEach(() => {
  global.fetch = realFetch;
  jest.useRealTimers();
});

// The indexer gives next_billing_at as unix seconds.
const unix = (d) => Math.floor(d.getTime() / 1000);
const sub = (who, extra = {}) => ({ subscriber: `hive:${who}`, offer_id: 5, status: 'active', next_billing_at: unix(ahead(10 * DAY)), ...extra });
const pass = (who, boughtAt) => ({ buyer: `hive:${who}`, offer_id: 4, indexer_ts: boughtAt.toISOString() });

describe('promoting', () => {
  test('a recurring subscriber becomes premium with no expiry; a new user row is created', async () => {
    subs = [sub('Alice')];

    const run = await syncPremiumFromSubs();

    expect(run).toEqual({ active: 1, promoted: 1, demoted: 0, expiredTrials: 0, expiredPoints: 0, expiredGifts: 0, errors: 0 });
    const row = await users().findOne({ username: 'alice' });
    expect(row).toMatchObject({ username: 'alice', premium: true, premium_source: 'subs', premium_synced_at: NOW, banned: false });
    expect(row).not.toHaveProperty('premium_expires_at');
  });

  test('a one-time pass grants premium until 24h after the latest purchase', async () => {
    passes = [pass('bob', ago(2 * HOUR)), pass('bob', ago(20 * HOUR))];

    await syncPremiumFromSubs();

    expect(await users().findOne({ username: 'bob' })).toMatchObject({
      premium: true, premium_source: 'subs', premium_expires_at: new Date(NOW - 2 * HOUR + DAY),
    });
  });

  test('asks Hasura for the configured offers and a cutoff of now minus the pass validity', async () => {
    await syncPremiumFromSubs();
    const bodies = global.fetch.calls.map((c) => JSON.parse(c.init.body).variables);
    expect(bodies).toEqual(expect.arrayContaining([
      { offerIds: [5] },
      { offerIds: [4], cutoff: ago(DAY).toISOString() },
    ]));
  });

  test('a recurring sub beats a pass, and upgrading clears the old pass expiry', async () => {
    await users().insertOne({ username: 'carol', premium: true, premium_source: 'subs', premium_expires_at: ahead(HOUR) });
    subs = [sub('carol')];
    passes = [pass('carol', ago(HOUR))];

    await syncPremiumFromSubs();

    const row = await users().findOne({ username: 'carol' });
    expect(row.premium).toBe(true);
    expect(row).not.toHaveProperty('premium_expires_at');
  });

  test('an existing user keeps their other fields, and is not un-banned', async () => {
    await users().insertOne({ username: 'dave', banned: true, upload_limit: 10 });
    subs = [sub('dave')];
    await syncPremiumFromSubs();
    expect(await users().findOne({ username: 'dave' })).toMatchObject({ banned: true, upload_limit: 10, premium: true });
  });

  test.each([
    ['a non-Hive subscriber', sub('x', { subscriber: 'evm:0xabc' })],
    ['an empty Hive name', sub('x', { subscriber: 'hive:' })],
    ['a subscription billed longer ago than the renewal grace', sub('erin', { next_billing_at: unix(ago(DAY)) })],
  ])('ignores %s', async (_name, row) => {
    subs = [row];
    expect((await syncPremiumFromSubs()).active).toBe(0);
    expect(await users().countDocuments()).toBe(0);
  });

  test('a sub with no billing date (null or 0) counts as active; a pass with a junk timestamp does not', async () => {
    subs = [sub('frank', { next_billing_at: null }), sub('hank', { next_billing_at: 0 })];
    passes = [{ buyer: 'hive:gina', indexer_ts: 'not a date' }, { buyer: 'evm:0x1', indexer_ts: NOW.toISOString() }];
    await syncPremiumFromSubs();
    expect((await users().distinct('username')).sort()).toEqual(['frank', 'hank']);
  });

  test('running twice leaves the same rows (one per user, same fields)', async () => {
    subs = [sub('alice')];
    passes = [pass('bob', ago(HOUR))];
    await syncPremiumFromSubs();
    const first = await users().find({}, { projection: { _id: 0 } }).sort({ username: 1 }).toArray();
    await syncPremiumFromSubs();
    expect(await users().find({}, { projection: { _id: 0 } }).sort({ username: 1 }).toArray()).toEqual(first);
  });
});

describe('renewal grace (a due sub keeps Pro until a collect run bills it)', () => {
  const ENV = ['COLLECT_SUBS_INTERVAL_HOURS', 'PREMIUM_RENEWAL_GRACE_HOURS'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    ENV.forEach((k) => delete process.env[k]);
  });
  afterEach(() => {
    ENV.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
  });

  /** How many subs are active when the one sub's billing date was `billedAgo` ms ago. */
  const activeWith = async (billedAgo) => {
    subs = [sub('paid', { next_billing_at: unix(ago(billedAgo)) })];
    return (await syncPremiumFromSubs()).active;
  };

  test('reads the indexer unix seconds: a billing date days ago is dropped, one ahead is kept', async () => {
    expect(await activeWith(10 * DAY)).toBe(0);
    expect(await activeWith(-10 * DAY)).toBe(1);
  });

  test('with collect runs every 12h a sub billed 24h ago is still Pro, one billed 26h ago is not', async () => {
    process.env.COLLECT_SUBS_INTERVAL_HOURS = '12';
    expect(await activeWith(24 * HOUR)).toBe(1);
    expect(await activeWith(26 * HOUR)).toBe(0);
  });

  test('without COLLECT_SUBS_INTERVAL_HOURS it follows the collect default of 1h: 3h of grace', async () => {
    expect(await activeWith(3 * HOUR - MINUTE)).toBe(1);
    expect(await activeWith(3 * HOUR + MINUTE)).toBe(0);
  });

  test('PREMIUM_RENEWAL_GRACE_HOURS overrides it, and 0 means no grace', async () => {
    process.env.COLLECT_SUBS_INTERVAL_HOURS = '12';
    process.env.PREMIUM_RENEWAL_GRACE_HOURS = '48';
    expect(await activeWith(47 * HOUR)).toBe(1);
    process.env.PREMIUM_RENEWAL_GRACE_HOURS = '0';
    expect(await activeWith(MINUTE)).toBe(0);
  });

  test('junk settings fall back to the default', async () => {
    process.env.COLLECT_SUBS_INTERVAL_HOURS = 'soon';
    process.env.PREMIUM_RENEWAL_GRACE_HOURS = '-5';
    expect(await activeWith(2 * HOUR)).toBe(1);
    expect(await activeWith(4 * HOUR)).toBe(0);
  });

  test('a subscriber who is already Pro keeps it while their renewal waits for the collect run', async () => {
    process.env.COLLECT_SUBS_INTERVAL_HOURS = '12';
    await users().insertOne({ username: 'paid', premium: true, premium_source: 'subs' });
    subs = [sub('paid', { next_billing_at: unix(ago(HOUR)) })];

    expect(await syncPremiumFromSubs()).toMatchObject({ active: 1, demoted: 0 });
    expect(await users().findOne({ username: 'paid' })).toMatchObject({ premium: true, premium_source: 'subs' });
  });

  test('an ISO billing date is read the same way', async () => {
    subs = [sub('recent', { next_billing_at: ago(2 * HOUR).toISOString() }), sub('old', { next_billing_at: ago(DAY).toISOString() })];
    await syncPremiumFromSubs();
    expect(await users().distinct('username')).toEqual(['recent']);
  });
});

describe('demoting', () => {
  test('a sync-managed user who is no longer active loses premium and the sync tags', async () => {
    await users().insertOne({ username: 'lapsed', premium: true, premium_source: 'subs', premium_expires_at: ago(HOUR) });

    const run = await syncPremiumFromSubs();

    expect(run.demoted).toBe(1);
    const row = await users().findOne({ username: 'lapsed' });
    expect(row).toMatchObject({ premium: false, premium_synced_at: NOW });
    expect(row).not.toHaveProperty('premium_source');
    expect(row).not.toHaveProperty('premium_expires_at');
  });

  test('manual grants and other sources are never demoted', async () => {
    await users().insertMany([
      { username: 'manual', premium: true },
      { username: 'partner', premium: true, premium_source: 'partner-deal' },
    ]);
    const run = await syncPremiumFromSubs();
    expect(run.demoted).toBe(0);
    expect(await users().countDocuments({ premium: true })).toBe(2);
  });

  test('other-source grants are left untouched by a subscription; a trial user who pays is taken over', async () => {
    await users().insertMany([
      { username: 'partner', premium: true, premium_source: 'partner-deal', premium_expires_at: ahead(DAY) },
      { username: 'trial', premium: true, premium_source: 'testing', premium_expires_at: ago(1000), testing_started: ago(DAY) },
      { username: 'former', premium: false },
    ]);
    subs = [sub('partner'), sub('trial'), sub('former')];

    const run = await syncPremiumFromSubs();

    expect(run).toMatchObject({ promoted: 2, expiredTrials: 0 });
    expect(await users().findOne({ username: 'partner' }, { projection: { _id: 0 } }))
      .toEqual({ username: 'partner', premium: true, premium_source: 'partner-deal', premium_expires_at: ahead(DAY) });
    const trial = await users().findOne({ username: 'trial' });
    expect(trial).toMatchObject({ premium: true, premium_source: 'subs', testing_started: ago(DAY) });
    expect(trial).not.toHaveProperty('premium_expires_at');
    expect(await users().findOne({ username: 'former' })).toMatchObject({ premium: true, premium_source: 'subs' });
  });

  test('an expired Pro trial is switched off but keeps testing_started; a running one stays', async () => {
    await users().insertMany([
      { username: 'trial-done', premium: true, premium_source: 'testing', premium_expires_at: ago(1000), testing_started: ago(DAY) },
      { username: 'trial-on', premium: true, premium_source: 'testing', premium_expires_at: ahead(HOUR), testing_started: ago(HOUR) },
    ]);

    const run = await syncPremiumFromSubs();

    expect(run.expiredTrials).toBe(1);
    const done = await users().findOne({ username: 'trial-done' });
    expect(done).toMatchObject({ premium: false, testing_started: ago(DAY) });
    expect(done).not.toHaveProperty('premium_source');
    expect((await users().findOne({ username: 'trial-on' })).premium).toBe(true);
  });

  test('an expired points day pass is switched off; a running one, and subs rows, are not', async () => {
    await users().insertMany([
      { username: 'pass-done', premium: true, premium_source: 'points', premium_expires_at: ago(1000) },
      { username: 'pass-on', premium: true, premium_source: 'points', premium_expires_at: ahead(HOUR) },
      { username: 'subbed', premium: true, premium_source: 'subs', premium_expires_at: ago(1000) },
    ]);
    subs = [sub('subbed')];

    const run = await syncPremiumFromSubs();

    expect(run).toMatchObject({ expiredPoints: 1, expiredTrials: 0, demoted: 0 });
    const done = await users().findOne({ username: 'pass-done' });
    expect(done.premium).toBe(false);
    expect(done).not.toHaveProperty('premium_source');
    expect(done).not.toHaveProperty('premium_expires_at');
    expect(await users().findOne({ username: 'pass-on' })).toMatchObject({ premium: true, premium_source: 'points' });
    expect(await users().findOne({ username: 'subbed' })).toMatchObject({ premium: true, premium_source: 'subs' });
  });

  test('a real subscription takes over a points day pass; a one-time pass only when it ends later', async () => {
    await users().insertMany([
      { username: 'upgrader', premium: true, premium_source: 'points', premium_expires_at: ahead(HOUR) },
      { username: 'short-pass', premium: true, premium_source: 'points', premium_expires_at: ahead(2 * HOUR) },
      { username: 'long-pass', premium: true, premium_source: 'points', premium_expires_at: ahead(2 * DAY) },
    ]);
    subs = [sub('upgrader')];
    passes = [pass('short-pass', ago(HOUR)), pass('long-pass', ago(HOUR))];

    await syncPremiumFromSubs();

    const upgrader = await users().findOne({ username: 'upgrader' });
    expect(upgrader).toMatchObject({ premium: true, premium_source: 'subs' });
    expect(upgrader).not.toHaveProperty('premium_expires_at');
    expect(await users().findOne({ username: 'short-pass' }))
      .toMatchObject({ premium: true, premium_source: 'subs', premium_expires_at: ahead(DAY - HOUR) });
    expect(await users().findOne({ username: 'long-pass' }))
      .toMatchObject({ premium: true, premium_source: 'points', premium_expires_at: ahead(2 * DAY) });
  });

  test('an expired gifted Pro day is switched off like a points day pass; a running one stays', async () => {
    await users().insertMany([
      { username: 'gift-done', premium: true, premium_source: 'gift', premium_expires_at: ago(1000), premium_gift_from: 'giver' },
      { username: 'gift-on', premium: true, premium_source: 'gift', premium_expires_at: ahead(HOUR), premium_gift_from: 'giver' },
    ]);

    const run = await syncPremiumFromSubs();

    expect(run).toMatchObject({ expiredGifts: 1, expiredPoints: 0, expiredTrials: 0, demoted: 0 });
    const done = await users().findOne({ username: 'gift-done' }, { projection: { _id: 0 } });
    expect(done).toEqual({ username: 'gift-done', premium: false, premium_synced_at: NOW });
    expect(await users().findOne({ username: 'gift-on' }))
      .toMatchObject({ premium: true, premium_source: 'gift', premium_expires_at: ahead(HOUR), premium_gift_from: 'giver' });
  });

  test('a real subscription takes over a gifted Pro day; a one-time pass only when it ends later', async () => {
    await users().insertMany([
      { username: 'gift-sub', premium: true, premium_source: 'gift', premium_expires_at: ahead(HOUR), premium_gift_from: 'giver' },
      { username: 'gift-short', premium: true, premium_source: 'gift', premium_expires_at: ahead(2 * HOUR), premium_gift_from: 'giver' },
      { username: 'gift-long', premium: true, premium_source: 'gift', premium_expires_at: ahead(2 * DAY), premium_gift_from: 'giver' },
    ]);
    subs = [sub('gift-sub')];
    passes = [pass('gift-short', ago(HOUR)), pass('gift-long', ago(HOUR))];

    await syncPremiumFromSubs();

    const subbed = await users().findOne({ username: 'gift-sub' });
    expect(subbed).toMatchObject({ premium: true, premium_source: 'subs' });
    expect(subbed).not.toHaveProperty('premium_expires_at');
    expect(subbed).not.toHaveProperty('premium_gift_from');
    const short = await users().findOne({ username: 'gift-short' });
    expect(short).toMatchObject({ premium: true, premium_source: 'subs', premium_expires_at: ahead(DAY - HOUR) });
    expect(short).not.toHaveProperty('premium_gift_from');
    expect(await users().findOne({ username: 'gift-long' }))
      .toMatchObject({ premium: true, premium_source: 'gift', premium_expires_at: ahead(2 * DAY), premium_gift_from: 'giver' });
  });

  test('a manually granted premium survives a subscription that later lapses', async () => {
    // Regression: the promote pass used to set premium_source: 'subs' on EVERY active
    // subscriber, including one whose premium was granted by hand (no source tag).
    // Once that user's subscription ended, the demote pass saw the 'subs' tag and
    // switched their manual premium off.
    await users().insertOne({ username: 'vip', premium: true });
    subs = [sub('vip')];
    await syncPremiumFromSubs();
    expect(await users().findOne({ username: 'vip' })).not.toHaveProperty('premium_source');

    subs = [];
    await syncPremiumFromSubs();

    expect((await users().findOne({ username: 'vip' })).premium).toBe(true);
  });
});

describe('when Hasura fails', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));

  test.each([
    ['an HTTP error', () => ({ status: 502, body: 'bad gateway' })],
    ['a GraphQL error', () => ({ body: { errors: [{ message: 'field not found' }] } })],
    ['a GraphQL error without a message', () => ({ body: { errors: [{}] } })],
    ['a network error', () => { throw new TypeError('fetch failed'); }],
  ])('%s changes nothing: nobody is demoted on a failed read', async (_name, handler) => {
    await users().insertOne({ username: 'alice', premium: true, premium_source: 'subs' });
    hasura(handler);

    expect(await syncPremiumFromSubs()).toEqual({ active: 0, promoted: 0, demoted: 0, errors: 1 });
    expect(await users().findOne({ username: 'alice' })).toMatchObject({ premium: true, premium_source: 'subs' });
  });

  test('an empty data object is read as nobody active', async () => {
    hasura(() => ({ body: {} }));
    expect(await syncPremiumFromSubs()).toMatchObject({ active: 0, errors: 0 });
  });
});

describe('when Mongo fails', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));

  test('a failed promote is counted and the run carries on', async () => {
    subs = [sub('alice'), sub('bob')];
    const real = Collection.prototype.updateOne;
    jest.spyOn(Collection.prototype, 'updateOne').mockImplementation(function (filter, ...rest) {
      if (filter.username === 'alice') return Promise.reject(new Error('write failed'));
      return real.call(this, filter, ...rest);
    });

    const run = await syncPremiumFromSubs();

    expect(run).toMatchObject({ active: 2, promoted: 1, errors: 1 });
    expect(await users().distinct('username')).toEqual(['bob']);
  });

  test('a failed stale-row scan stops before demoting anyone', async () => {
    await users().insertOne({ username: 'lapsed', premium: true, premium_source: 'subs' });
    jest.spyOn(Collection.prototype, 'find').mockImplementation(() => ({ toArray: async () => { throw new Error('read failed'); } }));
    expect(await syncPremiumFromSubs()).toEqual({ active: 0, promoted: 0, demoted: 0, errors: 1 });
    jest.restoreAllMocks();
    expect((await users().findOne({ username: 'lapsed' })).premium).toBe(true);
  });

  test('failed demote, trial, points pass and gift sweeps are counted as errors', async () => {
    await users().insertOne({ username: 'lapsed', premium: true, premium_source: 'subs' });
    jest.spyOn(Collection.prototype, 'updateOne').mockRejectedValue(new Error('demote failed'));
    jest.spyOn(Collection.prototype, 'updateMany').mockRejectedValue(new Error('sweep failed'));
    expect(await syncPremiumFromSubs()).toMatchObject({ demoted: 0, expiredTrials: 0, expiredPoints: 0, expiredGifts: 0, errors: 4 });
  });
});
