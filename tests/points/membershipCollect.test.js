/**
 * The membership collect keeper (services/points/membershipCollect.js), ported
 * from the hangouts server's test/lib/membershipCollect.test.ts. The channels
 * and their offers are the checker's own channel-membership-settings (the test
 * database), the runs are real Mongo rows; Magi and the Okinoko indexer are
 * fakes, the points core is ./_fakeCore.js.
 */
process.env.MEMBERSHIPS_ENABLED = 'true';
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';

jest.mock('../../services/points/points', () => require('./_fakeCore').points, { virtual: true });
jest.mock('../../services/points/ledger', () => require('./_fakeCore').ledger, { virtual: true });
jest.mock('../../services/points/token', () => require('./_fakeCore').token, { virtual: true });
jest.mock('../../services/points/magi', () => require('./_fakeCore').magi, { virtual: true });

const testDb = require('../helpers/db');
const core = require('./_fakeCore');

const db = testDb.use();
const C = require('../../services/points/membershipCollect');

const TOKEN = 'token:vsc1test';
const HOUR = 3600 * 1000;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// The indexer: offer providers and collected events by tx.
const providers = new Map();
const events = [];
let indexerDown = false;
const indexerFetch = jest.fn(async (_input, init) => {
  if (indexerDown) return json(503, {});
  const { query, variables } = JSON.parse(String(init.body));
  if (query.includes('oki_subs_offer_current')) {
    const p = providers.get(Number(variables.id));
    return json(200, { data: { oki_subs_offer_current: p ? [{ provider: p }] : [] } });
  }
  const prefix = String(variables.tx).replace(/%$/, '');
  return json(200, {
    data: { oki_subs_collected_events: events.filter((e) => e.tx.startsWith(prefix) && e.id === Number(variables.id)).map((e) => ({ amount: e.amount, asset: e.asset })) },
  });
});

// Magi: collect calls recorded; outcome and answer per tx.
const txs = new Map();
const rets = new Map();
const calls = [];
let n = 0;
let nextCollected = 0;
const fakeMagi = {
  async tx(id) { return txs.get(id) || null; },
  async output(id) { return rets.has(id) ? { ok: true, ret: rets.get(id) } : null; },
  async call(user, key, action, payload, _rc, contract) {
    n += 1;
    const tx = n.toString(16).padStart(40, '0');
    calls.push({ user, key, action, payload, contract });
    txs.set(tx, { status: 'ok', caller: `hive:${user}`, contract, action, payload: String(payload) });
    rets.set(tx, `subscriptions collected: ${nextCollected}`);
    return tx;
  },
};

beforeEach(async () => {
  Object.assign(process.env, {
    MEMBERSHIPS_ENABLED: 'true', SUBS_CONTRACT_ID: 'vsc1subs', POINTS_LOG_ACCOUNT: 'threespeak-pro', POINTS_LOG_POSTING_KEY: 'log-key',
  });
  delete process.env.POINTS_MEMBERSHIP_COLLECT_MIN;
  core.reset();
  core.state.magiApi = fakeMagi;
  C.resetMemberCollect();
  C.setCollectIndexerFetch(indexerFetch);
  await db().collection('channel-membership-settings').insertMany([
    { channel: 'alice', enabled: true, offers: [{ offerId: 7, asset: TOKEN, intervals: [] }, { offerId: 8, asset: 'hbd', intervals: [] }] },
    { channel: 'bob', enabled: true, offers: [{ offerId: 9, asset: TOKEN, intervals: [] }] },
  ]);
  indexerDown = false;
  providers.clear();
  providers.set(7, 'hive:alice').set(8, 'hive:alice').set(9, 'hive:mallory');
  events.length = 0;
  txs.clear();
  rets.clear();
  calls.length = 0;
  nextCollected = 0;
});
afterAll(() => {
  delete process.env.POINTS_LOG_POSTING_KEY;
  C.setCollectIndexerFetch(null);
});

const runs = () => db().collection('points-membership-collects');
const docOf = async (offerId) => {
  const { _id, ...d } = await runs().findOne({ offerId }); // eslint-disable-line no-unused-vars
  return d;
};

describe('membership collect keeper', () => {
  test('is off without memberships, the subs contract or the log key', async () => {
    expect(C.collectEnabled()).toBe(true);
    for (const [k, off] of [['MEMBERSHIPS_ENABLED', 'false'], ['SUBS_CONTRACT_ID', ''], ['POINTS_LOG_POSTING_KEY', '']]) {
      const keep = process.env[k];
      process.env[k] = off;
      expect(C.collectEnabled()).toBe(false);
      expect(await C.runCollect()).toEqual([]);
      await C.collectTick();
      process.env[k] = keep;
    }
    expect(calls).toHaveLength(0);
  });

  test('sends collect_subscriptions for every listed offer as @threespeak-pro with the log key', async () => {
    const sent = await C.runCollect();
    expect(sent).toHaveLength(3);
    expect(calls).toEqual([
      { user: 'threespeak-pro', key: 'log-key', action: 'collect_subscriptions', payload: '7', contract: 'vsc1subs' },
      { user: 'threespeak-pro', key: 'log-key', action: 'collect_subscriptions', payload: '8', contract: 'vsc1subs' },
      { user: 'threespeak-pro', key: 'log-key', action: 'collect_subscriptions', payload: '9', contract: 'vsc1subs' },
    ]);
    expect(await docOf(7)).toMatchObject({ channel: 'alice', asset: TOKEN, status: 'sent' });
    // An offer with a run still open is not sent again.
    expect(await C.runCollect()).toEqual([]);
  });

  test('credits the creator with exactly what the contract events paid out, once', async () => {
    nextCollected = 2;
    await C.runCollect();
    const d = await docOf(7);
    events.push({ tx: `${d.id}-0`, id: 7, amount: '500.000', asset: TOKEN }, { tx: `${d.id}-0`, id: 7, amount: '5000.000', asset: TOKEN });
    // Another tx and another offer never count.
    events.push({ tx: `${'f'.repeat(40)}-0`, id: 7, amount: '999.000', asset: TOKEN });
    expect(await C.followCollect(d)).toBe('credited');
    expect(core.bal('alice')).toBe(5500);
    expect(core.state.ledger.filter((r) => r.user === 'alice')).toEqual([
      expect.objectContaining({ delta: 5500, kind: 'transfer', ref: 'collect:7', mint: 'chain' }),
    ]);
    expect(await docOf(7)).toMatchObject({ status: 'credited', collected: 2, amount: 5500 });
    // Safe to repeat: a finished run changes nothing; a lost race reads the winner.
    expect(await C.followCollect(await docOf(7))).toBe('credited');
    expect(await C.followCollect({ ...(await docOf(7)), status: 'ok' })).toBe('credited');
    expect(core.bal('alice')).toBe(5500);
  });

  test('waits for the indexer until every collected interval is there, never guesses', async () => {
    nextCollected = 2;
    await C.runCollect();
    const d = await docOf(7);
    events.push({ tx: `${d.id}-0`, id: 7, amount: '500.000', asset: TOKEN });
    expect(await C.followCollect(d)).toBe('ok');
    expect(core.bal('alice')).toBe(0);
    indexerDown = true;
    expect(await C.followCollect(await docOf(7))).toBe('ok');
    indexerDown = false;
    // A day later with one missing: given up, nothing credited.
    expect(await C.followCollect(await docOf(7), d.sentAt + 25 * HOUR)).toBe('uncredited');
    expect(core.bal('alice')).toBe(0);
  });

  test('an indexer that answers errors or no data is down too', async () => {
    expect(C.collectEnabled()).toBe(true);
    C.setCollectIndexerFetch(async () => json(200, { errors: [{ message: 'bad query' }] }));
    await expect(C.offerProvider(7)).rejects.toThrow('bad query');
    C.setCollectIndexerFetch(async () => json(200, {}));
    await expect(C.collectedEvents('x', 7)).rejects.toThrow('indexer: no data');
    C.setCollectIndexerFetch(async () => json(200, { data: {} }));
    expect(await C.offerProvider(7)).toBeNull();
    expect(await C.collectedEvents('x', 7)).toEqual([]);
  });

  test('HBD/HIVE offers are collected without points; nothing collected credits nothing', async () => {
    nextCollected = 1;
    await C.runCollect();
    expect(await C.followCollect(await docOf(8))).toBe('done');
    expect(core.bal('alice')).toBe(0);
    rets.set((await docOf(7)).id, 'subscriptions collected: 0');
    expect(await C.followCollect(await docOf(7))).toBe('done');
    expect(core.state.ledger).toHaveLength(0);
  });

  test("credits nothing when the offer's provider is not the channel", async () => {
    nextCollected = 1;
    await C.runCollect();
    const d = await docOf(9);
    events.push({ tx: `${d.id}-0`, id: 9, amount: '500.000', asset: TOKEN });
    expect(await C.followCollect(d)).toBe('done');
    expect((await docOf(9)).error).toContain('hive:mallory');
    providers.delete(7);
    rets.set((await docOf(7)).id, 'subscriptions collected: 1');
    expect(await C.followCollect(await docOf(7))).toBe('done');
    expect((await docOf(7)).error).toBe('provider is unknown');
    expect(core.state.ledger).toHaveLength(0);
  });

  test('a failed or unconfirmed collect credits nothing; no contract answer within the hour: uncredited', async () => {
    await C.runCollect();
    txs.set((await docOf(7)).id, { status: 'failed', error: 'token is paused' });
    expect(await C.followCollect(await docOf(7))).toBe('failed');
    txs.set((await docOf(8)).id, { status: 'failed' });
    expect(await C.followCollect(await docOf(8))).toBe('failed');
    expect((await docOf(8)).error).toBe('failed');
    txs.delete((await docOf(9)).id);
    expect(await C.followCollect(await docOf(9))).toBe('sent');
    expect(await C.followCollect(await docOf(9), (await docOf(9)).sentAt + 2 * HOUR)).toBe('unknown');
    expect(core.state.ledger).toHaveLength(0);
  });

  test('no contract answer: wait an hour, then uncredited; a Magi error is waited out', async () => {
    await C.runCollect();
    const d = await docOf(7);
    rets.delete(d.id);
    expect(await C.followCollect(d)).toBe('sent');
    expect(await C.followCollect(d, d.sentAt + 2 * HOUR)).toBe('uncredited');
    const e = await docOf(8);
    const tx = fakeMagi.tx;
    fakeMagi.tx = async () => { throw new Error('node down'); };
    try {
      expect(await C.followCollect(e)).toBe('sent');
    } finally {
      fakeMagi.tx = tx;
    }
    const out = fakeMagi.output;
    fakeMagi.output = async () => { throw new Error('node down'); };
    try {
      expect(await C.followCollect(e)).toBe('sent');
    } finally {
      fakeMagi.output = out;
    }
  });

  test('the tick follows open runs every time and starts a new run every POINTS_MEMBERSHIP_COLLECT_MIN minutes', async () => {
    const t = 1800000000000;
    await C.collectTick(t);
    expect(calls).toHaveLength(3);
    await C.collectTick(t + 30 * 60000);
    expect(calls).toHaveLength(3);
    expect((await runs().find().toArray()).every((d) => d.status === 'done')).toBe(true);
    await C.collectTick(t + 61 * 60000);
    expect(calls).toHaveLength(6);
    process.env.POINTS_MEMBERSHIP_COLLECT_MIN = '5';
    await C.collectTick(t + 67 * 60000);
    expect(calls).toHaveLength(9);
  });

  test('channels that cannot be listed send nothing; an offer listed twice is sent once; a failed send is logged', async () => {
    const logs = [];
    C.setCollectLogger((m) => logs.push(m));
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValueOnce(undefined);
    expect(await C.runCollect()).toEqual([]);
    expect(logs.join('\n')).toContain('cannot be listed');
    await db().collection('channel-membership-settings').deleteMany({});
    await db().collection('channel-membership-settings').insertMany([
      { channel: 'alice', enabled: true, offers: [{ offerId: 7, asset: TOKEN }] },
      { channel: 'carol', enabled: true, offers: [{ offerId: 7, asset: TOKEN }, { offerId: 5, asset: 'hbd' }] },
    ]);
    const call = fakeMagi.call;
    fakeMagi.call = async (...args) => (args[3] === '5' ? Promise.reject(new Error('rc')) : call(...args));
    try {
      expect(await C.runCollect()).toHaveLength(1);
    } finally {
      fakeMagi.call = call;
    }
    expect(logs.join('\n')).toContain('collect offer 5 (@carol) not sent: rc');
    C.setCollectLogger(null);
  });

  test('a run in memory works the same', async () => {
    const store = C.memoryCollectStore();
    C.setCollectStore(store);
    try {
      nextCollected = 1;
      await C.runCollect();
      expect(store.docs).toHaveLength(3);
      expect(await runs().countDocuments()).toBe(0);
    } finally {
      C.setCollectStore(null);
    }
  });
});
