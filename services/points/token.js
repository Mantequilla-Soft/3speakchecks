/**
 * 3Speak Points as the 3SP token on Magi (3SP-INTEGRATION guide), ported from
 * the hangouts server (lib/pointsToken.ts).
 *
 *   earning   unchanged: counted in Mongo first (points.js), then minted in
 *             batches by the minter (@threespeak-pro, posting key). A batch id
 *             is deterministic and accepted once on chain, so a retry never
 *             mints twice. An account from before 2026-11-30 gets its welcome
 *             grant (`g`, the POINTS_START it started with) in its first batch
 *             unless the airdrop gave it one; a newer account starts at 0 and
 *             has no grant (points.js accountStarts).
 *   spending  burn first, then grant: a points boost, a prediction stake, a
 *             shop order... is the USER burning their own points (`burn` as
 *             hive:<user>), signed by @threespeak under the user's posting
 *             authority (POINTS_SPEND_SIGNER_POSTING_KEY), or by the user's own
 *             wallet when that authority is missing (a 428 with the op). The
 *             thing bought happens only once Magi confirms the burn.
 *   Mongo     still holds the balance the wallet shows: what is on chain plus
 *             earnings not minted yet. No expiry while the token is on.
 *
 * Off (Mongo only) until POINTS_TOKEN_CONTRACT is set AND the one-time airdrop
 * (scripts/points-airdrop.js) has put the existing balances on chain: before
 * that a spend would find nothing to burn.
 *
 * Collections: points-token (state: airdrop, grant-requests, live-polls),
 * points-mint (the mint batches), points-spends (every spend).
 */
const crypto = require('crypto');
const { env, envInt } = require('./config');
const { hiveClient } = require('./hive');
const { MISSING_AUTHORITY_RE, contractCallOp, hiveAddress, magi, tokenContract } = require('./magi');
const { lazyCollections, ensureIndex, isDuplicate } = require('./db');
const { accountStarts, applyPointsNow, pointsStore, setPointsExpiryOff } = require('./points');
const { KIND_CODE, ledgerStore, newRow, setPointsLogStage } = require('./ledger');
const { registerPointsTimer } = require('./timers');
const { recordSupport } = require('./support');

/** Room under Hive's 8,192-byte custom_json limit for the envelope. */
const MINT_PAYLOAD_MAX_BYTES = 7000;
/** The contract's own row limit. */
const MINT_ROWS_MAX = 500;
const BURN_RC_LIMIT = 2000;
/** A sent batch with no answer from Magi after this is broadcast again (same id). */
const MINT_RESEND_MS = 10 * 60 * 1000;
/** How long a spend is followed before it is given up as unknown. */
const SPEND_GIVE_UP_MS = 60 * 60 * 1000;
/** How long a request waits for its burn before answering "pending". */
const SPEND_WAIT_MS = Math.max(0, Number(process.env.POINTS_SPEND_WAIT_MS ?? 30_000) || 0);
const SPEND_POLL_MS = 1500;
/** A fast spend (opts.fast) with a burn the wallet signed: how long to look for
 *  it on Hive before falling back to waiting for Magi. */
const FAST_HIVE_WAIT_MS = Math.max(0, Number(process.env.POINTS_FAST_HIVE_WAIT_MS ?? 10_000) || 0);
const FAST_HIVE_POLL_MS = 1000;
/** A server-signed spend is reserved before its broadcast; a reservation this
 *  old without a broadcast never went out (it stops counting, the follower fails it). */
const RESERVE_MAX_MS = 2 * 60 * 1000;
/** The running predictions hangouts reports (POST /points/internal/polls-live):
 *  a report older than this says nothing, and then only stakes older than
 *  ORPHAN_STAKE_MAX_AGE_MS count as orphaned. */
const LIVE_POLLS_FRESH_MS = 10 * 60 * 1000;
const ORPHAN_STAKE_MAX_AGE_MS = 4 * 60 * 60 * 1000;
/** A live spend (hangouts plays the room effect, then POST /points/internal/complete)
 *  confirmed this long ago and never completed is refunded: hangouts lost it. */
const LIVE_COMPLETE_MS = 10 * 60 * 1000;

// Once a day by default (RC is paid per batch and per row); a spend that needs
// unminted points asks for a mint right away (requestMint).
const mintIntervalMin = () => envInt('POINTS_MINT_INTERVAL_MIN', 1440, 1);

/*
 * A mint batch: { id, rows: [[`hive:<user>`, amount (string), kind code]], ledgerIds, total,
 *   status: 'new'|'sent'|'ok'|'failed', tx?, sentAt?, tries, error?, createdAt, users: [names] }
 * (`users` is new in the checker, for the GDPR export.)
 *
 * A spend: { id, user, amount, purpose, tx (unique: one burn pays for one thing;
 *   `reserve:<id>` until the server broadcast it),
 *   signedBy: 'server'|'user', status: 'reserved'|'sent'|'ok'|'failed'|'refunded'|'unknown'|'reversed', error?,
 *   result? (what the completer returned), settled? (stakes: paid out or refunded),
 *   createdAt, doneAt?, offchain? (true: a Mongo spend while the token is off, tx `mongo:<id>`),
 *   live? (true: hangouts plays the room effect and completes it, POST /points/internal/complete),
 *   clientId? (hangouts' own id for the spend: a repeat returns the same spend), channel? (supporters),
 *   completedAt?,
 *   fast? + chain? (a fast spend, opts.fast: granted as soon as its burn was sent;
 *   chain 'sent' until Magi confirms it ('ok'), or 'failed' and the spend 'reversed':
 *   the points came back and what it bought was taken back where that can be done),
 *   chainError?, chainDoneAt? }
 * purpose: { type: 'boost', room, message, displayName?, recipient, minUsd }
 *        | { type: 'stake', room, poll, option }
 *        | { type: 'promote', room: 'promote:<author>/<permlink>', author, permlink, days }
 *        | { type: 'transfer', room: the sender's ledger ref, to }
 *        | { type: 'shop', room, item, order }
 *        | any other { type, room, ... } a caller registers a completer for.
 */

// ── stores ────────────────────────────────────────────────────────────────

function memoryTokenStore() {
    const batches = new Map();
    const spends = new Map();
    const grants = new Set();
    const mints = new Set();
    let live = null;
    const s = {
        batches, spends, airdrop: false,
        async airdropDone() { return s.airdrop; },
        async markAirdropDone() { s.airdrop = true; },
        async openBatch() { return [...batches.values()].find((b) => b.status === 'new' || b.status === 'sent') ?? null; },
        async saveBatch(b) { batches.set(b.id, { ...b, rows: b.rows.map((r) => [...r]) }); },
        async lastBatchAt() { return [...batches.values()].reduce((m, b) => Math.max(m, Number(b.createdAt) || 0), 0) || null; },
        async grantRequests() { return [...grants]; },
        async requestGrant(user) { grants.add(user); },
        async clearGrantRequests(users) { for (const u of users) grants.delete(u); },
        async mintRequests() { return [...mints]; },
        async requestMint(user) { mints.add(user); },
        async clearMintRequests(users) { for (const u of users) mints.delete(u); },
        async insertSpend(d) {
            if ([...spends.values()].some((x) => x.tx === d.tx || (d.clientId && x.clientId === d.clientId))) return false;
            spends.set(d.id, { ...d });
            return true;
        },
        async updateSpend(id, from, patch) {
            const cur = spends.get(id);
            if (!cur || !from.includes(cur.status)) return null;
            const next = { ...cur, ...patch };
            spends.set(id, next);
            return { ...next };
        },
        async getSpend(id) { const d = spends.get(id); return d ? { ...d } : null; },
        async spendByClientId(clientId) {
            const d = [...spends.values()].find((x) => x.clientId === clientId);
            return d ? { ...d } : null;
        },
        async unfinishedLive(before, limit) {
            return [...spends.values()].filter((d) => d.live && d.status === 'ok' && d.result === undefined && !d.settled && (d.doneAt ?? 0) < before)
                .slice(0, limit).map((d) => ({ ...d }));
        },
        async pendingSpends(limit) { return [...spends.values()].filter((d) => d.status === 'sent').slice(0, limit).map((d) => ({ ...d })); },
        async updateChain(id, from, patch) {
            const cur = spends.get(id);
            if (!cur || cur.chain !== from) return null;
            const next = { ...cur, ...patch };
            spends.set(id, next);
            return { ...next };
        },
        async unconfirmedTotal(user, upTo, now = Date.now()) {
            return [...spends.values()]
                .filter((d) => d.user === user && (d.status === 'sent' || d.chain === 'sent' || (d.status === 'reserved' && d.createdAt > now - RESERVE_MAX_MS)))
                .filter((d) => !upTo || d.createdAt < upTo.createdAt || (d.createdAt === upTo.createdAt && d.id <= upTo.id))
                .reduce((n, d) => n + d.amount, 0);
        },
        async unconfirmedFast(limit) { return [...spends.values()].filter((d) => d.chain === 'sent').slice(0, limit).map((d) => ({ ...d })); },
        async expireReserved(before) {
            let n = 0;
            for (const d of spends.values()) {
                if (d.status === 'reserved' && d.createdAt < before) { Object.assign(d, { status: 'failed', error: 'not sent', doneAt: Date.now() }); n += 1; }
            }
            return n;
        },
        async unsettledStakes(limit) {
            return [...spends.values()].filter((d) => d.purpose.type === 'stake' && d.status === 'ok' && !d.settled).slice(0, limit).map((d) => ({ ...d }));
        },
        async settleStakes(pollId) {
            const out = [];
            for (const d of spends.values()) {
                if (d.purpose.type === 'stake' && d.purpose.poll === pollId && d.status === 'ok' && !d.settled && !(d.live && d.result === undefined)) {
                    d.settled = true;
                    out.push({ ...d });
                }
            }
            return out;
        },
        async settleSpend(id, { uncompleted = false } = {}) {
            const d = spends.get(id);
            if (!d || d.settled || (uncompleted && d.completedAt !== undefined)) return false;
            d.settled = true;
            return true;
        },
        async completeSpend(id, patch) {
            const d = spends.get(id);
            if (!d || d.status !== 'ok' || d.settled || d.result !== undefined) return null;
            Object.assign(d, patch);
            return { ...d };
        },
        async setLivePolls(polls, at) { live = { polls: [...polls], at }; },
        async livePolls() { return live ? { polls: [...live.polls], at: live.at } : null; },
    };
    return s;
}

const collections = lazyCollections(async (db) => {
    const state = db.collection('points-token');
    const batches = db.collection('points-mint');
    const spends = db.collection('points-spends');
    await ensureIndex(batches, { id: 1 }, { unique: true });
    await ensureIndex(batches, { status: 1, createdAt: 1 });
    await ensureIndex(batches, { users: 1 }, { sparse: true });
    await ensureIndex(spends, { id: 1 }, { unique: true });
    await ensureIndex(spends, { tx: 1 }, { unique: true });
    await ensureIndex(spends, { status: 1, createdAt: 1 });
    await ensureIndex(spends, { 'purpose.poll': 1 }, { sparse: true });
    await ensureIndex(spends, { user: 1, createdAt: -1 });
    await ensureIndex(spends, { clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });
    await ensureIndex(spends, { live: 1, status: 1, doneAt: 1 }, { partialFilterExpression: { live: true } });
    await ensureIndex(spends, { chain: 1, createdAt: 1 }, { partialFilterExpression: { chain: 'sent' } });
    return { state, batches, spends };
});

const noId = { projection: { _id: 0 } };

const mongoTokenStore = {
    async airdropDone() {
        const c = await collections();
        if (!c) return fallback.airdropDone();
        return !!(await c.state.findOne({ _id: 'airdrop' }))?.done;
    },
    async markAirdropDone(info) {
        const c = await collections();
        if (!c) return fallback.markAirdropDone(info);
        await c.state.updateOne({ _id: 'airdrop' }, { $set: { done: true, at: new Date(), info } }, { upsert: true });
    },
    async openBatch() {
        const c = await collections();
        if (!c) return fallback.openBatch();
        return c.batches.findOne({ status: { $in: ['new', 'sent'] } }, { ...noId, sort: { createdAt: 1 } });
    },
    async saveBatch(b) {
        const c = await collections();
        if (!c) return fallback.saveBatch(b);
        await c.batches.replaceOne({ id: b.id }, b, { upsert: true });
    },
    /** When the newest batch was built (ms), or null. */
    async lastBatchAt() {
        const c = await collections();
        if (!c) return fallback.lastBatchAt();
        const b = await c.batches.findOne({}, { projection: { _id: 0, createdAt: 1 }, sort: { createdAt: -1 } });
        return Number(b?.createdAt) || null;
    },
    async grantRequests() {
        const c = await collections();
        if (!c) return fallback.grantRequests();
        return (await c.state.findOne({ _id: 'grant-requests' }))?.users ?? [];
    },
    async requestGrant(user) {
        const c = await collections();
        if (!c) return fallback.requestGrant(user);
        await c.state.updateOne({ _id: 'grant-requests' }, { $addToSet: { users: user } }, { upsert: true });
    },
    async clearGrantRequests(users) {
        const c = await collections();
        if (!c) return fallback.clearGrantRequests(users);
        if (users.length) await c.state.updateOne({ _id: 'grant-requests' }, { $pull: { users: { $in: users } } });
    },
    // Accounts that tried to spend points not minted yet: mint them now.
    async mintRequests() {
        const c = await collections();
        if (!c) return fallback.mintRequests();
        return (await c.state.findOne({ _id: 'mint-requests' }))?.users ?? [];
    },
    async requestMint(user) {
        const c = await collections();
        if (!c) return fallback.requestMint(user);
        await c.state.updateOne({ _id: 'mint-requests' }, { $addToSet: { users: user } }, { upsert: true });
    },
    async clearMintRequests(users) {
        const c = await collections();
        if (!c) return fallback.clearMintRequests(users);
        if (users.length) await c.state.updateOne({ _id: 'mint-requests' }, { $pull: { users: { $in: users } } });
    },
    async insertSpend(s) {
        const c = await collections();
        if (!c) return fallback.insertSpend(s);
        try { await c.spends.insertOne({ ...s }); return true; } catch (err) { if (isDuplicate(err)) return false; throw err; }
    },
    async updateSpend(id, from, patch) {
        const c = await collections();
        if (!c) return fallback.updateSpend(id, from, patch);
        return c.spends.findOneAndUpdate({ id, status: { $in: from } }, { $set: patch }, { ...noId, returnDocument: 'after' });
    },
    async getSpend(id) {
        const c = await collections();
        if (!c) return fallback.getSpend(id);
        return c.spends.findOne({ id }, noId);
    },
    async spendByClientId(clientId) {
        const c = await collections();
        if (!c) return fallback.spendByClientId(clientId);
        return c.spends.findOne({ clientId }, noId);
    },
    async unfinishedLive(before, limit) {
        const c = await collections();
        if (!c) return fallback.unfinishedLive(before, limit);
        return c.spends.find({ live: true, status: 'ok', result: { $exists: false }, settled: { $ne: true }, doneAt: { $lt: before } }, noId)
            .sort({ doneAt: 1 }).limit(limit).toArray();
    },
    async pendingSpends(limit) {
        const c = await collections();
        if (!c) return fallback.pendingSpends(limit);
        return c.spends.find({ status: 'sent' }, noId).sort({ createdAt: 1 }).limit(limit).toArray();
    },
    /** Move a fast spend's chain side on, from `from` only: null when another caller did. */
    async updateChain(id, from, patch) {
        const c = await collections();
        if (!c) return fallback.updateChain(id, from, patch);
        return c.spends.findOneAndUpdate({ id, chain: from }, { $set: patch }, { ...noId, returnDocument: 'after' });
    },
    /** The points of `user` still on their way out on chain (reserved, sent, fast and
     *  unconfirmed); with `upTo` (a spend) only the ones before it and itself. */
    async unconfirmedTotal(user, upTo, now = Date.now()) {
        const c = await collections();
        if (!c) return fallback.unconfirmedTotal(user, upTo, now);
        const before = upTo ? [{ $or: [{ createdAt: { $lt: upTo.createdAt } }, { createdAt: upTo.createdAt, id: { $lte: upTo.id } }] }] : [];
        const [r] = await c.spends.aggregate([
            { $match: { user, $and: [{ $or: [{ status: 'sent' }, { chain: 'sent' }, { status: 'reserved', createdAt: { $gt: now - RESERVE_MAX_MS } }] }, ...before] } },
            { $group: { _id: null, n: { $sum: '$amount' } } },
        ]).toArray();
        return r ? r.n : 0;
    },
    async unconfirmedFast(limit) {
        const c = await collections();
        if (!c) return fallback.unconfirmedFast(limit);
        return c.spends.find({ chain: 'sent' }, noId).sort({ createdAt: 1 }).limit(limit).toArray();
    },
    async expireReserved(before) {
        const c = await collections();
        if (!c) return fallback.expireReserved(before);
        const r = await c.spends.updateMany({ status: 'reserved', createdAt: { $lt: before } }, { $set: { status: 'failed', error: 'not sent', doneAt: Date.now() } });
        return r.modifiedCount || 0;
    },
    async unsettledStakes(limit) {
        const c = await collections();
        if (!c) return fallback.unsettledStakes(limit);
        return c.spends.find({ 'purpose.type': 'stake', status: 'ok', settled: { $ne: true } }, noId).sort({ createdAt: 1 }).limit(limit).toArray();
    },
    async settleStakes(pollId) {
        const c = await collections();
        if (!c) return fallback.settleStakes(pollId);
        const out = [];
        // One by one, so a stake is settled by exactly one caller.
        // A live stake counts once hangouts took it into the prediction (completed).
        const counted = { $or: [{ live: { $ne: true } }, { result: { $exists: true } }] };
        for (const d of await c.spends.find({ 'purpose.poll': pollId, status: 'ok', settled: { $ne: true }, ...counted }, noId).toArray()) {
            const won = await c.spends.findOneAndUpdate({ id: d.id, settled: { $ne: true } }, { $set: { settled: true } }, noId);
            if (won) out.push(won);
        }
        return out;
    },
    async settleSpend(id, { uncompleted = false } = {}) {
        const c = await collections();
        if (!c) return fallback.settleSpend(id, { uncompleted });
        const q = { id, settled: { $ne: true }, ...(uncompleted ? { completedAt: { $exists: false } } : {}) };
        return !!(await c.spends.findOneAndUpdate(q, { $set: { settled: true } }, noId));
    },
    async completeSpend(id, patch) {
        const c = await collections();
        if (!c) return fallback.completeSpend(id, patch);
        return c.spends.findOneAndUpdate(
            { id, status: 'ok', settled: { $ne: true }, result: { $exists: false } },
            { $set: patch }, { ...noId, returnDocument: 'after' },
        );
    },
    async setLivePolls(polls, at) {
        const c = await collections();
        if (!c) return fallback.setLivePolls(polls, at);
        await c.state.updateOne({ _id: 'live-polls' }, { $set: { polls: [...polls], at: new Date(at) } }, { upsert: true });
    },
    async livePolls() {
        const c = await collections();
        if (!c) return fallback.livePolls();
        const d = await c.state.findOne({ _id: 'live-polls' });
        return d ? { polls: d.polls ?? [], at: d.at instanceof Date ? d.at.getTime() : Number(d.at) } : null;
    },
};

const fallback = memoryTokenStore();
let store = mongoTokenStore;
function setTokenStore(next) { store = next || mongoTokenStore; }
function tokenStore() { return store; }

// ── on or off ─────────────────────────────────────────────────────────────

let enabledOverride = null;
let liveCache = null;
/** Tests: force the token on or off (null: from POINTS_TOKEN_CONTRACT). */
function setTokenEnabled(v) { enabledOverride = v; liveCache = null; }

function tokenConfigured() {
    return enabledOverride ?? !!tokenContract();
}

/** For clients: which contract and network the points live on. */
function tokenInfo() {
    return { contract: tokenContract(), netId: env('POINTS_TOKEN_NET_ID', 'vsc-mainnet') || 'vsc-mainnet', symbol: '3SP' };
}

/** Configured and the airdrop is done: spends burn on chain, earnings mint. */
async function tokenLive(now = Date.now()) {
    if (!tokenConfigured()) return false;
    if (liveCache?.live || (liveCache && now - liveCache.at < 30_000)) return liveCache.live;
    let live = false;
    try { live = await store.airdropDone(); } catch { live = false; }
    liveCache = { at: now, live };
    return live;
}

// The token keeps no expiry (owner decision 2026-11-22): a reset would be a
// burn nobody asked for. Off as soon as the token is configured, so the
// airdrop snapshot is not reset under it either.
setPointsExpiryOff(() => tokenConfigured());

// The points log changes id at the airdrop and holds new rows until then
// (ledger.js logIdFor).
setPointsLogStage(async () => (!tokenConfigured() ? 'off' : (await tokenLive()) ? 'live' : 'waiting'));

// ── reads ─────────────────────────────────────────────────────────────────

/** The account's 3SP on chain. */
async function chainBalance(user) {
    const [r] = await magi().read([{ action: 'balanceOf', payload: { account: hiveAddress(user) } }]);
    const bal = Number(r?.ret?.balance);
    if (!r?.ok || !Number.isFinite(bal)) throw new Error(r?.err || 'balanceOf failed');
    return bal;
}

const granted = new Set();
/** Which of these accounts already had their welcome grant (or airdrop). */
async function grantedOf(users) {
    const ask = users.filter((u) => !granted.has(u));
    if (ask.length) {
        const res = await magi().read(ask.map((u) => ({ action: 'hasGrant', payload: { account: hiveAddress(u) } })));
        ask.forEach((u, i) => {
            if (!res[i]?.ok) throw new Error(res[i]?.err || 'hasGrant failed');
            if (res[i].ret?.granted) granted.add(u);
        });
    }
    return new Set(users.filter((u) => granted.has(u)));
}

const knownAccounts = new Set();
/** The accounts that exist on Hive: a well-formed name nobody registered
 *  passes the contract's address check and would get the points. */
async function existingAccounts(users) {
    const ask = users.filter((u) => !knownAccounts.has(u));
    for (let i = 0; i < ask.length; i += 100) {
        const found = await hiveClient().database.getAccounts(ask.slice(i, i + 100));
        for (const a of found) knownAccounts.add(a.name);
    }
    return new Set(users.filter((u) => knownAccounts.has(u)));
}

// ── minting ───────────────────────────────────────────────────────────────

function minterKey() {
    const own = env('POINTS_MINTER_POSTING_KEY');
    if (own) return own;
    const sameAccount = minter() === env('POINTS_LOG_ACCOUNT', 'threespeak-pro').toLowerCase();
    return sameAccount ? env('POINTS_LOG_POSTING_KEY') : '';
}

function minter() {
    return env('POINTS_MINTER_ACCOUNT', 'threespeak-pro').toLowerCase();
}

/** A batch's id from its content: rebuilding the same rows gives the same id. */
function mintBatchId(rows, ledgerIds) {
    const h = crypto.createHash('sha256').update(JSON.stringify(rows)).update('|').update([...ledgerIds].sort().join(',')).digest('hex');
    return `m-${h.slice(0, 24)}`;
}

function mintPayload(id, rows) {
    return { id, to: rows };
}

function payloadBytes(id, rows) {
    // The payload travels as a JSON string inside the call's JSON.
    return Buffer.byteLength(JSON.stringify(contractCallOp(minter(), 'mintBatch', mintPayload(id, rows), 50_000).json));
}

const mintRcLimit = (rows) => Math.min(100_000, 1000 + 200 * rows);

/**
 * The next batch from the ledger: one row per account (its earnings since the
 * last batch, summed: RC is paid per row), its welcome grant first when it
 * has none, under the per-batch cap, what is left of today's cap and the
 * custom_json size. Accounts that do not exist on Hive are skipped for good.
 */
async function buildMintBatch(caps, now = Date.now()) {
    const ledger = ledgerStore();
    const pending = await ledger.unminted(5000);
    const requested = await store.grantRequests();
    const byUser = new Map();
    for (const r of pending) {
        const e = byUser.get(r.user) ?? { amount: 0, kinds: new Set(), ids: [] };
        e.amount += r.delta;
        e.kinds.add(KIND_CODE[r.kind] ?? 'e');
        e.ids.push(r.id);
        byUser.set(r.user, e);
    }
    for (const u of requested) if (!byUser.has(u)) byUser.set(u, { amount: 0, kinds: new Set(), ids: [] });
    if (byUser.size === 0) return null;

    const users = [...byUser.keys()];
    const exists = await existingAccounts(users);
    const missing = users.filter((u) => !exists.has(u));
    for (const u of missing) {
        await ledger.setMint(byUser.get(u).ids, 'skip:account', null);
        byUser.delete(u);
    }
    if (missing.length) await store.clearGrantRequests(missing);
    const hasGrant = await grantedOf([...byUser.keys()]);
    // Only an account that started with points has a welcome grant to mint.
    const starts = await accountStarts([...byUser.keys()]);
    // Grant requests already granted (by the airdrop or a batch), or from an
    // account with no grant to give, are done.
    const doneRequests = requested.filter((u) => hasGrant.has(u) || !((starts.get(u) ?? 0) > 0));
    if (doneRequests.length) await store.clearGrantRequests(doneRequests);

    const rows = [];
    const ledgerIds = [];
    const batchUsers = [];
    let total = 0;
    // Oldest earnings first (the ledger order), grant requests after them.
    for (const [user, e] of byUser) {
        const add = [];
        const start = starts.get(user) ?? 0;
        if (!hasGrant.has(user) && start > 0) add.push([hiveAddress(user), String(start), 'g']);
        if (e.amount > 0) add.push([hiveAddress(user), String(e.amount), e.kinds.size === 1 ? [...e.kinds][0] : 'e']);
        if (add.length === 0) continue;
        const addTotal = add.reduce((n, r) => n + Number(r[1]), 0);
        if (total + addTotal > caps.room) {
            if (rows.length === 0) console.warn(`[Points] ${user} needs ${addTotal} in one batch, more than the ${caps.room} the caps allow now`);
            continue;
        }
        if (rows.length + add.length > MINT_ROWS_MAX) break;
        if (payloadBytes('m-000000000000000000000000', [...rows, ...add]) > MINT_PAYLOAD_MAX_BYTES) break;
        rows.push(...add);
        ledgerIds.push(...e.ids);
        batchUsers.push(user);
        total += addTotal;
    }
    if (rows.length === 0) return null;
    return { id: mintBatchId(rows, ledgerIds), rows, ledgerIds, total, status: 'new', tries: 0, createdAt: now, users: batchUsers };
}

async function sendBatch(b, now) {
    const key = minterKey();
    if (!key) return; // waits until a key is set
    try {
        const tx = await magi().call(minter(), key, 'mintBatch', mintPayload(b.id, b.rows), mintRcLimit(b.rows.length));
        await store.saveBatch({ ...b, status: 'sent', tx, sentAt: now, tries: b.tries + 1 });
    } catch (err) {
        // Not broadcast: tried again on the next tick, same id.
        console.warn(`[Points] mint batch ${b.id} broadcast failed:`, err instanceof Error ? err.message : err);
        await store.saveBatch({ ...b, tries: b.tries + 1, error: err instanceof Error ? err.message : String(err) });
    }
}

/** Follow the open batch: done, failed (its rows go back to the queue), or
 *  broadcast again under the same id. True when it is finished. */
async function advanceBatch(b, now) {
    if (b.status === 'new' || !b.tx) {
        // Claim (again) before sending: a crash between saving the batch and
        // claiming its rows must not leave them free for another batch.
        await ledgerStore().setMint(b.ledgerIds, b.id, null);
        await sendBatch(b, now);
        return false;
    }
    const t = await magi().tx(b.tx);
    if (t?.status === 'ok' || (t?.status === 'failed' && /batch id already used/i.test(t.error ?? ''))) {
        // Applied (now, or by an earlier broadcast of the same id).
        for (const [acct, , kind] of b.rows) if (kind === 'g') granted.add(acct.replace(/^hive:/, ''));
        await store.clearGrantRequests(b.rows.filter((r) => r[2] === 'g').map((r) => r[0].replace(/^hive:/, '')));
        await store.saveBatch({ ...b, status: 'ok' });
        return true;
    }
    if (t?.status === 'failed') {
        // Nothing changed on chain and the id stays free. Release the rows; the
        // next batch is built from what the chain says now.
        const already = /welcome grant already given to hive:([a-z0-9.-]+)/i.exec(t.error ?? '');
        if (already) granted.add(already[1]);
        console.warn(`[Points] mint batch ${b.id} aborted: ${t.error}`);
        await ledgerStore().setMint(b.ledgerIds, null, b.id);
        await store.saveBatch({ ...b, status: 'failed', error: t.error });
        return true;
    }
    if (now - (b.sentAt ?? 0) > MINT_RESEND_MS) {
        // No answer: send the same id again. Either the first one applied and
        // this one aborts, or it never landed and this one mints. Never both.
        await sendBatch(b, now);
    }
    return false;
}

let lastBuild = 0;
// lastBuild starts from the newest batch in the store, so a restart (every
// deploy) does not mint at once: a mint costs the minter's RC.
let lastBuildLoaded = false;
/**
 * One step of the mint queue (every minute): follow the open batch, and when
 * none is open and POINTS_MINT_INTERVAL_MIN has passed (or someone waits for
 * a grant), build and send the next one.
 */
async function mintTick(now = Date.now()) {
    if (!(await tokenLive(now))) return;
    const open = await store.openBatch();
    if (open && !(await advanceBatch(open, now))) return;
    if (!lastBuildLoaded) {
        const at = await store.lastBatchAt().catch(() => null);
        if (at) lastBuild = Math.max(lastBuild, at);
        lastBuildLoaded = true;
    }
    const mintAsked = await store.mintRequests();
    const waiting = (await store.grantRequests()).length > 0 || mintAsked.length > 0;
    const due = now - lastBuild >= mintIntervalMin() * 60_000;
    if (!due && !(waiting && now - lastBuild >= 2 * 60_000)) return;
    if (!minterKey()) return;
    lastBuild = now;
    const [capsRead] = await magi().read([{ action: 'getMintCaps', payload: {} }]);
    const caps = capsRead?.ret;
    if (!capsRead?.ok || !caps) return;
    const room = Math.min(Number(caps.perBatch), Number(caps.perDay) - Number(caps.mintedToday));
    if (!Number.isFinite(room) || room <= 0) return; // today's cap is used up: next window
    const b = await buildMintBatch({ room }, now);
    // A mint request is done once its account is in a batch, or has nothing
    // left to mint (an account left out by the caps waits for the next one).
    if (mintAsked.length) {
        const pendingUsers = new Set((await ledgerStore().unminted(5000)).map((r) => r.user));
        const inBatch = new Set(b?.users ?? []);
        const done = mintAsked.filter((u) => inBatch.has(u) || !pendingUsers.has(u));
        if (done.length) await store.clearMintRequests(done);
    }
    if (!b) return;
    // Claim the rows first, then broadcast: after a crash the batch is resent
    // with the same id, never rebuilt from the same rows under another.
    await store.saveBatch(b);
    await ledgerStore().setMint(b.ledgerIds, b.id, null);
    await sendBatch(b, now);
}

// ── the minter's resource credits ────────────────────────────────────────
// Every mint batch spends the minter's Magi RC (up to mintRcLimit). A batch
// without enough is refused by Magi and its rows wait for the next one, so
// nothing is lost, but nothing is minted either: warn early.

const rcWarnAt = () => envInt('POINTS_RC_WARN', 10_000, 0);
// What a mint really costs per account in it (its earnings row, plus its
// welcome grant on the first one). Measured 2026-11-29: a 104-row batch for 61
// accounts used about 15,750 RC, although its rc_limit (21,800) was more than
// the 17,300 left, so the limit is not what has to be there.
const rcPerAccount = () => envInt('POINTS_RC_PER_ACCOUNT', 260, 1);
const RC_CHECK_MS = 10 * 60_000;
const RC_WARN_EVERY_MS = 60 * 60_000;
let rcState = { last: null, warnedAt: 0, low: false };

/** The last RC reading of the minter ({ amount, max, at }), or null. */
function minterRc() { return rcState.last ? { ...rcState.last } : null; }

/** Read the minter's RC and log when it runs low: at most once an hour while
 *  low, once more when it is back. Returns the reading, or null. */
async function rcTick(now = Date.now(), log = console.warn) {
    if (!(await tokenLive(now))) return null;
    const api = magi();
    if (typeof api.rc !== 'function') return null;
    let r;
    try {
        r = await api.rc(hiveAddress(minter()));
    } catch (err) {
        log(`[Points] could not read the minter's Magi RC: ${err instanceof Error ? err.message : err}`);
        return null;
    }
    if (!r) return null;
    rcState.last = { amount: r.amount, max: r.max, at: now };
    const warnAt = rcWarnAt();
    const users = new Set((await ledgerStore().unminted(5000).catch(() => [])).map((row) => row.user)).size;
    const nextNeeds = users * rcPerAccount();
    const low = r.amount < warnAt || (nextNeeds > 0 && r.amount < nextNeeds);
    if (low) {
        if (!rcState.low || now - rcState.warnedAt >= RC_WARN_EVERY_MS) {
            log(`[Points] low RC: @${minter()} has ${r.amount} of ${r.max} Magi RC left (warns below ${warnAt}); `
                + `the next mint (${users} account(s) waiting) needs about ${nextNeeds}. Top up HBD on its Magi account.`);
            rcState.warnedAt = now;
        }
        rcState.low = true;
    } else if (rcState.low) {
        log(`[Points] RC ok again: @${minter()} has ${r.amount} of ${r.max} Magi RC`);
        rcState.low = false;
        rcState.warnedAt = 0;
    }
    return { ...rcState.last, low, nextNeeds };
}

// ── spending ──────────────────────────────────────────────────────────────

class PointsSpendError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

const completers = new Map();
/** What a confirmed burn pays for. It throws when that cannot happen any
 *  more: the points are refunded. A type with no completer just completes
 *  (the live side's boosts and stakes: hangouts does the room part). */
function registerSpendCompleter(type, fn) {
    completers.set(type, fn);
}

const undoers = new Map();
/** How to take back what a fast spend gave when its burn fails on chain after
 *  all (best effort: a live effect that played stays played). */
function registerSpendUndo(type, fn) {
    undoers.set(type, fn);
}

/** The custom_json the user signs when the server may not sign for them. */
function burnOp(user, amount) {
    return contractCallOp(user, 'burn', { amount: String(amount) }, BURN_RC_LIMIT);
}

/** The contract call a spend is: a `burn`, or a `transfer` for points sent to someone. */
function spendCall(purpose, amount) {
    return purpose.type === 'transfer'
        ? { action: 'transfer', payload: { to: hiveAddress(purpose.to), amount: String(amount) } }
        : { action: 'burn', payload: { amount: String(amount) } };
}

function spendSignerKey() {
    return env('POINTS_SPEND_SIGNER_POSTING_KEY');
}

const signNeeded = (user, amount, purpose) => {
    const { action, payload } = spendCall(purpose, amount);
    return new PointsSpendError(
        428, 'sign', 'Confirm this spend in your wallet.', { op: ['custom_json', contractCallOp(user, action, payload, BURN_RC_LIMIT)] },
    );
};

async function insufficient(user, amount, onChain) {
    const unminted = await ledgerStore().unmintedTotal(user).catch(() => 0);
    let grantPending = 0;
    if (onChain < amount) {
        // The starting points of an account from before 2026-11-30 are not on
        // chain until its first batch: ask for that grant now. A newer account
        // started at 0 and has no grant to wait for.
        try {
            const start = (await accountStarts([user])).get(user) ?? 0;
            if (start > 0 && !(await grantedOf([user])).has(user)) { await store.requestGrant(user); grantPending = start; }
        } catch { /* unknown: say nothing about it */ }
    }
    // Points earned but not minted yet: ask for a mint now (within ~2 minutes).
    if (onChain < amount && unminted > 0) {
        try { await store.requestMint(user); } catch { /* the daily mint brings them */ }
    }
    const arriving = unminted + grantPending;
    return new PointsSpendError(400, 'insufficient', arriving > 0
        ? `You have ${onChain.toLocaleString('en-US')} points ready to spend. ${arriving.toLocaleString('en-US')} more are on the way and arrive in a minute or two.`
        : 'You do not have that many points.', { onChain, unminted: arriving });
}

/** Does this call on chain pay exactly for this spend (its burn, or its transfer)? */
function burnMatches(t, user, amount, purpose) {
    const want = spendCall(purpose, amount);
    if (t.caller !== hiveAddress(user) || t.contract !== tokenContract() || t.action !== want.action) return false;
    try {
        const got = JSON.parse(t.payload ?? '{}');
        return Object.entries(want.payload).every(([k, v]) => got[k] === v);
    } catch { return false; }
}

/** Run a confirmed spend's completer: 'ok' with its result saved, or refunded. */
async function complete(won) {
    const fn = completers.get(won.purpose.type);
    // A live spend: hangouts plays the room part, then
    // completes it (completeLiveSpend); until then GET /points/spends/:id says 'sent'.
    if (won.live) return 'ok';
    try {
        const result = fn ? await fn(won) : undefined;
        await store.updateSpend(won.id, ['ok'], { result: result ?? null });
        return 'ok';
    } catch (err) {
        // Paid but it cannot happen any more (the stream ended, the window
        // closed): the points come back, minted with the next batch.
        await refund(won, err instanceof Error ? err.message : String(err));
        return 'refunded';
    }
}

/**
 * Check one spend's burn and finish it: confirmed -> the Mongo balance and
 * ledger follow, then the completer runs (refund when it cannot); aborted ->
 * failed, nothing granted. 'pending' while Magi has no answer.
 */
async function checkSpend(spend, now = Date.now()) {
    let t;
    try { t = await magi().tx(spend.tx); } catch { t = undefined; }
    if (!t || t.status === 'pending') {
        if (now - spend.createdAt > SPEND_GIVE_UP_MS) {
            await store.updateSpend(spend.id, ['sent'], { status: 'unknown', doneAt: now });
            console.warn(`[Points] spend ${spend.id} (${spend.tx}) unconfirmed after an hour: nothing granted`);
            return 'unknown';
        }
        return 'pending';
    }
    if (t.status === 'failed' || !burnMatches(t, spend.user, spend.amount, spend.purpose)) {
        const error = t.status === 'failed' ? (t.error ?? 'failed') : 'That transaction is not this spend.';
        const done = await store.updateSpend(spend.id, ['sent'], { status: 'failed', error, doneAt: now });
        return done ? 'failed' : ((await store.getSpend(spend.id))?.status ?? 'failed');
    }
    // Confirmed: exactly one caller gets past this.
    const won = await store.updateSpend(spend.id, ['sent'], { status: 'ok', doneAt: now });
    if (!won) return (await store.getSpend(spend.id))?.status ?? 'ok';
    await applySpend(spend, now);
    return complete(won);
}

/** A spend's move on chain, now in Mongo too (confirmed, or fast). */
async function applySpend(spend, now) {
    if (spend.purpose.type === 'transfer') {
        // Moved on Magi already: both sides follow in Mongo, and neither row is
        // minted or burned again (`chain`).
        const to = spend.purpose.to;
        await pointsStore().apply(new Map([[spend.user, -spend.amount], [to, spend.amount]]));
        await ledgerStore().insert([
            newRow(spend.user, -spend.amount, 'transfer', now, spend.purpose.room, 'chain'),
            newRow(to, spend.amount, 'transfer', now, spend.user, 'chain'),
        ]).catch(() => undefined);
    } else {
        await pointsStore().apply(new Map([[spend.user, -spend.amount]]));
        await ledgerStore().insert([newRow(spend.user, -spend.amount, 'spend', now, spend.purpose.room, 'burn')]).catch(() => undefined);
    }
}

// ── fast spends ───────────────────────────────────────────────────────────
//
// A shop order, a promotion or points sent (opts.fast) does not wait the
// 30-60 s Magi takes: once the burn (or transfer) is out on Hive and the chain
// balance covers it next to every other spend still on its way, the spend is
// granted at once (Mongo, ledger, completer) and the follower (spendTick) only
// checks Magi agrees. If it does not (failed, not this spend, or no answer
// within the hour) the spend is REVERSED: the points come back without a mint
// (`void:<id>` rows) and the type's undo takes back what can be taken back.
// A completer that throws at once refunds with a held row (`hold:<id>`): minted
// once the burn is confirmed, voided when it fails, so Mongo always ends at
// what is on chain plus the earnings not minted yet.

const heldRefundRowId = (spendId) => `rf-${spendId}`;

/** The held refund of a fast spend follows its chain side: minted once
 *  confirmed, never when the burn failed. Idempotent, safe in any order. */
async function settleHeldRefund(spend) {
    if (!spend || spend.status !== 'refunded') return;
    const id = heldRefundRowId(spend.id);
    if (spend.chain === 'ok') await ledgerStore().setMint([id], null, `hold:${spend.id}`);
    else if (spend.chain === 'failed') await ledgerStore().setMint([id], `void:${spend.id}`, `hold:${spend.id}`);
}

/** Granted at once: null when the follower settled it first (then wait as usual). */
async function fastAccept(spend) {
    const now = Date.now();
    const won = await store.updateSpend(spend.id, ['sent'], { status: 'ok', doneAt: now, fast: true, chain: 'sent' });
    if (!won) return null;
    await applySpend(won, now);
    const state = await complete(won);
    const cur = (await store.getSpend(spend.id)) ?? won;
    if (state === 'refunded') throw new PointsSpendError(409, 'failed', `${cur.error ?? 'It could not happen any more.'} Your points are back.`);
    return { state: 'done', spend: cur, result: cur.result, balance: await pointsStore().get(spend.user) };
}

/** A fast spend whose chain side failed: the points come back, what it bought goes. Once. */
async function reverseFast(spend, why, now = Date.now()) {
    const flipped = await store.updateChain(spend.id, 'sent', { chain: 'failed', chainError: why, chainDoneAt: now });
    if (!flipped) return false;
    // Exactly one of the completer's refund and this gives the points back.
    const claimed = await store.updateSpend(spend.id, ['ok'], { status: 'reversed', error: why });
    if (!claimed) {
        await settleHeldRefund(flipped);
        console.warn(`[Points] fast spend ${spend.id} (${spend.tx}) failed on chain (${why}); it was refunded already, nothing to mint`);
        return true;
    }
    const room = spend.purpose.room;
    const tag = `void:${spend.id}`;
    if (spend.purpose.type === 'transfer') {
        const to = spend.purpose.to;
        await pointsStore().apply(new Map([[spend.user, spend.amount], [to, -spend.amount]]));
        await ledgerStore().insert([
            newRow(spend.user, spend.amount, 'transfer', now, room, tag),
            newRow(to, -spend.amount, 'transfer', now, spend.user, tag),
        ]).catch(() => undefined);
    } else {
        await pointsStore().apply(new Map([[spend.user, spend.amount]]));
        await ledgerStore().insert([newRow(spend.user, spend.amount, 'refund', now, room, tag)]).catch(() => undefined);
    }
    const undo = undoers.get(spend.purpose.type);
    let took = 'nothing to take back';
    if (undo) {
        try {
            await undo(claimed, why);
            took = `${spend.purpose.type} taken back`;
        } catch (err) {
            took = `could not take back the ${spend.purpose.type}: ${err instanceof Error ? err.message : String(err)}`;
        }
    }
    console.warn(`[Points] fast spend ${spend.id} (${spend.tx}) of ${spend.user} failed on chain (${why}): ${spend.amount} points back, ${took}`);
    return true;
}

/** The follower for a fast spend: 'pending', 'confirmed', 'reversed' or 'done' (settled before). */
async function checkFast(spend, now = Date.now()) {
    let t;
    try { t = await magi().tx(spend.tx); } catch { t = undefined; }
    if (!t || t.status === 'pending') {
        if (now - spend.createdAt <= SPEND_GIVE_UP_MS) return 'pending';
        return (await reverseFast(spend, 'Unconfirmed after an hour.', now)) ? 'reversed' : 'done';
    }
    if (t.status === 'failed' || !burnMatches(t, spend.user, spend.amount, spend.purpose)) {
        const why = t.status === 'failed' ? (t.error ?? 'failed') : 'That transaction is not this spend.';
        return (await reverseFast(spend, why, now)) ? 'reversed' : 'done';
    }
    const won = await store.updateChain(spend.id, 'sent', { chain: 'ok', chainDoneAt: now });
    if (!won) return 'done';
    await settleHeldRefund(won);
    return 'confirmed';
}

/** The ops of a Hive transaction from either API shape. */
function hiveOps(tx) {
    return (tx?.operations ?? []).map((o) => (Array.isArray(o) ? { type: o[0], value: o[1] } : o));
}
const sameList = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());

/** A wallet-signed burn is on Hive and is exactly this spend's contract call. */
async function walletBurnOnHive(txid, user, amount, purpose) {
    const { action, payload } = spendCall(purpose, amount);
    const want = contractCallOp(user, action, payload, BURN_RC_LIMIT);
    const deadline = Date.now() + FAST_HIVE_WAIT_MS;
    for (;;) {
        let tx = null;
        try { tx = await hiveClient().call('account_history_api', 'get_transaction', { id: txid, include_reversible: true }); } catch { tx = null; }
        if (tx) {
            const ops = hiveOps(tx);
            if (ops.length !== 1) return false;
            const { type, value: op } = ops[0];
            if (!/^custom_json(_operation)?$/.test(String(type))) return false;
            return op.id === want.id && op.json === want.json
                && sameList(op.required_auths, want.required_auths) && sameList(op.required_posting_auths, want.required_posting_auths);
        }
        if (Date.now() >= deadline) return false;
        await sleep(FAST_HIVE_POLL_MS);
    }
}

/** The chain balance covers this spend next to the ones on their way before it. */
async function coveredOnChain(spend) {
    let onChain;
    try { onChain = await chainBalance(spend.user); } catch { return false; }
    return (await store.unconfirmedTotal(spend.user, spend)) <= onChain;
}

/** Settle a spend once and give its points back. `uncompleted`: only while
 *  hangouts has not completed it (its room effect has not played). */
async function refund(spend, reason, { uncompleted = false } = {}) {
    if (!(await store.settleSpend(spend.id, { uncompleted }))) return false;
    const now = await store.updateSpend(spend.id, ['ok'], { status: 'refunded', error: reason });
    // A fast spend reversed meanwhile gave the points back already.
    if (!now && spend.fast) return false;
    if (spend.fast && now && now.chain !== 'ok') {
        // Its burn is not confirmed yet: the refund is minted only once it is.
        const at = Date.now();
        await pointsStore().apply(new Map([[spend.user, spend.amount]]));
        await ledgerStore().insert([{ ...newRow(spend.user, spend.amount, 'refund', at, spend.purpose.room, `hold:${spend.id}`), id: heldRefundRowId(spend.id) }]).catch(() => undefined);
        await settleHeldRefund(await store.getSpend(spend.id));
        return true;
    }
    await applyPointsNow(new Map([[spend.user, spend.amount]]), 'refund', spend.purpose.room);
    return true;
}

/**
 * Give a confirmed spend's points back (POST /points/internal/refund: the live
 * side could not do what was paid for). Null: no such spend. Otherwise
 * { outcome, spend }:
 *   refunded        the points are back now
 *   already         it was refunded before (nothing changed this time)
 *   completed       hangouts completed it: its room effect played, so it is
 *                   never refunded (the supporters were counted too)
 *   not_refundable  any other state (failed, pending, a stake paid out, a transfer)
 * The claim is atomic with completeLiveSpend: exactly one of the two wins.
 */
async function refundSpend(spendId, reason = 'It could not happen any more.') {
    const spend = await store.getSpend(spendId);
    if (!spend) return null;
    if (spend.status === 'refunded') return { outcome: 'already', spend };
    if (spend.completedAt !== undefined) return { outcome: 'completed', spend };
    if (spend.status !== 'ok' || spend.purpose.type === 'transfer') return { outcome: 'not_refundable', spend };
    if (await refund(spend, reason, { uncompleted: true })) return { outcome: 'refunded', spend: await store.getSpend(spendId) };
    // Lost a race: completed or settled a moment ago.
    const now = (await store.getSpend(spendId)) ?? spend;
    if (now.status === 'refunded') return { outcome: 'already', spend: now };
    return { outcome: now.completedAt !== undefined ? 'completed' : 'not_refundable', spend: now };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The extra fields a caller may keep on its spend (live, clientId, channel). */
function docExtras(doc) {
    if (!doc) return {};
    return {
        ...(doc.live ? { live: true } : {}),
        ...(typeof doc.clientId === 'string' && doc.clientId ? { clientId: doc.clientId } : {}),
        ...(typeof doc.channel === 'string' && doc.channel ? { channel: doc.channel } : {}),
    };
}

const newSpendId = () => `sp-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
/** createdAt of a new spend, never twice the same here: of two spends the
 *  earlier one counts first against the chain balance (unconfirmedTotal). */
let lastSpendAt = 0;
const spendCreatedAt = () => { lastSpendAt = Math.max(Date.now(), lastSpendAt + 1); return lastSpendAt; };

/**
 * Spend `amount` of the user's points on `purpose`, burn first.
 *
 * Without `burnTx` the server signs the burn as the user (@threespeak's
 * posting authority); when it may not, a 428 carries the op for the user's
 * wallet to sign, and the client sends the same request again with the txid
 * as `burnTx`. Waits up to `waitMs` for Magi; after that the spend finishes
 * in the background (spendTick) and the caller answers "pending".
 *
 * A server-signed spend is reserved before it is broadcast, so two at once
 * cannot both count on the same points (the chain balance has to cover every
 * spend still on its way). `opts.fast` (not for live spends): grant it as soon
 * as the burn is out on Hive instead of waiting for Magi (see "fast spends").
 */
/**
 * Why a spend ended in "Points cannot be spent right now": the answer says
 * nothing, so the log has to (2026-12-18: every spend on two instances failed
 * for days without a trace). The error's message only; anything shaped like a
 * Hive private key (WIF) is masked in case a library ever echoes its input.
 */
function logSpendNotDone(stage, user, amount, purpose, err) {
    const raw = err instanceof Error ? err.message : String(err);
    const why = raw.replace(/\b5[HJK][1-9A-HJ-NP-Za-km-z]{49,50}\b/g, '<key>').replace(/\s+/g, ' ').slice(0, 300);
    console.warn(`[Points] spend by @${user} (${purpose?.type ?? '?'}, ${amount}) not done at ${stage}: ${why}`);
}

async function spendOnChain(user, amount, purpose, opts = {}) {
    const u = String(user).toLowerCase();
    const amt = Math.floor(amount);
    const fast = !!opts.fast && !opts.doc?.live;
    const unavailable = () => new PointsSpendError(503, 'unavailable', 'Points cannot be spent right now. Try again in a minute.');
    let spend;
    if (opts.burnTx) {
        const id = String(opts.burnTx).trim().toLowerCase();
        if (!/^[0-9a-f]{40}$/.test(id)) throw new PointsSpendError(400, 'invalid', 'That is not a transaction id.');
        const t = await magi().tx(id).catch(() => null);
        // Not seen yet is fine (checked again when it is); a different call is not.
        if (t && !burnMatches(t, u, amt, purpose)) throw new PointsSpendError(400, 'invalid', 'That transaction is not this spend.');
        spend = {
            id: newSpendId(), user: u, amount: amt, purpose, tx: id, signedBy: 'user', status: 'sent', createdAt: spendCreatedAt(), ...docExtras(opts.doc),
        };
        if (!(await store.insertSpend(spend))) throw new PointsSpendError(409, 'used', 'That transaction already paid for something.');
        // Magi has not settled it yet: fast when Hive has exactly this call and the balance covers it.
        if (fast && (!t || t.status === 'pending') && await walletBurnOnHive(id, u, amt, purpose) && await coveredOnChain(spend)) {
            const done = await fastAccept(spend);
            if (done) return done;
        }
    } else {
        let onChain;
        try { onChain = await chainBalance(u); } catch (err) { logSpendNotDone('the Magi balance', u, amt, purpose, err); throw unavailable(); }
        if (onChain < amt) throw await insufficient(u, amt, onChain);
        const key = spendSignerKey();
        if (!key) throw signNeeded(u, amt, purpose);
        const id = newSpendId();
        spend = {
            id, user: u, amount: amt, purpose, tx: `reserve:${id}`, signedBy: 'server', status: 'reserved', createdAt: spendCreatedAt(), ...docExtras(opts.doc),
        };
        if (!(await store.insertSpend(spend))) throw new PointsSpendError(409, 'used', 'That transaction already paid for something.');
        const notSent = (error) => store.updateSpend(id, ['reserved'], { status: 'failed', error, doneAt: Date.now() }).catch(() => undefined);
        // Every spend still on its way before this one counts, and this one: of
        // two at once (a double click) the first goes, the second is refused.
        let onItsWay;
        try { onItsWay = await store.unconfirmedTotal(u, spend); } catch (err) {
            logSpendNotDone('the spends on their way', u, amt, purpose, err);
            await notSent('not sent');
            throw unavailable();
        }
        if (onItsWay > onChain) {
            await notSent('Not enough points next to the spends still on their way.');
            throw await insufficient(u, amt, Math.max(0, onChain - (onItsWay - amt)));
        }
        let tx;
        try {
            const { action, payload } = spendCall(purpose, amt);
            tx = await magi().call(u, key, action, payload, BURN_RC_LIMIT);
        } catch (err) {
            await notSent('not sent');
            // The user removed (or never gave) the posting authority: their wallet signs.
            if (MISSING_AUTHORITY_RE.test(err instanceof Error ? err.message : String(err))) throw signNeeded(u, amt, purpose);
            logSpendNotDone('the broadcast', u, amt, purpose, err);
            throw unavailable();
        }
        spend = (await store.updateSpend(id, ['reserved'], { status: 'sent', tx })) ?? { ...spend, status: 'sent', tx };
        if (fast) {
            const done = await fastAccept(spend);
            if (done) return done;
        }
    }

    const deadline = Date.now() + (opts.waitMs ?? SPEND_WAIT_MS);
    for (;;) {
        const state = await checkSpend(spend);
        if (state === 'pending' && Date.now() < deadline) { await sleep(SPEND_POLL_MS); continue; }
        const now = (await store.getSpend(spend.id)) ?? spend;
        if (state === 'pending' || state === 'unknown') return { state: 'pending', spend: now };
        if (state === 'failed') {
            if (/insufficient balance/i.test(now.error ?? '')) throw await insufficient(u, amt, await chainBalance(u).catch(() => 0));
            throw new PointsSpendError(400, 'failed', now.error || 'The spend did not go through.');
        }
        if (state === 'refunded') throw new PointsSpendError(409, 'failed', `${now.error ?? 'It could not happen any more.'} Your points are back.`);
        return { state: 'done', spend: now, result: now.result, balance: await pointsStore().get(u) };
    }
}

/**
 * Take points for `purpose`, whichever way they live now: the token live ->
 * spendOnChain (burn first); off -> the Mongo balance, with a points-spends
 * doc (`offchain: true`, tx `mongo:<id>`) so refundSpend and
 * GET /points/spends/:id work the same. The completer runs either way (a
 * throw refunds: 409 "Your points are back."). Same SpendResult as spendOnChain.
 */
async function spendNow(user, amount, purpose, opts = {}) {
    if (await tokenLive()) return spendOnChain(user, amount, purpose, opts);
    const u = String(user).toLowerCase();
    const amt = Math.floor(amount);
    if (!(amt >= 1)) throw new PointsSpendError(400, 'invalid', 'Spend at least 1 point.');
    if (purpose.type === 'transfer') throw new PointsSpendError(400, 'invalid', 'Send points with transferPoints.');
    const left = await pointsStore().spend(u, amt);
    if (left === null) throw new PointsSpendError(400, 'insufficient', 'You do not have that many points.', {});
    const now = Date.now();
    const id = newSpendId();
    const spend = {
        id, user: u, amount: amt, purpose, tx: `mongo:${id}`, signedBy: 'server', status: 'ok', offchain: true, createdAt: now, doneAt: now,
        ...docExtras(opts.doc),
    };
    let saved;
    try {
        saved = await store.insertSpend(spend);
    } catch (err) {
        logSpendNotDone('saving the spend', u, amt, purpose, err);
        saved = null;
    }
    if (!saved) {
        // Not recorded (Mongo trouble, or the same client id raced in): the points go back.
        await pointsStore().apply(new Map([[u, amt]])).catch(() => undefined);
        if (saved === false) throw new PointsSpendError(409, 'used', 'That spend was made already.');
        throw new PointsSpendError(503, 'unavailable', 'Points cannot be spent right now. Try again in a minute.');
    }
    await ledgerStore().insert([newRow(u, -amt, 'spend', now, purpose.room)]).catch(() => undefined);
    const state = await complete(spend);
    const after = (await store.getSpend(id)) ?? spend;
    if (state === 'refunded') throw new PointsSpendError(409, 'failed', `${after.error ?? 'It could not happen any more.'} Your points are back.`);
    return { state: 'done', spend: after, result: after.result, balance: await pointsStore().get(u) };
}

/**
 * Hangouts played the room effect of a live spend: keep what the SDK should
 * see (`result`: the boost event, `{ order }`, `{ poll, option }`), and count
 * the points for the channel's supporters. Once: a second call changes
 * nothing. The spend as it is now, or null when there is no such spend.
 */
async function completeLiveSpend(spendId, result) {
    const spend = await store.getSpend(spendId);
    if (!spend) return null;
    if (spend.status !== 'ok' || spend.result !== undefined) return spend;
    // Never once a refund has claimed it (settled): exactly one of the two wins.
    const done = await store.completeSpend(spendId, { result: result ?? null, completedAt: Date.now() });
    if (done && done.channel && done.purpose.type !== 'transfer') {
        await recordSupport(done.user, done.channel, done.amount).catch(() => undefined);
    }
    return done ?? store.getSpend(spendId);
}

/** Live spends confirmed but never completed (hangouts restarted, or lost the
 *  answer): their points come back. */
async function refundUnfinishedLive(now = Date.now()) {
    let n = 0;
    for (const s of await store.unfinishedLive(now - LIVE_COMPLETE_MS, 100)) {
        if (await refund(s, 'The stream did not take it.', { uncompleted: true })) n += 1;
    }
    return n;
}

/** The status of a spend for its owner (the client polls a pending one). */
async function spendStatus(user, id) {
    const s = await store.getSpend(id);
    return s && s.user === String(user).toLowerCase() ? s : null;
}

/**
 * A prediction ends: its confirmed stakes are settled once. `winner` null
 * (cancelled, lapsed) or nobody on the winning side: every stake comes back.
 * Otherwise the winners split the pot by stake. Both are minted with the next
 * batch while the token is live.
 */
async function settlePrediction(pollId, winner) {
    const settled = await store.settleStakes(pollId);
    const stakes = new Map();
    for (const s of settled) {
        if (s.purpose.type !== 'stake') continue;
        const cur = stakes.get(s.user);
        stakes.set(s.user, { option: s.purpose.option, amount: (cur?.amount ?? 0) + s.amount });
    }
    let pot = 0;
    let winPool = 0;
    for (const s of stakes.values()) { pot += s.amount; if (s.option === winner) winPool += s.amount; }
    const out = new Map();
    if (winner === null || winPool === 0) {
        for (const [u, s] of stakes) out.set(u, s.amount);
        if (out.size) await applyPointsNow(out, 'refund', pollId);
        return out;
    }
    for (const [u, s] of stakes) {
        if (s.option === winner) out.set(u, Math.floor((s.amount * pot) / winPool));
    }
    if (out.size) await applyPointsNow(out, 'prediction', pollId);
    return out;
}

/** The predictions hangouts runs now (its heartbeat, POST /points/internal/polls-live). */
async function setLivePolls(polls, now = Date.now()) {
    await store.setLivePolls([...new Set(polls.map(String))], now);
}

/**
 * Is this stake's prediction still running? From hangouts' last report: a
 * fresh report that was made after the stake and does not name its poll means
 * the poll is gone (a restart, a sweep). No fresh report: only a stake older
 * than ORPHAN_STAKE_MAX_AGE_MS counts as orphaned.
 */
async function defaultStakeLive(pollId, spend, now) {
    const hb = await store.livePolls().catch(() => null);
    if (hb && now - hb.at < LIVE_POLLS_FRESH_MS) return hb.polls.includes(pollId) || spend.createdAt >= hb.at;
    return now - spend.createdAt < ORPHAN_STAKE_MAX_AGE_MS;
}

let stakeLive = defaultStakeLive;
/** Override which predictions are still running (tests; null: hangouts' report). */
function setStakeLiveCheck(fn) { stakeLive = fn || defaultStakeLive; }

/**
 * Stakes whose prediction is gone (a restart loses running predictions; a
 * sweep ends them) come back, minted with the next batch.
 */
async function refundOrphanStakes(now = Date.now()) {
    let n = 0;
    for (const s of await store.unsettledStakes(200)) {
        if (s.purpose.type !== 'stake' || now - s.createdAt < 60_000) continue;
        if (await stakeLive(s.purpose.poll, s, now)) continue;
        await refund(s, 'The prediction ended without a result.');
        n += 1;
    }
    return n;
}

/** Follow the pending spends (every 10 seconds, token configured) and refund
 *  orphaned stakes (also with the token off: stakes are spends either way). */
async function spendTick(now = Date.now()) {
    if (tokenConfigured()) {
        for (const s of await store.pendingSpends(50)) await checkSpend(s, now).catch(() => undefined);
        for (const s of await store.unconfirmedFast(50)) await checkFast(s, now).catch(() => undefined);
        await store.expireReserved(now - RESERVE_MAX_MS).catch(() => 0);
    }
    await refundOrphanStakes(now).catch(() => 0);
    await refundUnfinishedLive(now).catch(() => 0);
}

/** The mint queue every minute, the spend follower every 10 seconds and the
 *  minter's RC check every 10 minutes, on the points writer only (timers.js). */
function startPointsToken(log = console.log) {
    if (tokenConfigured()) {
        if (!minterKey()) log('[Points] token on but no minter posting key: earnings wait in Mongo');
        if (!spendSignerKey()) log('[Points] token on but no spend signer key: every spend is signed by the user');
        void tokenLive().then((live) => { if (!live) log('[Points] token configured, waiting for the airdrop (scripts/points-airdrop.js)'); });
    }
    registerPointsTimer('points-mint', () => mintTick(), 60_000);
    registerPointsTimer('points-spends', () => spendTick(), 10_000);
    registerPointsTimer('points-rc', () => rcTick(), RC_CHECK_MS, { firstMs: 30_000 });
}

/** Tests. */
function resetPointsToken() {
    granted.clear();
    knownAccounts.clear();
    lastBuild = 0;
    lastBuildLoaded = false;
    liveCache = null;
    rcState = { last: null, warnedAt: 0, low: false };
}

module.exports = {
    SPEND_WAIT_MS, memoryTokenStore, setTokenStore, tokenStore, setTokenEnabled, tokenConfigured, tokenInfo, tokenLive,
    chainBalance, existingAccounts, mintBatchId, buildMintBatch, mintTick,
    PointsSpendError, registerSpendCompleter, registerSpendUndo, checkFast, burnOp, spendSignerKey, insufficient, checkSpend, spendOnChain, spendNow, logSpendNotDone,
    spendStatus, refundSpend, completeLiveSpend, refundUnfinishedLive, settlePrediction, setLivePolls, setStakeLiveCheck, refundOrphanStakes, spendTick,
    startPointsToken, resetPointsToken, rcTick, minterRc,
};
