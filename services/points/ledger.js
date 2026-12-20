/**
 * Every points movement, kept twice (ported from the hangouts server,
 * lib/pointsLedger.ts):
 *
 *   points-ledger   Mongo rows the wallet's history reads (newest first).
 *   Hive            one custom_json `3speak_points` per batch, signed by the
 *                   points account (@threespeak-pro), so every balance can be
 *                   rebuilt from the chain alone (replayPointsLog).
 *
 * The chain is public: watching and chat rows carry no stream, or anyone could
 * read a viewer's viewing history there. Boosts, raids and battles name the
 * other side (public anyway). A row is written to Mongo first and logged to
 * the chain on the next batch; a failed broadcast is retried with the next one.
 *
 * With the 3SP token the log id changes at the airdrop (`3speak_points` before,
 * `3sp_points` after, see log.js), so replaying the old log gives the airdrop
 * and nothing after it is counted twice. From setting the token contract until
 * the airdrop is done nothing new is logged: a row logged then could not tell
 * which side of the airdrop it is on.
 *
 * A row: { id, user, delta, kind, ref?, at (ms), tx: txid|null, mint?, proBonus? }.
 * `proBonus`: the factor of the Pro bonus this earning got (services/points/pro.js).
 * `mint` (the 3SP token, token.js): the mint batch that put an earning on Magi;
 * null/absent: not minted yet (only rows with delta > 0 ever are). `pre`: from
 * before the token (the airdrop covers it). `burn`: a spend the user burned on
 * Magi. `chain`: points sent between accounts with a Magi transfer, already
 * where they belong. `skip:<why>`: never minted (no such Hive account).
 */
const crypto = require('crypto');
const log = require('./log');
const { lazyCollections, ensureIndex } = require('./db');

const { POINTS_LOG_ID, POINTS_TOKEN_LOG_ID, encodePointsLog } = log;

const LEDGER_TTL_MS = 400 * 24 * 60 * 60 * 1000;

function newRow(user, delta, kind, at, ref, mint) {
    return {
        id: `${at.toString(36)}-${crypto.randomBytes(5).toString('hex')}`, user, delta, kind, ...(ref ? { ref } : {}), at, tx: null,
        ...(mint ? { mint } : {}),
    };
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// ── store ─────────────────────────────────────────────────────────────────

function memoryLedgerStore() {
    const rows = [];
    return {
        rows,
        async insert(add) { rows.push(...add.map((r) => ({ ...r }))); },
        async insertNew(add) {
            const have = new Set(rows.map((r) => r.id));
            const out = [];
            for (const r of add) {
                if (have.has(r.id)) continue;
                have.add(r.id);
                rows.push({ ...r });
                out.push(r.id);
            }
            return out;
        },
        async existing(ids) {
            const want = new Set(ids);
            return new Set(rows.filter((r) => want.has(r.id)).map((r) => r.id));
        },
        async remove(ids) {
            for (let i = rows.length - 1; i >= 0; i -= 1) if (ids.includes(rows[i].id)) rows.splice(i, 1);
        },
        async unlogged(limit) { return rows.filter((r) => !r.tx).sort((a, b) => a.at - b.at).slice(0, limit); },
        async markLogged(ids, tx) { for (const r of rows) if (ids.includes(r.id)) r.tx = tx; },
        async history(user, limit, before) {
            return rows.filter((r) => r.user === user && (before === undefined || r.at < before))
                .sort((a, b) => b.at - a.at).slice(0, limit);
        },
        async unminted(limit) {
            return rows.filter((r) => r.delta > 0 && !r.mint).sort((a, b) => a.at - b.at).slice(0, limit).map((r) => ({ ...r }));
        },
        async setMint(ids, mint, onlyFrom) {
            for (const r of rows) {
                if (!ids.includes(r.id)) continue;
                if (onlyFrom !== undefined && (r.mint ?? null) !== onlyFrom) continue;
                r.mint = mint;
            }
        },
        async unmintedTotal(user) {
            return rows.filter((r) => r.user === user && r.delta > 0 && !r.mint).reduce((n, r) => n + r.delta, 0);
        },
        async earliest(user, kind) {
            const ats = rows.filter((r) => r.user === user && r.kind === kind).map((r) => r.at);
            return ats.length ? Math.min(...ats) : null;
        },
        async earned(user, since, limit) {
            const groups = new Map();
            const mine = rows.filter((r) => r.user === user && r.at >= since && r.delta > 0 && r.kind !== 'expire')
                .sort((a, b) => b.at - a.at);
            for (const r of mine) {
                const day = utcDay(r.at);
                const k = `${day}|${r.kind}|${r.kind === 'transfer' ? r.id : ''}`;
                const g = groups.get(k);
                if (g) { g.points += r.delta; g.count += 1; continue; }
                groups.set(k, {
                    day, kind: r.kind, points: r.delta, count: 1, at: r.at,
                    ...(r.ref ? { ref: r.ref } : {}), ...(r.kind === 'transfer' ? { id: r.id } : {}),
                });
            }
            return [...groups.values()].sort((a, b) => b.at - a.at).slice(0, limit);
        },
    };
}

const collection = lazyCollections(async (db) => {
    const c = db.collection('points-ledger');
    await ensureIndex(c, { id: 1 }, { unique: true });
    await ensureIndex(c, { user: 1, at: -1 });
    await ensureIndex(c, { tx: 1, at: 1 });
    // The mint queue: earnings not on Magi yet, oldest first.
    await ensureIndex(c, { mint: 1, at: 1 }, { partialFilterExpression: { delta: { $gt: 0 } } });
    // The "Points earned" leaderboard: earnings inside a window, every account.
    await ensureIndex(c, { at: -1 }, { partialFilterExpression: { delta: { $gt: 0 } } });
    // The chain keeps them for good; the wallet's history needs about a year.
    await ensureIndex(c, { expiresAt: 1 }, { expireAfterSeconds: 0 });
    return c;
});

const toRow = (d) => ({
    id: d.id, user: d.user, delta: d.delta, kind: d.kind, ...(d.ref ? { ref: d.ref } : {}), at: d.at.getTime(), tx: d.tx ?? null,
    ...(d.mint ? { mint: d.mint } : {}),
    // An earning with the Pro bonus (services/points/pro.js): its factor, so the
    // daily caps can count the base and the wallet can say it.
    ...(d.proBonus ? { proBonus: d.proBonus } : {}),
});

const toDoc = (r) => ({ ...r, at: new Date(r.at), expiresAt: new Date(r.at + LEDGER_TTL_MS) });

const mongoLedger = {
    async insert(rows) {
        const c = await collection();
        if (!c) return fallback.insert(rows);
        if (rows.length === 0) return;
        await c.insertMany(rows.map(toDoc), { ordered: false });
    },
    async insertNew(rows) {
        const c = await collection();
        if (!c) return fallback.insertNew(rows);
        if (rows.length === 0) return [];
        try {
            await c.insertMany(rows.map(toDoc), { ordered: false });
            return rows.map((r) => r.id);
        } catch (err) {
            const errors = [].concat(err.writeErrors || []);
            if (!errors.length || errors.some((e) => (e.code ?? (e.err && e.err.code)) !== 11000)) throw err;
            const failed = new Set(errors.map((e) => e.index ?? (e.err && e.err.index)));
            return rows.filter((_, i) => !failed.has(i)).map((r) => r.id);
        }
    },
    async existing(ids) {
        const c = await collection();
        if (!c) return fallback.existing(ids);
        if (ids.length === 0) return new Set();
        const docs = await c.find({ id: { $in: ids } }, { projection: { _id: 0, id: 1 } }).toArray();
        return new Set(docs.map((d) => d.id));
    },
    async remove(ids) {
        const c = await collection();
        if (!c) return fallback.remove(ids);
        if (ids.length) await c.deleteMany({ id: { $in: ids } });
    },
    async unlogged(limit) {
        const c = await collection();
        if (!c) return fallback.unlogged(limit);
        const docs = await c.find({ tx: null }, { projection: { _id: 0 } }).sort({ at: 1 }).limit(limit).toArray();
        return docs.map(toRow);
    },
    async markLogged(ids, tx) {
        const c = await collection();
        if (!c) return fallback.markLogged(ids, tx);
        await c.updateMany({ id: { $in: ids } }, { $set: { tx } });
    },
    async history(user, limit, before) {
        const c = await collection();
        if (!c) return fallback.history(user, limit, before);
        const filter = before === undefined ? { user } : { user, at: { $lt: new Date(before) } };
        const docs = await c.find(filter, { projection: { _id: 0 } }).sort({ at: -1 }).limit(limit).toArray();
        return docs.map(toRow);
    },
    async unminted(limit) {
        const c = await collection();
        if (!c) return fallback.unminted(limit);
        // `mint: null` also matches rows without the field.
        const docs = await c.find({ mint: null, delta: { $gt: 0 } }, { projection: { _id: 0 } }).sort({ at: 1 }).limit(limit).toArray();
        return docs.map(toRow);
    },
    async setMint(ids, mint, onlyFrom) {
        const c = await collection();
        if (!c) return fallback.setMint(ids, mint, onlyFrom);
        if (ids.length === 0) return;
        await c.updateMany({ id: { $in: ids }, ...(onlyFrom !== undefined ? { mint: onlyFrom } : {}) }, { $set: { mint } });
    },
    async unmintedTotal(user) {
        const c = await collection();
        if (!c) return fallback.unmintedTotal(user);
        const [r] = await c.aggregate([
            { $match: { user, mint: null, delta: { $gt: 0 } } },
            { $group: { _id: null, n: { $sum: '$delta' } } },
        ]).toArray();
        return r?.n ?? 0;
    },
    async earliest(user, kind) {
        const c = await collection();
        if (!c) return fallback.earliest(user, kind);
        const [d] = await c.find({ user, kind }, { projection: { at: 1 } }).sort({ at: 1 }).limit(1).toArray();
        return d ? d.at.getTime() : null;
    },
    async earned(user, since, limit) {
        const c = await collection();
        if (!c) return fallback.earned(user, since, limit);
        // { user, at } index; sorted first so $first is the newest row's ref.
        const docs = await c.aggregate([
            { $match: { user, at: { $gte: new Date(since) }, delta: { $gt: 0 }, kind: { $ne: 'expire' } } },
            { $sort: { at: -1 } },
            {
                $group: {
                    _id: {
                        day: { $dateToString: { format: '%Y-%m-%d', date: '$at', timezone: 'UTC' } },
                        kind: '$kind',
                        row: { $cond: [{ $eq: ['$kind', 'transfer'] }, '$id', null] },
                    },
                    points: { $sum: '$delta' }, count: { $sum: 1 }, at: { $max: '$at' }, ref: { $first: '$ref' },
                },
            },
            { $sort: { at: -1 } },
            { $limit: limit },
        ]).toArray();
        return docs.map((d) => ({
            day: d._id.day, kind: d._id.kind, points: d.points, count: d.count, at: d.at.getTime(),
            ...(d.ref ? { ref: d.ref } : {}), ...(d._id.row ? { id: d._id.row } : {}),
        }));
    },
};

const fallback = memoryLedgerStore();
let ledger = mongoLedger;

function setLedgerStore(next) { ledger = next || mongoLedger; }
function ledgerStore() { return ledger; }

// ── chain writer ──────────────────────────────────────────────────────────

/** Broadcasts one payload under custom_json `id`, resolving the transaction id. */
let writer = null;
function setPointsLogWriter(next) { writer = next || null; }

/** Where the 3SP token is: `off` (not configured), `waiting` (configured, the
 *  airdrop not done yet) or `live`. Set by token.js. */
let stageOf = async () => 'off';
function setPointsLogStage(next) { stageOf = next; }

/** The custom_json id a row is logged under, or null to hold it for now. */
function logIdFor(row, stage) {
    // Covered by the airdrop, or no token at all: the old log.
    if (row.mint === 'pre' || stage === 'off') return POINTS_LOG_ID;
    return stage === 'live' ? POINTS_TOKEN_LOG_ID : null;
}

/**
 * Put the rows not on the chain yet there, a few payloads at a time (a long
 * backlog drains over the next batches). No writer configured: they wait.
 */
async function logPendingToChain(maxPayloads = 20) {
    if (!writer) return 0;
    // Unsure where the token is: hold the rows, never guess a log.
    const stage = await stageOf().catch(() => 'waiting');
    const rows = await ledger.unlogged(maxPayloads * 60);
    const byLog = new Map();
    for (const r of rows) {
        const id = logIdFor(r, stage);
        if (id) byLog.set(id, [...(byLog.get(id) ?? []), r]);
    }
    let sent = 0;
    for (const [id, list] of byLog) {
        for (const { json, ids } of encodePointsLog(list)) {
            if (sent >= maxPayloads) return sent;
            let tx;
            try { tx = await writer(json, id); } catch { return sent; } // retried with the next batch
            await ledger.markLogged(ids, tx);
            sent += 1;
        }
    }
    return sent;
}

module.exports = {
    ...log,
    LEDGER_TTL_MS, newRow, memoryLedgerStore, setLedgerStore, ledgerStore,
    setPointsLogWriter, setPointsLogStage, logIdFor, logPendingToChain,
};
