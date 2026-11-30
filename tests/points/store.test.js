/**
 * The points store, ledger and Hive log (services/points/points.js, ledger.js,
 * log.js), ported from the hangouts tests (test/lib/points.test.ts). The memory
 * stores stand in for the rules; the Mongo stores run against this worker's
 * throwaway database at the end.
 */
const testDb = require('../helpers/db');
const pts = require('../../services/points/points');
const ledgerMod = require('../../services/points/ledger');

const {
    POINTS_START, RAID_POINTS, BOOST_POINTS_MAX, WATCH_POINTS_PER_DAY, STREAM_POINTS_PER_DAY,
    boostReward, chatWords, expirePoints, memoryPointsStore, pointsAccount, pointsHistory, resetPointsEarning,
    setPointsStore, spendPoints, applyPointsNow, liveAllowance, setPointsMultiplier, pointsDetails, flushPoints,
} = pts;
const {
    POINTS_LOG_ID, POINTS_TOKEN_LOG_ID, decodePointsLog, encodePointsLog, logIdFor, logPendingToChain, memoryLedgerStore,
    newRow, replayPointsLog, setLedgerStore, setPointsLogStage, setPointsLogWriter, KIND_CODE, POINTS_KINDS, PRIVATE_REF_KINDS,
} = ledgerMod;

let store;
let ledger;

beforeEach(() => {
    store = memoryPointsStore();
    setPointsStore(store);
    ledger = memoryLedgerStore();
    setLedgerStore(ledger);
    setPointsLogWriter(null);
    setPointsLogStage(async () => 'off');
    setPointsMultiplier(null);
    resetPointsEarning();
});
afterAll(() => { setPointsStore(null); setLedgerStore(null); setPointsMultiplier(null); });

describe('who earns', () => {
    test('only Hive accounts; the host second device is the host', () => {
        expect(pointsAccount('Fan1')).toBe('fan1');
        expect(pointsAccount('badadib~watch')).toBe('badadib');
        expect(pointsAccount('guest-abc123')).toBeNull();
        expect(pointsAccount('obs-ingress-room')).toBeNull();
        expect(pointsAccount(undefined)).toBeNull();
    });

    test('a boost earns 100 plus 100 per HBD, at most 2,000; a point a word, at most 20', () => {
        expect(boostReward(0.5)).toBe(150);
        expect(boostReward(5)).toBe(600);
        expect(boostReward(100)).toBe(BOOST_POINTS_MAX);
        expect(boostReward(0)).toBe(0);
        expect(chatWords('hello  there, friend')).toBe(3);
        expect(chatWords('🔥 🔥 !!!')).toBe(0);
        expect(chatWords(Array(40).fill('word').join(' '))).toBe(20);
    });

    test('every kind has a chain code, and the private kinds are kinds', () => {
        expect(POINTS_KINDS).toContain('watch');
        expect(new Set(Object.values(KIND_CODE)).size).toBe(POINTS_KINDS.length);
        for (const k of PRIVATE_REF_KINDS) expect(POINTS_KINDS).toContain(k);
    });
});

describe('spending and moving points', () => {
    test('takes points only when the balance covers them', async () => {
        expect(await spendPoints('fan', 600, 'badadib-live')).toBe(POINTS_START - 600);
        expect(await spendPoints('fan', 600)).toBeNull();
        expect(store.balances.get('fan')).toBe(POINTS_START - 600);
        expect(ledger.rows).toMatchObject([{ user: 'fan', delta: -600, kind: 'spend', ref: 'badadib-live', tx: null }]);
    });

    test('an earning pays x2 in a double window; a refund never', async () => {
        setPointsMultiplier((kind) => (kind === 'refund' ? 1 : 2));
        const applied = await applyPointsNow(new Map([['fan', 50], ['fan2', -10]]), 'login');
        expect([...applied]).toEqual([['fan', 100], ['fan2', -10]]);
        await applyPointsNow(new Map([['fan', 7]]), 'refund', 'r1');
        expect(store.balances.get('fan')).toBe(POINTS_START + 107);
        expect(ledger.rows.map((r) => [r.user, r.delta, r.kind])).toEqual([['fan', 100, 'login'], ['fan2', -10, 'login'], ['fan', 7, 'refund']]);
        expect((await applyPointsNow(new Map(), 'login')).size).toBe(0);
    });

    test('without agent B\'s events module (or an override) nothing is doubled', () => {
        expect(pts.pointsMultiplier('watch', Date.now())).toBe(1);
    });

    test('history is newest first, pages back with before', async () => {
        await ledger.insert([newRow('fan', 1, 'watch', 1000), newRow('fan', 2, 'watch', 2000), newRow('fan2', 3, 'watch', 3000)]);
        expect((await pointsHistory('Fan', 10)).map((r) => r.delta)).toEqual([2, 1]);
        expect((await pointsHistory('fan', 10, 2000)).map((r) => r.delta)).toEqual([1]);
    });
});

describe('the ledger and the Hive log', () => {
    test('logs unlogged rows as custom_json and keeps them for the next try when Hive fails', async () => {
        await ledger.insert([newRow('fan', 10, 'watch', 1_800_000_000_000), newRow('badadib', -2500, 'spend', 1_800_000_030_000, 'x-room')]);
        const sent = [];
        const ids = [];
        setPointsLogWriter(async () => { throw new Error('down'); });
        expect(await logPendingToChain()).toBe(0);
        expect(ledger.rows.every((r) => r.tx === null)).toBe(true);
        setPointsLogWriter(async (json, id) => { sent.push(json); ids.push(id); return 'tx1'; });
        expect(await logPendingToChain()).toBe(1);
        expect(ids).toEqual(['3speak_points']);
        expect(ledger.rows.every((r) => r.tx === 'tx1')).toBe(true);
        expect(JSON.parse(sent[0])).toEqual({ v: 1, at: 1_800_000_000, m: [['fan', 10, 'w', 0], ['badadib', -2500, 'x', 30, 'x-room']] });
        expect(await logPendingToChain()).toBe(0);
    });

    test('no writer: the rows wait', async () => {
        await ledger.insert([newRow('fan', 10, 'watch', 1_800_000_000_000)]);
        expect(await logPendingToChain()).toBe(0);
    });

    test('never puts what someone watched, voted on or tipped on chain', () => {
        const [p] = encodePointsLog([newRow('fan', 5, 'tip', 1_800_000_000_000, 'alice/video'), newRow('fan', 5, 'raid', 1_800_000_000_000, 'bob')]);
        expect(JSON.parse(p.json).m).toEqual([['fan', 5, 'tp', 0], ['fan', 5, 'r', 0, 'bob']]);
    });

    test('splits big batches under the custom_json size limit and decodes them back', () => {
        const rows = Array.from({ length: 600 }, (_, i) => newRow(`user${i}`, 10, 'watch', 1_800_000_000_000));
        const payloads = encodePointsLog(rows);
        expect(payloads.length).toBeGreaterThan(1);
        for (const p of payloads) expect(Buffer.byteLength(p.json)).toBeLessThanOrEqual(7600);
        const back = payloads.flatMap((p) => decodePointsLog(p.json) ?? []);
        expect(back).toHaveLength(600);
        expect(back[0]).toEqual({ user: 'user0', delta: 10, kind: 'watch', at: 1_800_000_000_000 });
        expect(decodePointsLog('{"v":2}')).toBeNull();
        expect(decodePointsLog('nope')).toBeNull();
        expect(decodePointsLog(JSON.stringify({ v: 1, at: 1, m: ['x', [1, 2, 'w'], ['u', 1, 'zz'], ['u', 2, 'w', undefined, 'ref']] }))).toEqual([{ user: 'u', delta: 2, kind: 'watch', at: 1000, ref: 'ref' }]);
    });

    test('a replay rebuilds balances with the start amount, the floor of 0 and logged expiries', () => {
        const day = 24 * 60 * 60 * 1000;
        const balances = replayPointsLog([
            { user: 'fan', delta: 500, kind: 'boost', at: 0 },
            { user: 'fan', delta: -2000, kind: 'prediction', at: day },
            { user: 'fan2', delta: 10, kind: 'watch', at: day },
            { user: 'fan2', delta: -10, kind: 'expire', at: 91 * day },
            { user: 'fan2', delta: 10, kind: 'watch', at: 92 * day },
        ], POINTS_START);
        expect(balances.get('fan').balance).toBe(0);
        expect(balances.get('fan2').balance).toBe(POINTS_START + 10);
    });

    test('an expiry resets the balance and is a logged movement, in the history and on the chain', async () => {
        const day = 24 * 60 * 60 * 1000;
        await store.apply(new Map([['fan', 700], ['fan2', -300], ['fan3', 0]]));
        expect((await store.details('fan')).expiresAt).toBeInstanceOf(Date);
        expect((await pointsDetails('fan')).expiresAt).toBeInstanceOf(Date);
        expect(await expirePoints(Date.now() + 89 * day)).toBe(0);
        const later = Date.now() + 91 * day;
        expect(await expirePoints(later)).toBe(3);
        // Back where each started (the rows stay), and nothing due until they earn.
        expect([...store.balances]).toEqual([['fan', POINTS_START], ['fan2', POINTS_START], ['fan3', POINTS_START]]);
        expect((await store.details('fan')).expiresAt).toBeNull();
        expect(await expirePoints(later + 91 * day)).toBe(0);
        expect(ledger.rows.map((r) => [r.user, r.delta, r.kind])).toEqual([['fan', -700, 'expire'], ['fan2', 300, 'expire']]);
        const sent = [];
        setPointsLogWriter(async (json) => { sent.push(json); return 'tx9'; });
        await flushPoints(later);
        const back = decodePointsLog(sent[0]) ?? [];
        expect(back.map((m) => m.kind)).toEqual(['expire', 'expire']);
        expect(replayPointsLog([{ user: 'fan', delta: 700, kind: 'boost', at: 0 }, ...back], POINTS_START).get('fan').balance).toBe(POINTS_START);
        await flushPoints(later, { chain: false }); // nothing to do
    });
});

describe('the points log around the 3SP airdrop', () => {
    const T = 1_800_000_000_000;
    const capture = () => {
        const sent = [];
        setPointsLogWriter(async (json, id) => { sent.push({ id, json }); return `tx${sent.length}`; });
        return sent;
    };
    const stage = (s) => setPointsLogStage(async () => s);

    test('two different custom_json ids, and which log a row goes to', () => {
        expect(POINTS_LOG_ID).toBe('3speak_points');
        expect(POINTS_TOKEN_LOG_ID).toBe('3sp_points');
        expect(logIdFor({}, 'off')).toBe('3speak_points');
        expect(logIdFor({ mint: 'pre' }, 'off')).toBe('3speak_points');
        expect(logIdFor({}, 'waiting')).toBeNull();
        expect(logIdFor({ mint: 'pre' }, 'waiting')).toBe('3speak_points');
        expect(logIdFor({}, 'live')).toBe('3sp_points');
        expect(logIdFor({ mint: 'm-abc' }, 'live')).toBe('3sp_points');
        expect(logIdFor({ mint: 'burn' }, 'live')).toBe('3sp_points');
        expect(logIdFor({ mint: 'pre' }, 'live')).toBe('3speak_points');
    });

    test('between setting the token and the airdrop nothing new is logged; an unreadable stage holds too', async () => {
        await ledger.insert([newRow('fan', 10, 'watch', T)]);
        const sent = capture();
        stage('waiting');
        expect(await logPendingToChain()).toBe(0);
        setPointsLogStage(async () => { throw new Error('mongo down'); });
        expect(await logPendingToChain()).toBe(0);
        expect(sent).toEqual([]);
        expect(ledger.rows[0].tx).toBeNull();
    });

    test('the whole switch: the old log replays to exactly the airdrop, the new log has only what came after', async () => {
        await ledger.insert([newRow('fan', 500, 'watch', T), newRow('fan2', -200, 'spend', T + 1000, 'room')]);
        const sent = capture();
        expect(await logPendingToChain()).toBe(1);
        stage('waiting');
        await ledger.insert([newRow('fan', 30, 'chat', T + 60_000), newRow('fan3', 70, 'stream', T + 9 * 60_000)]);
        expect(await logPendingToChain()).toBe(0);
        const snapshot = T + 5 * 60_000;
        const covered = ledger.rows.filter((r) => r.at <= snapshot);
        const airdrop = replayPointsLog(covered, POINTS_START);
        for (const r of covered) r.mint = 'pre';
        stage('live');
        await ledger.insert([newRow('fan', 40, 'watch', T + 20 * 60_000), newRow('fan2', -100, 'spend', T + 21 * 60_000, 'room', 'burn')]);
        await logPendingToChain();

        expect(ledger.rows.every((r) => r.tx)).toBe(true);
        const old = sent.filter((p) => p.id === '3speak_points').flatMap((p) => decodePointsLog(p.json) ?? []);
        const after = sent.filter((p) => p.id === '3sp_points').flatMap((p) => decodePointsLog(p.json) ?? []);
        expect(old.map((m) => [m.user, m.delta])).toEqual([['fan', 500], ['fan2', -200], ['fan', 30]]);
        expect(replayPointsLog(old, POINTS_START)).toEqual(airdrop);
        expect(after.map((m) => [m.user, m.delta]).sort()).toEqual([['fan', 40], ['fan2', -100], ['fan3', 70]].sort());
        expect(old.length + after.length).toBe(ledger.rows.length);
    });

    test('a long backlog drains a few payloads at a time', async () => {
        await ledger.insert(Array.from({ length: 300 }, (_, i) => newRow(`user${i}`, 10, 'watch', T)));
        capture();
        expect(await logPendingToChain(1)).toBe(1);
        expect(ledger.rows.filter((r) => !r.tx).length).toBeGreaterThan(0);
    });
});

describe('daily caps on watching and streaming', () => {
    test('pays up to the cap per UTC day, the rest of the day nothing, again the next day', async () => {
        const day = Date.parse('2026-11-28T10:00:00Z');
        let watch = 0;
        for (let i = 0; i < 200; i += 1) watch += await liveAllowance('capfan', 'watch', 10, day + i * 60_000);
        expect(watch).toBe(WATCH_POINTS_PER_DAY);
        let stream = 0;
        for (let i = 0; i < 100; i += 1) stream += await liveAllowance('capstar', 'stream', 100, day + i * 60_000);
        expect(stream).toBe(STREAM_POINTS_PER_DAY);
        expect(await liveAllowance('capfan', 'watch', 10, day + 86_400_000)).toBe(10);
    });

    test('after a restart the day so far is read back from the ledger, as base points', async () => {
        const at = Date.parse('2026-11-28T12:00:00Z');
        setPointsMultiplier((kind, t) => (t === at - 1_800_000 ? 2 : 1));
        await ledger.insert([
            { id: 'w2', user: 'backfan', delta: 200, kind: 'watch', at: at - 1_800_000, tx: '' }, // 100 base, doubled
            { id: 'w1', user: 'backfan', delta: 1000, kind: 'watch', at: at - 3_600_000, tx: '' },
            { id: 'w0', user: 'backfan', delta: 500, kind: 'watch', at: at - 86_400_000, tx: '' },
        ]);
        expect(await liveAllowance('backfan', 'watch', 10, at)).toBe(10);
        expect(await liveAllowance('backfan', 'watch', 500, at)).toBe(90);
        await pts.returnLiveAllowance('backfan', 'watch', 50, at);
        expect(await liveAllowance('backfan', 'watch', 500, at)).toBe(50);
    });

    test('raids and battles once an hour per pair; the sweep forgets old windows', () => {
        const t = 1_800_000_000_000;
        expect(pts.pairDue('raid', 'a1a', 'b1b', t, 'a1a')).toBe(true);
        expect(pts.pairDue('raid', 'b1b', 'a1a', t + 1000, 'a1a')).toBe(false);
        expect(pts.pairDue('battle', 'b1b', 'a1a', t, 'b1b')).toBe(true);
        pts.pairForget('battle', 'a1a', 'b1b', 'b1b');
        expect(pts.pairDue('battle', 'b1b', 'a1a', t, 'b1b')).toBe(true);
        pts.sweepPoints(t + pts.PAIR_REWARD_GAP_MS);
        expect(pts.pairDue('raid', 'a1a', 'b1b', t + pts.PAIR_REWARD_GAP_MS, 'a1a')).toBe(true);
        expect(RAID_POINTS).toBe(500);
    });
});

describe('the memory ledger matches the Mongo one', () => {
    test('earned groups per UTC day and kind, transfers one each; claims and removal', async () => {
        const T = Date.parse('2026-11-28T10:00:00Z');
        await ledger.insert([
            newRow('alice', 10, 'watch', T), newRow('alice', 5, 'watch', T + 1000), { ...newRow('alice', 7, 'transfer', T + 2000, 'bob'), id: 't1' },
            newRow('alice', -3, 'spend', T + 3000), newRow('alice', 9, 'expire', T + 4000), newRow('alice', 1, 'watch', T - 86_400_000),
        ]);
        expect(await ledger.earned('alice', T - 1, 10)).toEqual([
            { day: '2026-11-28', kind: 'transfer', points: 7, count: 1, at: T + 2000, ref: 'bob', id: 't1' },
            { day: '2026-11-28', kind: 'watch', points: 15, count: 2, at: T + 1000 },
        ]);
        expect(await ledger.earliest('alice', 'watch')).toBe(T - 86_400_000);
        expect(await ledger.earliest('bob', 'watch')).toBeNull();
        expect(await ledger.unmintedTotal('alice')).toBe(32);
        expect(await ledger.insertNew([{ ...newRow('a', 1, 'watch', T), id: 't1' }, { ...newRow('a', 1, 'watch', T), id: 'n1' }])).toEqual(['n1']);
        expect([...await ledger.existing(['n1', 'zz'])]).toEqual(['n1']);
        await ledger.remove(['n1']);
        expect((await ledger.existing(['n1'])).size).toBe(0);
    });
});

describe('the Mongo stores', () => {
    const db = testDb.use();
    beforeEach(() => { setPointsStore(null); setLedgerStore(null); });

    test('balances start at POINTS_START, never go below 0, and a spend is atomic', async () => {
        const s = pts.pointsStore();
        expect(await s.get('alice')).toBe(POINTS_START);
        expect(await s.details('alice')).toEqual({ balance: POINTS_START, expiresAt: null });
        await s.apply(new Map([['alice', 500], ['bob', -5000]]));
        await s.apply(new Map());
        expect(await s.get('alice')).toBe(POINTS_START + 500);
        expect(await s.get('bob')).toBe(0);
        expect((await s.details('alice')).expiresAt).toBeInstanceOf(Date);
        const results = await Promise.all([s.spend('alice', 1000), s.spend('alice', 1000)]);
        expect(results.filter((r) => r !== null)).toEqual([500]);
        expect(await s.get('alice')).toBe(500);
        expect(await s.spend('carol', 2000)).toBeNull();
        expect((await db().collection('points').findOne({ user: 'carol' })).balance).toBe(POINTS_START);
    });

    test('expiry resets only rows still untouched, each to its own start', async () => {
        const s = pts.pointsStore();
        await s.apply(new Map([['alice', 10], ['bob', 0]]));
        // carol is an account from before 2026-11-30: a row without `start`.
        await db().collection('points').insertOne({ user: 'carol', balance: 1500, expiresAt: new Date(Date.now() - 1000) });
        await db().collection('points').updateOne({ user: 'alice' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        const gone = await s.expire(Date.now(), 10);
        expect(gone.sort((a, b) => a.user.localeCompare(b.user))).toEqual([
            { user: 'alice', balance: POINTS_START + 10, start: POINTS_START },
            { user: 'carol', balance: 1500, start: POINTS_START },
        ]);
        const rows = await db().collection('points').find({}, { projection: { _id: 0, user: 1, balance: 1, start: 1, expiresAt: 1 } }).sort({ user: 1 }).toArray();
        expect(rows.map((r) => [r.user, r.balance, r.start, r.expiresAt instanceof Date])).toEqual([
            ['alice', POINTS_START, POINTS_START, false], ['bob', POINTS_START, POINTS_START, true], ['carol', POINTS_START, POINTS_START, false],
        ]);
        expect(await s.expire(Date.now(), 10)).toEqual([]);
    });

    test('the ledger: claim-first inserts, history, the mint queue and the bell groups', async () => {
        const l = ledgerMod.ledgerStore();
        const T = Date.parse('2026-11-28T10:00:00Z');
        const a = { ...newRow('alice', 10, 'watch', T), id: 'lv:a' };
        const b = { ...newRow('alice', 5, 'transfer', T + 1000, 'bob'), id: 'lv:b' };
        expect(await l.insertNew([a, b])).toEqual(['lv:a', 'lv:b']);
        expect(await l.insertNew([a, { ...newRow('alice', 3, 'chat', T + 2000), id: 'lv:c' }])).toEqual(['lv:c']);
        expect(await l.insertNew([])).toEqual([]);
        expect([...await l.existing(['lv:a', 'lv:x'])]).toEqual(['lv:a']);
        expect((await l.existing([])).size).toBe(0);
        await l.remove(['lv:c']);
        await l.remove([]);
        await l.insert([]);
        await l.insert([newRow('alice', -4, 'spend', T + 3000, 'room'), newRow('bob', 7, 'watch', T + 500)]);
        expect((await l.history('alice', 10)).map((r) => r.id)).toEqual([expect.any(String), 'lv:b', 'lv:a']);
        expect((await l.history('alice', 10, T + 1000)).map((r) => r.id)).toEqual(['lv:a']);
        expect((await l.unminted(10)).map((r) => r.delta)).toEqual([10, 7, 5]);
        expect(await l.unmintedTotal('alice')).toBe(15);
        await l.setMint(['lv:a'], 'm-1', null);
        await l.setMint(['lv:a'], 'm-2', null); // not from null any more: unchanged
        await l.setMint([], 'm-3');
        expect(await l.unmintedTotal('alice')).toBe(5);
        expect((await l.unminted(10)).find((r) => r.id === 'lv:a')).toBeUndefined();
        expect(await l.earliest('alice', 'watch')).toBe(T);
        expect(await l.earliest('alice', 'raid')).toBeNull();
        const unlogged = await l.unlogged(10);
        expect(unlogged).toHaveLength(4);
        await l.markLogged(unlogged.map((r) => r.id), 'tx1');
        expect(await l.unlogged(10)).toEqual([]);
        const groups = await l.earned('alice', T - 1, 10);
        expect(groups).toEqual([
            { day: '2026-11-28', kind: 'transfer', points: 5, count: 1, at: T + 1000, ref: 'bob', id: 'lv:b' },
            { day: '2026-11-28', kind: 'watch', points: 10, count: 1, at: T },
        ]);
        const doc = await db().collection('points-ledger').findOne({ id: 'lv:a' });
        expect(doc.at).toBeInstanceOf(Date);
        expect(doc.expiresAt.getTime() - doc.at.getTime()).toBe(ledgerMod.LEDGER_TTL_MS);
    });
});
