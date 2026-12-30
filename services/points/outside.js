/**
 * 3SP that moved on Magi outside 3Speak: a swap on a Magi DEX pool, a transfer
 * from someone's own Magi wallet, adding liquidity to a pool. The wallet's
 * balance (Mongo, points.js) only follows what 3Speak itself does (earnings,
 * mints, spends, transfers, memberships), so without this a swap is on chain
 * but never in the balance the site shows.
 *
 * Every minute (writer only) the 3SP `transfer` events are read from the
 * Okinoko indexer (OKI_HASURA_URL), oldest first, from where the last run
 * stopped (state doc `outside-cursor` in points-token). An event is left alone
 * when it is a mint (from '') or when its transaction is one 3Speak made: a
 * points spend or transfer (points-spends.tx), a mint batch (points-mint.tx), a
 * membership pay (points-membership-pays approveTx/payTx) or collect
 * (points-membership-collects.id). Any other event that touches a hive:
 * account becomes a ledger row of kind `magi` for that account (+ in, - out;
 * ref: `dex` for a DEX pool, the other account's name, or `contract:<id>`) and
 * moves its balance by the same amount. The row needs no mint (`mint: 'chain'`:
 * already on chain) and goes into the Hive points log like every other row.
 *
 * A row id comes from the event's log hash, so an event is counted once however
 * often it is read. A swap with a registered DEX pool counts at once; anything
 * else waits OUTSIDE_SETTLE_MS first, so a wallet-signed 3Speak spend whose
 * txid the client reports a little later is known by then and not counted
 * twice.
 */
const { lazyCollections } = require('./db');
const { tokenContract } = require('./magi');
const { pointsStore } = require('./points');
const { ledgerStore } = require('./ledger');
const { tokenConfigured, tokenLive } = require('./token');
const { registerPointsTimer } = require('./timers');

/** How long an event that could still be a 3Speak spend waits before it counts. */
// Owner 2026-12-30: a transfer made on Magi shows within about 5 minutes.
const OUTSIDE_SETTLE_MS = 5 * 60 * 1000;
// The indexer answers at most 100 rows a query, whatever the limit says.
const PAGE = 100;
const MAX_PAGES = 20;
const POOLS_TTL_MS = 10 * 60 * 1000;
const TICK_MS = 60 * 1000;

const hasuraUrl = () => process.env.OKI_HASURA_URL || 'https://api.okinoko.io/hasura/v1/graphql';

let fetchFn = (input, init) => fetch(input, init);
/** Tests: answer the indexer (null: the real fetch). */
function setOutsideIndexerFetch(fn) { fetchFn = fn || ((input, init) => fetch(input, init)); }

async function hasura(query, variables) {
    const res = await fetchFn(hasuraUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`indexer ${res.status}`);
    const body = await res.json();
    if ((body.errors && body.errors.length) || !body.data) throw new Error((body.errors && body.errors[0] && body.errors[0].message) || 'indexer: no data');
    return body.data;
}

// ── store: the cursor and which transactions are 3Speak's own ─────────────

function memoryOutsideStore() {
    let cursor = null;
    const known = new Set();
    return {
        known,
        async cursor() { return cursor; },
        async setCursor(c) { cursor = { ...c }; },
        async knownTxs(txs) { return new Set(txs.filter((t) => known.has(t))); },
    };
}

const collections = lazyCollections(async (db) => ({
    state: db.collection('points-token'),
    spends: db.collection('points-spends'),
    mints: db.collection('points-mint'),
    pays: db.collection('points-membership-pays'),
    collects: db.collection('points-membership-collects'),
}));

const mongoOutsideStore = {
    async cursor() {
        const c = await collections();
        if (!c) return fallback.cursor();
        const d = await c.state.findOne({ _id: 'outside-cursor' });
        return d ? { height: d.height, id: d.id } : null;
    },
    async setCursor({ height, id }) {
        const c = await collections();
        if (!c) return fallback.setCursor({ height, id });
        await c.state.updateOne({ _id: 'outside-cursor' }, { $set: { height, id, at: new Date() } }, { upsert: true });
    },
    async knownTxs(txs) {
        const c = await collections();
        if (!c) return fallback.knownTxs(txs);
        if (!txs.length) return new Set();
        const [spends, mints, pays, collects] = await Promise.all([
            c.spends.find({ tx: { $in: txs } }, { projection: { _id: 0, tx: 1 } }).toArray(),
            c.mints.find({ tx: { $in: txs } }, { projection: { _id: 0, tx: 1 } }).toArray(),
            c.pays.find({ $or: [{ payTx: { $in: txs } }, { approveTx: { $in: txs } }] }, { projection: { _id: 0, payTx: 1, approveTx: 1 } }).toArray(),
            c.collects.find({ id: { $in: txs } }, { projection: { _id: 0, id: 1 } }).toArray(),
        ]);
        const out = new Set();
        for (const d of spends) out.add(d.tx);
        for (const d of mints) out.add(d.tx);
        for (const d of pays) { if (d.payTx) out.add(d.payTx); if (d.approveTx) out.add(d.approveTx); }
        for (const d of collects) out.add(d.id);
        return out;
    },
};

const fallback = memoryOutsideStore();
let store = mongoOutsideStore;
/** Tests swap the store (null: back to Mongo). */
function setOutsideStore(next) { store = next || mongoOutsideStore; }

// ── the indexer ───────────────────────────────────────────────────────────

let pools = { at: 0, set: null };
/** The registered Magi DEX pool contracts (`contract:<id>`), cached. */
async function dexPools(now) {
    if (pools.set && now - pools.at < POOLS_TTL_MS) return pools.set;
    const data = await hasura('{ dex_pool_registry { pool_contract } }');
    pools = { at: now, set: new Set((data.dex_pool_registry || []).map((p) => `contract:${p.pool_contract}`)) };
    return pools.set;
}

const EVENTS_Q = `query($c: String!, $h: bigint!, $i: Int!, $n: Int!) {
  magi_token_transfer_events(
    where: { indexer_contract_id: { _eq: $c }, _or: [
      { indexer_block_height: { _gt: $h } },
      { indexer_block_height: { _eq: $h }, indexer_id: { _gt: $i } } ] },
    order_by: [{ indexer_block_height: asc }, { indexer_id: asc }], limit: $n
  ) { from to amount indexer_tx_hash indexer_log_hash indexer_id indexer_block_height indexer_ts }
}`;

/** The indexer's time ('2026-12-03T19:10:45', UTC without a zone) in ms. */
const indexerMs = (s) => {
    const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? s : `${s}Z`);
    return Number.isFinite(t) ? t : 0;
};
/** A nested call's event carries `<txid>-<n>`: the transaction is the txid. */
const baseTx = (h) => String(h || '').split('-')[0].toLowerCase();
const hiveName = (addr) => (String(addr).startsWith('hive:') ? String(addr).slice(5).toLowerCase() : null);

/** What a row names as the other side: `dex`, an account, or `contract:<id>`. */
function otherSide(addr, dex) {
    if (dex.has(addr)) return 'dex';
    return hiveName(addr) || String(addr) || 'magi';
}

// ── one run ───────────────────────────────────────────────────────────────

let log = (m) => console.log(m);

/**
 * Read what is new, count what came from outside 3Speak. Returns
 * { seen, counted: [{ user, delta, ref }], waiting }.
 */
async function outsideTick(now = Date.now()) {
    const out = { seen: 0, counted: [], waiting: 0 };
    if (!tokenConfigured() || !(await tokenLive(now))) return out;
    const contract = tokenContract();
    const dex = await dexPools(now);
    let cursor = (await store.cursor()) || { height: 0, id: 0 };
    let from = cursor;
    let held = false; // an event still waits: the cursor stays before it
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const data = await hasura(EVENTS_Q, { c: contract, h: from.height, i: from.id, n: PAGE });
        const events = data.magi_token_transfer_events || [];
        if (!events.length) break;
        out.seen += events.length;
        const known = await store.knownTxs([...new Set(events.map((e) => baseTx(e.indexer_tx_hash)))]);
        const rows = [];
        for (const e of events) {
            const at = indexerMs(e.indexer_ts) || now;
            const amount = Math.floor(Number(e.amount));
            const fromUser = hiveName(e.from);
            const toUser = hiveName(e.to);
            const skip = e.from === '' || known.has(baseTx(e.indexer_tx_hash)) || !(amount > 0)
                || (!fromUser && !toUser) || (fromUser && fromUser === toUser);
            if (!skip) {
                // Only a DEX pool is surely not a 3Speak spend; anything else settles first.
                const settled = dex.has(e.from) || dex.has(e.to) || now - at >= OUTSIDE_SETTLE_MS;
                if (!settled) {
                    held = true;
                    out.waiting += 1;
                    continue;
                }
                const id = `mg-${String(e.indexer_log_hash || `${e.indexer_tx_hash}-${e.indexer_id}`).slice(0, 40)}`;
                const mk = (user, delta, other, side) => ({
                    id: `${id}-${side}`, user, delta, kind: 'magi', ref: otherSide(other, dex), at, tx: null, mint: 'chain',
                });
                if (fromUser) rows.push(mk(fromUser, -amount, e.to, 'o'));
                if (toUser) rows.push(mk(toUser, amount, e.from, 'i'));
            }
            if (!held) cursor = { height: Number(e.indexer_block_height), id: Number(e.indexer_id) };
        }
        if (rows.length) {
            // Rows first, balances only for rows that are new: an event never counts twice.
            const fresh = new Set(await ledgerStore().insertNew(rows));
            const deltas = new Map();
            for (const r of rows) {
                if (!fresh.has(r.id)) continue;
                deltas.set(r.user, (deltas.get(r.user) || 0) + r.delta);
                out.counted.push({ user: r.user, delta: r.delta, ref: r.ref });
            }
            if (deltas.size) await pointsStore().apply(deltas);
        }
        const last = events[events.length - 1];
        from = { height: Number(last.indexer_block_height), id: Number(last.indexer_id) };
    }
    const before = await store.cursor();
    if (!before || before.height !== cursor.height || before.id !== cursor.id) await store.setCursor(cursor);
    for (const c of out.counted) log(`[Points] 3SP moved outside 3Speak: @${c.user} ${c.delta > 0 ? '+' : ''}${c.delta} (${c.ref})`);
    return out;
}

function startPointsOutside(logFn = console.log) {
    log = logFn;
    registerPointsTimer('points-outside', () => outsideTick(), TICK_MS, { firstMs: 45_000 });
}

/** Tests. */
function resetPointsOutside() { pools = { at: 0, set: null }; }

module.exports = {
    OUTSIDE_SETTLE_MS, outsideTick, startPointsOutside, resetPointsOutside, setOutsideStore, memoryOutsideStore, mongoOutsideStore,
    setOutsideIndexerFetch,
};
