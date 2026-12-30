/**
 * The Pro bonus on points (services/points/pro.js): a Pro member earns
 * POINTS_PRO_BONUS (x1.25) on every earning, awards through applyPointsNow and
 * the live rows of services/points/live.js alike, stacked with double points.
 * Spends, refunds, payouts, prediction payouts, transfers and expiries never get
 * it, and the daily watch and stream caps still count the base points, also
 * when the day so far is read back from the ledger after a restart.
 */
jest.mock('../../services/points/awards', () => ({ awardPoints: jest.fn() }));
jest.mock('../../services/points/quests', () => ({ noteLiveWatch: jest.fn(async () => {}) }));

const { freshPoints, resetAll } = require('./fakes');
const pts = require('../../services/points/points');
const pro = require('../../services/points/pro');
const { earnLive } = require('../../services/points/live');

const { POINTS_START, WATCH_POINTS_PER_DAY, STREAM_POINTS_PER_DAY, applyPointsNow, liveAllowance, resetPointsEarning, setPointsMultiplier } = pts;

const NOW = Date.parse('2026-11-28T12:00:00Z');
let points;
let ledger;
const asked = [];

beforeEach(() => {
    ({ points, ledger } = freshPoints({ token: false, accounts: ['alice', 'bob', 'carol', 'dave', 'fan', 'pro1', 'pro2'] }));
    asked.length = 0;
    // `pro1` and `pro2` are Pro; everyone else is not.
    pro.setPointsProCheck((users) => {
        asked.push([...users]);
        return users.filter((u) => u.startsWith('pro'));
    });
    delete process.env.POINTS_PRO_BONUS;
});
afterEach(() => { delete process.env.POINTS_PRO_BONUS; });
afterAll(() => { pro.setPointsProCheck(null); resetAll(); });

const rows = () => ledger.rows.map((r) => [r.user, r.delta, r.kind, r.proBonus]);

describe('the factor', () => {
    test('1.25 by default; 1, anything not above 1 or above 5, or not a number is off', () => {
        expect(pro.proBonusFactor()).toBe(1.25);
        for (const [raw, f] of [['1.5', 1.5], ['1', 1], ['0.5', 1], ['-2', 1], ['abc', 1], ['6', 1], ['5', 5], ['', 1.25]]) {
            process.env.POINTS_PRO_BONUS = raw;
            expect(pro.proBonusFactor()).toBe(f);
        }
    });

    test('never for a move that is not an earning', () => {
        for (const kind of ['spend', 'refund', 'prediction', 'expire', 'transfer', 'payout', 'magi']) expect(pro.proBonusFor(kind)).toBe(1);
        for (const kind of ['watch', 'login', 'quest', 'referral', 'invited', 'upload']) expect(pro.proBonusFor(kind)).toBe(1.25);
    });

    test('rounds down to whole points, and the base reads back exactly', () => {
        expect(pro.withProBonus(10, 1.25)).toBe(12);
        expect(pro.withProBonus(20, 1.25)).toBe(25);
        expect(pro.withProBonus(3, 1.25)).toBe(3);
        expect(pro.withProBonus(1, 1.25)).toBe(1);
        expect(pro.withProBonus(7, 1)).toBe(7);
        // Never more than the factor.
        for (let base = 1; base <= 500; base++) expect(pro.withProBonus(base, 1.25)).toBeLessThanOrEqual(base * 1.25);
        // [double points, Pro factor]: every base from 1 to 2000 reads back.
        for (let base = 1; base <= 2000; base++) {
            for (const [x, f] of [[1, 1.25], [2, 1.25], [1, 1.5], [2, 1], [1, 1.1], [2, 3]]) expect(pro.baseOf(pro.withProBonus(base * x, f), x * f)).toBe(base);
        }
    });
});

describe('who is Pro', () => {
    test('nobody to ask about: an empty set, no lookup', async () => {
        const before = asked.length;
        expect(await pro.proAccounts([])).toEqual(new Set());
        expect(asked).toHaveLength(before);
    });
});

describe('awards (applyPointsNow)', () => {
    test('a Pro member earns +25%, a member who is not Pro the base; the row says it', async () => {
        const applied = await applyPointsNow(new Map([['pro1', 100], ['fan', 100]]), 'login', undefined, NOW);
        expect([...applied]).toEqual([['pro1', 125], ['fan', 100]]);
        expect(points.balances.get('pro1')).toBe(POINTS_START + 125);
        expect(points.balances.get('fan')).toBe(POINTS_START + 100);
        expect(rows()).toEqual([['pro1', 125, 'login', 1.25], ['fan', 100, 'login', undefined]]);
    });

    test('stacks with double points: 2 x 1.25', async () => {
        setPointsMultiplier(() => 2);
        const applied = await applyPointsNow(new Map([['pro1', 100], ['fan', 100]]), 'quest', 'q1', NOW);
        expect([...applied]).toEqual([['pro1', 250], ['fan', 200]]);
        setPointsMultiplier(null);
    });

    test('never on spends, refunds, payouts, prediction payouts or transfers, and nobody is even asked', async () => {
        for (const kind of ['refund', 'payout', 'prediction', 'transfer']) {
            const applied = await applyPointsNow(new Map([['pro1', 100]]), kind, 'x', NOW);
            expect(applied.get('pro1')).toBe(100);
        }
        expect(await pts.spendPoints('pro1', 50, 'shop:x')).toBe(POINTS_START + 400 - 50);
        expect(asked).toEqual([]);
        expect(ledger.rows.every((r) => r.proBonus === undefined)).toBe(true);
    });

    test('a negative delta is left alone; only the earners are asked', async () => {
        const applied = await applyPointsNow(new Map([['pro1', 40], ['pro2', -10]]), 'login', undefined, NOW);
        expect([...applied]).toEqual([['pro1', 50], ['pro2', -10]]);
        expect(asked).toEqual([['pro1']]);
    });

    test('off (POINTS_PRO_BONUS=1): the base, and Pro is not looked up', async () => {
        process.env.POINTS_PRO_BONUS = '1';
        const applied = await applyPointsNow(new Map([['pro1', 100]]), 'login', undefined, NOW);
        expect(applied.get('pro1')).toBe(100);
        expect(asked).toEqual([]);
    });

    test('a Pro set that cannot be read pays the base, never fails the earning', async () => {
        pro.setPointsProCheck(() => { throw new Error('mongo down'); });
        const applied = await applyPointsNow(new Map([['pro1', 100]]), 'login', undefined, NOW);
        expect(applied.get('pro1')).toBe(100);
    });
});

describe('live earnings (payLive)', () => {
    test('every live kind gets the bonus for a Pro member, on top of double points', async () => {
        setPointsMultiplier((kind, at) => (at >= NOW + 60_000 ? 2 : 1));
        const res = await earnLive([
            { id: 'watch:b1:pro1', user: 'pro1', kind: 'watch', units: 1, at: NOW },
            { id: 'watch:b1:fan', user: 'fan', kind: 'watch', units: 1, at: NOW },
            { id: 'stream:b1:pro2', user: 'pro2', kind: 'stream', units: 2, at: NOW },
            { id: 'watch:b2:pro1', user: 'pro1', kind: 'watch', units: 1, at: NOW + 60_000 },
            { id: 'raid:b1:pro1:fan', user: 'pro1', kind: 'raid', ref: 'fan', at: NOW },
        ], NOW + 120_000);
        expect(res.map((r) => [r.id, r.outcome, r.amount])).toEqual([
            ['watch:b1:pro1', 'paid', 12],
            ['watch:b1:fan', 'paid', 10],
            ['stream:b1:pro2', 'paid', 250],
            ['watch:b2:pro1', 'paid', 25],
            ['raid:b1:pro1:fan', 'paid', 625],
        ]);
        expect(ledger.rows.map((r) => [r.id, r.delta, r.proBonus])).toEqual([
            ['lv:watch:b1:pro1', 12, 1.25],
            ['lv:watch:b1:fan', 10, undefined],
            ['lv:stream:b1:pro2', 250, 1.25],
            ['lv:watch:b2:pro1', 25, 1.25],
            ['lv:raid:b1:pro1:fan', 625, 1.25],
        ]);
        // One look per batch.
        expect(asked).toHaveLength(1);
        setPointsMultiplier(null);
    });

    test('the daily cap counts the base points: a Pro member watches as long as anyone', async () => {
        let base = 0;
        let paid = 0;
        for (let i = 0; i < 200; i += 1) {
            const [r] = await earnLive([{ id: `watch:c${i}:pro1`, user: 'pro1', kind: 'watch', units: 1, at: NOW + i * 1000 }], NOW + 200_000);
            if (r.outcome === 'paid') { base += 10; paid += r.amount; }
        }
        expect(base).toBe(WATCH_POINTS_PER_DAY);
        expect(paid).toBe((WATCH_POINTS_PER_DAY / 10) * 12);
    });
});

describe('the cap after a restart (read back from the ledger)', () => {
    test('Pro rows, doubled or not, count as their base', async () => {
        const at = Date.parse('2026-11-28T12:00:00Z');
        setPointsMultiplier((kind, t) => (t === at - 1_800_000 ? 2 : 1));
        await ledger.insert([
            { id: 'w3', user: 'pro1', delta: 12, kind: 'watch', at: at - 600_000, tx: '', proBonus: 1.25 },      // 10 base
            { id: 'w2', user: 'pro1', delta: 250, kind: 'watch', at: at - 1_800_000, tx: '', proBonus: 1.25 },   // 100 base, x2 x1.25
            { id: 'w1', user: 'pro1', delta: 1000, kind: 'watch', at: at - 3_600_000, tx: '' },                  // before Pro
            { id: 's1', user: 'pro1', delta: 6250, kind: 'stream', at: at - 3_600_000, tx: '', proBonus: 1.25 }, // 5000 base
        ]);
        resetPointsEarning();
        expect(await liveAllowance('pro1', 'watch', 500, at)).toBe(WATCH_POINTS_PER_DAY - 1110);
        expect(await liveAllowance('pro1', 'stream', 5000, at)).toBe(STREAM_POINTS_PER_DAY - 5000);
        setPointsMultiplier(null);
    });
});

describe('the Mongo ledger keeps the factor', () => {
    const testDb = require('../helpers/db');
    const ledgerMod = require('../../services/points/ledger');
    testDb.use();

    test('history reads proBonus back, so the caps and the wallet see it', async () => {
        ledgerMod.setLedgerStore(null);
        await ledgerMod.ledgerStore().insert([
            { ...ledgerMod.newRow('pro1', 12, 'watch', NOW), proBonus: 1.25 },
            ledgerMod.newRow('pro1', 10, 'watch', NOW + 1),
        ]);
        const back = await ledgerMod.ledgerStore().history('pro1', 10);
        expect(back.map((r) => [r.delta, r.proBonus])).toEqual([[10, undefined], [12, 1.25]]);
    });
});
