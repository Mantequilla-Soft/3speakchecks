/**
 * 3SP moved on Magi outside 3Speak (services/points/outside.js): a DEX swap or
 * a wallet transfer reaches the balance and the history as a `magi` row, once;
 * mints and 3Speak's own transactions never do; anything that is not a DEX
 * pool waits until a late-reported 3Speak spend would be known. The indexer is
 * a fake, the stores are the in-memory ones (tests/points/fakes.js).
 */
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';

const { freshPoints, resetAll } = require('./fakes');
const { POINTS_KINDS } = require('../../services/points/ledger');
const { KIND_CODE } = require('../../services/points/log');
const O = require('../../services/points/outside');

const POOL = 'vsc1pool';
const NOW = Date.parse('2026-12-03T20:00:00Z');
const iso = (ms) => new Date(ms).toISOString().slice(0, 19); // the indexer: UTC, no zone
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

let events;
let store;
let points;
let ledger;
let n;
let down;

const ev = (from, to, amount, { tx, at = NOW - 60_000, height } = {}) => {
    n += 1;
    events.push({
        from, to, amount, indexer_tx_hash: tx || n.toString(16).padStart(40, 'a'), indexer_log_hash: `log${n}`,
        indexer_id: n, indexer_block_height: height ?? 1000 + n, indexer_ts: iso(at),
    });
};

beforeEach(() => {
    ({ points, ledger } = freshPoints());
    store = O.memoryOutsideStore();
    O.setOutsideStore(store);
    O.resetPointsOutside();
    events = [];
    n = 0;
    down = false;
    O.setOutsideIndexerFetch(async (_url, init) => {
        if (down) return new Response('{}', { status: 503 });
        const { query, variables } = JSON.parse(String(init.body));
        if (query.includes('dex_pool_registry')) return json({ data: { dex_pool_registry: [{ pool_contract: POOL }] } });
        const after = events.filter((e) => e.indexer_block_height > variables.h
            || (e.indexer_block_height === variables.h && e.indexer_id > variables.i));
        // Like the real indexer: never more than 100 rows a query.
        return json({ data: { magi_token_transfer_events: after.slice(0, Math.min(variables.n, 100)) } });
    });
});
afterAll(() => { O.setOutsideStore(null); O.setOutsideIndexerFetch(null); resetAll(); });

// Balances as moved since the start of the test (the memory store starts an account at its start).
let base = new Map();
const balance = async (u) => (await points.get(u)) - (base.get(u) ?? 0);
const snapshot = async () => { base = new Map(); for (const u of ['alice', 'bob', 'carol', 'dave', 'fan']) base.set(u, await points.get(u)); };
const magiRows = () => ledger.rows.filter((r) => r.kind === 'magi');

test('is a points kind with its own log code', () => {
    expect(POINTS_KINDS).toContain('magi');
    expect(KIND_CODE.magi).toBe('mg');
});

test('a DEX swap counts at once: balance, a magi row (already on chain), and only once', async () => {
    await snapshot();
    ev(`contract:${POOL}`, 'hive:alice', 3279, { tx: 'f'.repeat(40) + '-1', at: NOW - 5_000 });
    const r = await O.outsideTick(NOW);
    expect(r.counted).toEqual([{ user: 'alice', delta: 3279, ref: 'dex' }]);
    expect(await balance('alice')).toBe(3279);
    expect(magiRows()).toEqual([expect.objectContaining({ user: 'alice', delta: 3279, ref: 'dex', mint: 'chain', tx: null })]);
    // Read again (the cursor lost, or the same page twice): nothing more.
    await store.setCursor({ height: 0, id: 0 });
    expect((await O.outsideTick(NOW)).counted).toEqual([]);
    expect(await balance('alice')).toBe(3279);
    expect(magiRows()).toHaveLength(1);
});

test('selling or adding liquidity takes the points off', async () => {
    await snapshot();
    ev('hive:bob', `contract:${POOL}`, 400);
    await O.outsideTick(NOW);
    expect(await balance('bob')).toBe(-400);
    expect(magiRows()[0]).toMatchObject({ user: 'bob', delta: -400, ref: 'dex' });
});

test('mints and 3Speak\'s own transactions are left alone', async () => {
    await snapshot();
    ev('', 'hive:alice', 500, { at: NOW - 3_600_000 }); // a mint batch
    ev('hive:alice', '', 20, { tx: 'b'.repeat(40), at: NOW - 3_600_000 }); // a burn 3Speak sent
    ev('hive:alice', 'hive:bob', 30, { tx: 'c'.repeat(40), at: NOW - 3_600_000 }); // a points transfer on 3Speak
    ev('hive:bob', 'contract:vsc1subs', 10, { tx: `${'d'.repeat(40)}-2`, at: NOW - 3_600_000 }); // a membership pay (nested)
    store.known.add('b'.repeat(40));
    store.known.add('c'.repeat(40));
    store.known.add('d'.repeat(40));
    const r = await O.outsideTick(NOW);
    expect(r.seen).toBe(4);
    expect(r.counted).toEqual([]);
    expect(await balance('alice')).toBe(0);
    expect(await balance('bob')).toBe(0);
    expect(await store.cursor()).toEqual({ height: events[3].indexer_block_height, id: 4 });
});

test('a wallet transfer outside 3Speak waits until it cannot be a late 3Speak spend, then moves both sides', async () => {
    await snapshot();
    ev('hive:alice', 'hive:bob', 200, { at: NOW - 60_000 });
    ev(`contract:${POOL}`, 'hive:carol', 7, { at: NOW - 30_000 }); // a later swap still counts at once
    let r = await O.outsideTick(NOW);
    expect(r.waiting).toBe(1);
    expect(r.counted).toEqual([{ user: 'carol', delta: 7, ref: 'dex' }]);
    expect(await balance('alice')).toBe(0);
    expect(await store.cursor()).toEqual({ height: 0, id: 0 }); // stays before the waiting one
    r = await O.outsideTick(NOW + O.OUTSIDE_SETTLE_MS);
    expect(r.counted).toEqual([{ user: 'alice', delta: -200, ref: 'bob' }, { user: 'bob', delta: 200, ref: 'alice' }]);
    expect(await balance('alice')).toBe(-200);
    expect(await balance('bob')).toBe(200);
    expect(await balance('carol')).toBe(7); // not twice
    expect(await store.cursor()).toEqual({ height: events[1].indexer_block_height, id: 2 });
});

test('a transfer 3Speak reports late is known by then and never counts', async () => {
    await snapshot();
    ev('hive:alice', 'hive:bob', 200, { tx: 'e'.repeat(40), at: NOW - 60_000 });
    await O.outsideTick(NOW);
    store.known.add('e'.repeat(40)); // the client posted the wallet's txid
    expect((await O.outsideTick(NOW + O.OUTSIDE_SETTLE_MS)).counted).toEqual([]);
    expect(await balance('alice')).toBe(0);
});

test('another contract is named by its id; a self transfer changes nothing', async () => {
    ev('contract:vsc1lottery', 'hive:dave', 25, { at: NOW - O.OUTSIDE_SETTLE_MS });
    ev('hive:dave', 'hive:dave', 5, { at: NOW - O.OUTSIDE_SETTLE_MS });
    expect((await O.outsideTick(NOW)).counted).toEqual([{ user: 'dave', delta: 25, ref: 'contract:vsc1lottery' }]);
});

test('pages through many events in one run', async () => {
    await snapshot();
    for (let i = 0; i < 450; i += 1) ev(`contract:${POOL}`, 'hive:fan', 1, { height: 5000 + Math.floor(i / 3) });
    const r = await O.outsideTick(NOW);
    expect(r.seen).toBe(450);
    expect(await balance('fan')).toBe(450);
});

test('does nothing while the token is off, and fails loudly when the indexer is down', async () => {
    freshPoints({ token: false });
    ev(`contract:${POOL}`, 'hive:alice', 5);
    expect(await O.outsideTick(NOW)).toEqual({ seen: 0, counted: [], waiting: 0 });
    freshPoints();
    down = true;
    await expect(O.outsideTick(NOW)).rejects.toThrow('indexer 503');
});
