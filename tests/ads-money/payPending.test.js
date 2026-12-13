/**
 * Sending payouts (services/adPayouts.js payPending) and the refund dry run.
 *
 * No active key is configured in this file, so the module is in its default DRY
 * RUN. The "sending" tests inject a recording client through `deps.client`, the seam
 * payPending has for exactly this: nothing is broadcast, every transfer is captured.
 *
 * Covers claim-then-send, one transfer per asset leg, a partly-failed payout that
 * must not re-send the leg that landed, parking after repeated failures, legs too
 * small to send, legacy rows, and two runs racing for the same rows.
 * Ports scripts/test-ad-payout-safety case 1.
 */
process.env.AD_PAYOUT_SOURCE = 'payout-source';

const testDb = require('../helpers/db');
const F = require('./_fixtures');
const P = require('../../services/adPayouts');
const { ensureAdIndexes } = require('../../utils/adModel');

const db = testDb.use();
const KEY = 'test-key-object';

beforeAll(() => ensureAdIndexes());
beforeEach(() => {
  F.pinClock();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.useRealTimers());

const pending = (over = {}) => ({
  periodKey: '2026-10-01', account: 'creatorx', kind: 'creator', hbd: 10,
  amounts: [{ symbol: 'HBD', amount: 10 }], status: 'pending', createdAt: F.NOW, ...over,
});
const seed = async (...rows) => { await F.cols(db()).payouts.insertMany(rows); };
const rowOf = (account = 'creatorx') => F.cols(db()).payouts.findOne({ account });
const amounts = (client) => client.attempts.map((a) => a.ops[0][1].amount);

describe('without an active key nothing is sent', () => {
  test('pending payouts are only logged as what would be sent, and stay pending', async () => {
    await seed(pending());
    expect(await P.payPending(db())).toEqual({ sent: 0, dryRun: true });
    expect((await rowOf()).status).toBe('pending');
  });

  test('with nothing pending the run is a no-op that still reports dry run', async () => {
    expect(await P.payPending(db())).toEqual({ sent: 0, dryRun: true });
  });

  test('refused payments waiting for a refund are only logged, not returned', async () => {
    await F.cols(db()).payments.insertOne({ trx_id: 't1', status: 'refused', refundStatus: 'pending', from: 'stranger', amount: '5.000 HBD' });
    expect(await P.refundRefusedPayments(db())).toEqual({ refunded: 0, dryRun: true });
    expect((await F.cols(db()).payments.findOne({ trx_id: 't1' })).refundStatus).toBe('pending');
  });

  test('with no refund owed the refund pass is a no-op', async () => {
    expect(await P.refundRefusedPayments(db())).toEqual({ refunded: 0, dryRun: true });
  });
});

describe('sending a payout', () => {
  test('one transfer per asset leg, from the payout account, with the memo, then marked paid', async () => {
    await seed(pending({ hbd: 30, amounts: [{ symbol: 'HBD', amount: 10 }, { symbol: 'hive', amount: 200 }] }));
    const client = F.recordingClient();
    expect(await P.payPending(db(), { client, key: KEY })).toEqual({ sent: 1, retrying: 0, dryRun: false });
    expect(client.sent).toEqual([
      { from: 'payout-source', to: 'creatorx', amount: '10.000 HBD', memo: '3Speak ad revenue share (creator) - 2026-10-01' },
      { from: 'payout-source', to: 'creatorx', amount: '200.000 HIVE', memo: '3Speak ad revenue share (creator) - 2026-10-01' },
    ]);
    expect(client.attempts.every((a) => a.key === KEY && a.ops.length === 1 && a.ops[0][0] === 'transfer')).toBe(true);
    expect(await rowOf()).toMatchObject({ status: 'paid', paidAt: F.NOW, sentLegs: ['HBD', 'HIVE'], attempts: 1 });
  });

  test('a row written before `amounts` existed is paid its HBD figure', async () => {
    await seed(pending({ amounts: undefined, hbd: 1.2346 }));
    const client = F.recordingClient();
    await P.payPending(db(), { client, key: KEY });
    expect(amounts(client)).toEqual(['1.235 HBD']);
  });

  test('an earner bonus row carries the referral-bonus memo', async () => {
    await seed(pending({ kind: 'earner-referral' }));
    const client = F.recordingClient();
    await P.payPending(db(), { client, key: KEY });
    expect(client.sent[0].memo).toBe('3Speak referral bonus - 2026-10-01');
  });

  test('a leg below the 0.001 minimum is skipped and the rest is sent', async () => {
    await seed(pending({ amounts: [{ symbol: 'HBD', amount: 5 }, { symbol: 'HIVE', amount: 0.0004 }] }));
    const client = F.recordingClient();
    await P.payPending(db(), { client, key: KEY });
    expect(amounts(client)).toEqual(['5.000 HBD']);
    expect((await rowOf()).status).toBe('paid');
  });

  test('a row with no leg that can be sent is parked for review, never marked paid', async () => {
    await seed(pending({ hbd: 0.0004, amounts: [{ symbol: 'HBD', amount: 0.0004 }] }));
    const client = F.recordingClient();
    expect(await P.payPending(db(), { client, key: KEY })).toEqual({ sent: 0, retrying: 0, dryRun: false });
    expect(client.attempts).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'review', lastError: 'no leg reaches the 0.001 minimum', lastTriedAt: F.NOW });
  });

  test('rows that are not pending (paid, under review, being sent) are left alone', async () => {
    await seed(pending({ account: 'a', status: 'paid' }), pending({ account: 'b', status: 'review' }), pending({ account: 'c', status: 'sending' }));
    const client = F.recordingClient();
    await P.payPending(db(), { client, key: KEY });
    expect(client.attempts).toEqual([]);
  });
});

describe('a payout that fails part way', () => {
  test('the leg that landed is recorded and NOT re-sent; the retry sends only the missing leg', async () => {
    await seed(pending({ hbd: 30, amounts: [{ symbol: 'HBD', amount: 10 }, { symbol: 'HIVE', amount: 200 }] }));
    const flaky = F.recordingClient((op) => op.amount.endsWith('HIVE'));
    await P.payPending(db(), { client: flaky, key: KEY });
    expect(amounts(flaky)).toEqual(['10.000 HBD', '200.000 HIVE']);
    expect(await rowOf()).toMatchObject({ status: 'pending', sentLegs: ['HBD'], attempts: 1, lastError: 'simulated node failure' });

    const good = F.recordingClient();
    await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: F.chainOf([flaky, good]) });
    expect(amounts(good)).toEqual(['200.000 HIVE']);
    expect(await rowOf()).toMatchObject({ status: 'paid', sentLegs: ['HBD', 'HIVE'], attempts: 2 });
    expect((await rowOf()).lastError).toBeUndefined();
  });

  test('after three failed attempts the row is parked for a human to check the chain', async () => {
    await seed(pending());
    const broken = F.recordingClient(() => true);
    const runs = [];
    for (let i = 0; i < 3; i += 1) runs.push(await P.payPending(db(), { client: broken, key: KEY, sentTransfersSince: F.chainOf([broken]) }));
    // Back to pending twice; the parked third failure is not counted as retrying.
    expect(runs.map((r) => r.retrying)).toEqual([1, 1, 0]);
    expect(await rowOf()).toMatchObject({ status: 'review', attempts: 3 });
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining('CHECK THE CHAIN'));
    // Parked means parked: a fourth run does not try again.
    await P.payPending(db(), { client: broken, key: KEY });
    expect(broken.attempts).toHaveLength(3);
  });

  test('one failing recipient does not stop the others', async () => {
    await seed(pending({ account: 'unlucky' }), pending({ account: 'lucky' }));
    const client = F.recordingClient((op) => op.to === 'unlucky');
    expect(await P.payPending(db(), { client, key: KEY })).toEqual({ sent: 1, retrying: 1, dryRun: false });
    expect([(await rowOf('unlucky')).status, (await rowOf('lucky')).status]).toEqual(['pending', 'paid']);
  });
});

/* A node can broadcast a transfer and still answer with an error ("Unable to parse
 * endpoint data"). Resending blindly then pays twice, so a leg (or refund) with a
 * failed attempt behind it is looked up on chain first. */
describe('a failed attempt that landed anyway', () => {
  const MEMO = '3Speak ad revenue share (creator) - 2026-10-01';

  test('the leg is found on chain, marked sent with its trx id, and not broadcast again', async () => {
    await seed(pending());
    const flaky = F.recordingClient(() => true, { landsAnyway: () => true });
    expect(await P.payPending(db(), { client: flaky, key: KEY, sentTransfersSince: F.chainOf([flaky]) })).toEqual({ sent: 0, retrying: 1, dryRun: false });
    expect(await rowOf()).toMatchObject({ status: 'pending', attempts: 1, lastError: 'Unable to parse endpoint data', legFirstSendAt: { HBD: F.NOW } });

    const good = F.recordingClient();
    const chain = F.chainOf([flaky, good]);
    expect(await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: chain })).toEqual({ sent: 1, retrying: 0, dryRun: false });
    expect(good.attempts).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'paid', sentLegs: ['HBD'], legTrx: { HBD: flaky.landed[0].id }, attempts: 2 });
    // Looked from a minute before the first attempt started.
    expect(chain.reads).toEqual([{ account: 'payout-source', sinceMs: F.NOW.getTime() - 60000 }]);
  });

  test('per leg: the HIVE leg that landed with an error is found, nothing is sent twice', async () => {
    await seed(pending({ hbd: 30, amounts: [{ symbol: 'HBD', amount: 10 }, { symbol: 'HIVE', amount: 200 }] }));
    const flaky = F.recordingClient((op) => op.amount.endsWith('HIVE'), { landsAnyway: () => true });
    await P.payPending(db(), { client: flaky, key: KEY, sentTransfersSince: F.chainOf([flaky]) });
    expect(await rowOf()).toMatchObject({ status: 'pending', sentLegs: ['HBD'], legTrx: { HBD: 'trx-1' } });

    const good = F.recordingClient();
    await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: F.chainOf([flaky, good]) });
    expect(good.attempts).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'paid', sentLegs: ['HBD', 'HIVE'], legTrx: { HBD: 'trx-1', HIVE: flaky.landed[1].id } });
    expect(flaky.landed.map((l) => l.op.amount)).toEqual(['10.000 HBD', '200.000 HIVE']);
  });

  test('a transfer that did not land is sent again; a match from before the attempt window is not taken for it', async () => {
    await seed(pending({ status: 'pending', lastError: 'timeout', attempts: 1, legFirstSendAt: { HBD: new Date(F.NOW.getTime() - 10 * 60000) } }));
    const old = { trx_id: 'older', at: F.NOW.getTime() - 2 * 3600000, to: 'creatorx', amount: '10.000 HBD', memo: MEMO };
    const good = F.recordingClient();
    await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: F.chainOf([], [old]) });
    expect(amounts(good)).toEqual(['10.000 HBD']);
    // The first attempt's time is kept for later checks.
    expect(await rowOf()).toMatchObject({ status: 'paid', legFirstSendAt: { HBD: new Date(F.NOW.getTime() - 10 * 60000) } });
  });

  test('only a transfer to the same account with the same amount and memo counts', async () => {
    await seed(pending({ lastError: 'timeout', attempts: 1, legFirstSendAt: { HBD: F.NOW } }));
    const near = (over) => ({ trx_id: 'x', at: F.NOW.getTime(), to: 'creatorx', amount: '10.000 HBD', memo: MEMO, ...over });
    const good = F.recordingClient();
    await P.payPending(db(), {
      client: good, key: KEY,
      sentTransfersSince: F.chainOf([], [near({ to: 'someoneelse' }), near({ amount: '10.001 HBD' }), near({ amount: '10.000 HIVE' }), near({ memo: `${MEMO}!` })]),
    });
    expect(amounts(good)).toEqual(['10.000 HBD']);
  });

  test('a row that failed before attempts were timed per leg is checked from its last claim', async () => {
    const claimedAt = new Date(F.NOW.getTime() - 3600000);
    await seed(pending({ lastError: 'Unable to parse endpoint data', attempts: 1, sendStartedAt: claimedAt }));
    const landed = { trx_id: 'legacy-trx', at: claimedAt.getTime() + 2000, to: 'creatorx', amount: '10.000 HBD', memo: MEMO };
    const good = F.recordingClient();
    const chain = F.chainOf([], [landed]);
    await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: chain });
    expect(good.attempts).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'paid', legTrx: { HBD: 'legacy-trx' } });
    expect(chain.reads[0].sinceMs).toBe(claimedAt.getTime() - 60000);
  });

  test('when the chain cannot be read nothing is sent, the row waits, and the attempt is not counted', async () => {
    await seed(pending({ lastError: 'timeout', attempts: 1, legFirstSendAt: { HBD: F.NOW } }), pending({ account: 'second', lastError: 'timeout', attempts: 2, legFirstSendAt: { HBD: F.NOW } }));
    const good = F.recordingClient();
    const down = F.chainDown();
    expect(await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: down })).toEqual({ sent: 0, retrying: 2, dryRun: false });
    expect(good.attempts).toEqual([]);
    expect(await rowOf()).toMatchObject({ status: 'pending', attempts: 1, lastError: 'timeout', lastCheckError: expect.stringContaining('unavailable') });
    expect(await rowOf('second')).toMatchObject({ status: 'pending', attempts: 2 });
    // One failed read per run, not one per row.
    expect(down.calls).toBe(1);

    await P.payPending(db(), { client: good, key: KEY, sentTransfersSince: F.chainOf() });
    expect(amounts(good)).toEqual(['10.000 HBD', '10.000 HBD']);
    expect(await rowOf()).toMatchObject({ status: 'paid', attempts: 2 });
    expect((await rowOf()).lastCheckError).toBeUndefined();
  });

  test('a row with no failed attempt behind it never reads the chain; one read serves the whole run', async () => {
    await seed(pending({ account: 'fresh' }), pending({ account: 'a', lastError: 'x', legFirstSendAt: { HBD: F.NOW } }), pending({ account: 'b', lastError: 'x', legFirstSendAt: { HBD: F.NOW } }));
    const chain = F.chainOf();
    await P.payPending(db(), { client: F.recordingClient(), key: KEY, sentTransfersSince: chain });
    expect(chain.reads).toHaveLength(1);
    const fresh = F.chainOf();
    await F.cols(db()).payouts.insertOne(pending({ account: 'fresh2' }));
    await P.payPending(db(), { client: F.recordingClient(), key: KEY, sentTransfersSince: fresh });
    expect(fresh.reads).toEqual([]);
  });
});

describe('a refund that failed', () => {
  const refused = (over = {}) => ({
    trx_id: 'stray-1', status: 'refused', refundStatus: 'pending', from: 'stranger', amount: '5.000 HBD', expectedFrom: 'adv', ...over,
  });
  const paymentOf = (trx = 'stray-1') => F.cols(db()).payments.findOne({ trx_id: trx });
  const MEMO = '3Speak ads: returned - please pay from @adv';

  test('landed anyway: found on chain and recorded, not returned twice', async () => {
    await F.cols(db()).payments.insertOne(refused());
    const flaky = F.recordingClient(() => true, { landsAnyway: () => true });
    expect(await P.refundRefusedPayments(db(), { client: flaky, key: KEY, sentTransfersSince: F.chainOf([flaky]) })).toEqual({ refunded: 0, dryRun: false });
    expect(await paymentOf()).toMatchObject({ refundStatus: 'pending', refundAttempts: 1, refundFirstSendAt: F.NOW });

    const good = F.recordingClient();
    expect(await P.refundRefusedPayments(db(), { client: good, key: KEY, sentTransfersSince: F.chainOf([flaky, good]) })).toEqual({ refunded: 1, dryRun: false });
    expect(good.attempts).toEqual([]);
    expect(await paymentOf()).toMatchObject({ refundStatus: 'returned', returnedTrxId: flaky.landed[0].id, returnedBy: 'auto', refundAttempts: 2 });
  });

  test('a matching transfer another refund already owns is not this one', async () => {
    await F.cols(db()).payments.insertMany([
      refused({ trx_id: 'first', refundStatus: 'returned', returnedTrxId: 'owned-trx' }),
      refused({ trx_id: 'second', lastError: 'timeout', refundAttempts: 1, refundFirstSendAt: F.NOW }),
    ]);
    const owned = { trx_id: 'owned-trx', at: F.NOW.getTime(), to: 'stranger', amount: '5.000 HBD', memo: MEMO };
    const good = F.recordingClient();
    await P.refundRefusedPayments(db(), { client: good, key: KEY, sentTransfersSince: F.chainOf([], [owned]) });
    expect(good.sent).toEqual([{ from: 'payout-source', to: 'stranger', amount: '5.000 HBD', memo: MEMO }]);
    expect(await paymentOf('second')).toMatchObject({ refundStatus: 'returned', returnedTrxId: 'trx-1' });
  });

  test('when the chain cannot be read the refund is held for the next run, not counted as an attempt', async () => {
    await F.cols(db()).payments.insertOne(refused({ lastError: 'timeout', refundAttempts: 1, refundFirstSendAt: F.NOW }));
    const good = F.recordingClient();
    expect(await P.refundRefusedPayments(db(), { client: good, key: KEY, sentTransfersSince: F.chainDown() })).toEqual({ refunded: 0, dryRun: false });
    expect(good.attempts).toEqual([]);
    expect(await paymentOf()).toMatchObject({ refundStatus: 'pending', refundAttempts: 1, lastCheckError: expect.stringContaining('unavailable') });
  });
});

describe('two runs at once', () => {
  test('every leg is sent exactly once when two runs race over the same rows', async () => {
    await seed(...['a', 'b', 'c', 'd'].map((account) => pending({ account, amounts: [{ symbol: 'HBD', amount: 1 }, { symbol: 'HIVE', amount: 2 }] })));
    const client = F.recordingClient();
    const [one, two] = await Promise.all([
      P.payPending(db(), { client, key: KEY }),
      P.payPending(db(), { client, key: KEY }),
    ]);
    expect(one.sent + two.sent).toBe(4);
    expect(client.sent.map((op) => `${op.to} ${op.amount}`).sort()).toEqual([
      'a 1.000 HBD', 'a 2.000 HIVE', 'b 1.000 HBD', 'b 2.000 HIVE',
      'c 1.000 HBD', 'c 2.000 HIVE', 'd 1.000 HBD', 'd 2.000 HIVE',
    ]);
  });

  test('a row another run claimed after this one read it is skipped', async () => {
    await seed(pending());
    const payouts = F.cols(db()).payouts;
    // This run reads the row as pending; another run claims it before this one can.
    const racing = {
      collection: (name) => (name !== payouts.collectionName ? db().collection(name) : {
        find: (q) => ({
          toArray: async () => {
            const rows = await payouts.find(q).toArray();
            await payouts.updateMany({}, { $set: { status: 'sending' } });
            return rows;
          },
        }),
        findOneAndUpdate: (...a) => payouts.findOneAndUpdate(...a),
        updateOne: (...a) => payouts.updateOne(...a),
      }),
    };
    const client = F.recordingClient();
    expect(await P.payPending(racing, { client, key: KEY })).toEqual({ sent: 0, retrying: 0, dryRun: false });
    expect(client.attempts).toEqual([]);
  });
});

/* 2026-11-27: a node hiccup failed the 12 biggest transfers of a period and they
 * waited ~19 hours for the next daily run. scheduleQuickRetry runs ONE extra pass. */
describe('the quick retry after a run with failures', () => {
  const timers = () => {
    const queued = [];
    return { queued, setTimeout: (fn, ms) => { queued.push({ fn, ms }); return { unref() {} }; } };
  };

  test('a run that left failures pending gets one payPending pass, delayMin later', async () => {
    const t = timers();
    const payPending = jest.fn(async () => ({ sent: 12, retrying: 0, dryRun: false }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    expect(P.scheduleQuickRetry({ sent: 263, retrying: 12 }, { delayMin: 15, setTimeout: t.setTimeout, payPending, db: 'the-db' })).toBe(true);
    expect(t.queued).toHaveLength(1);
    expect(t.queued[0].ms).toBe(15 * 60 * 1000);
    expect(payPending).not.toHaveBeenCalled();

    // A second failing run while one retry is queued does not stack another.
    expect(P.scheduleQuickRetry({ retrying: 3 }, { delayMin: 15, setTimeout: t.setTimeout, payPending })).toBe(false);

    await t.queued[0].fn();
    expect(payPending).toHaveBeenCalledWith('the-db');
    // The retry pass schedules nothing itself: one follow-up, not a loop.
    expect(t.queued).toHaveLength(1);
  });

  test('the retry really sends the rows the run failed on', async () => {
    await seed(pending({ account: 'unlucky' }), pending({ account: 'lucky' }));
    const flaky = F.recordingClient((op) => op.to === 'unlucky');
    const first = await P.payPending(db(), { client: flaky, key: KEY });
    const t = timers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const good = F.recordingClient();
    P.scheduleQuickRetry(first, { delayMin: 15, setTimeout: t.setTimeout, payPending: (d) => P.payPending(d, { client: good, key: KEY, sentTransfersSince: F.chainOf([flaky, good]) }), db: db() });
    await t.queued[0].fn();
    expect(good.attempts.map((a) => a.ops[0][1].to)).toEqual(['unlucky']);
    expect(await rowOf('unlucky')).toMatchObject({ status: 'paid', attempts: 2 });
  });

  test('nothing is scheduled for a clean run, a failed run, a dry run, or when switched off', () => {
    const t = timers();
    const opts = { delayMin: 15, setTimeout: t.setTimeout, payPending: jest.fn() };
    expect(P.scheduleQuickRetry({ sent: 5, retrying: 0, dryRun: false }, opts)).toBe(false);
    expect(P.scheduleQuickRetry(null, opts)).toBe(false);
    expect(P.scheduleQuickRetry({ sent: 0, dryRun: true }, opts)).toBe(false);
    expect(P.scheduleQuickRetry({ retrying: 2 }, { ...opts, delayMin: 0 })).toBe(false);
    expect(t.queued).toHaveLength(0);
  });

  test('a retry pass that throws is logged, not thrown into the timer', async () => {
    const t = timers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    P.scheduleQuickRetry({ retrying: 1 }, { delayMin: 15, setTimeout: t.setTimeout, payPending: async () => { throw new Error('mongo down'); } });
    await expect(t.queued[0].fn()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith('[adPayout] quick retry failed:', 'mongo down');
  });
});
