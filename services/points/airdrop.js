/**
 * The one-time 3SP airdrop (ported from the hangouts server,
 * scripts/airdrop-points.ts; run by scripts/points-airdrop.js): every balance
 * (the points ledger replayed with the live rules) goes on Magi as an airdrop
 * row (kind `a`, which also counts as the account's welcome grant), minted by
 * the minter under its caps. Afterwards the ledger rows up to the snapshot are
 * marked `pre` (the airdrop covers them) and the token goes live: the mint
 * queue starts and spends burn on chain (token.js).
 *
 * No points log entry is written for the airdrop: the old log (custom_json
 * `3speak_points`) is exactly the rows the airdrop covers, so replaying it gives
 * the airdropped balances, and from setting the contract the checker logs
 * nothing new until this is done; afterwards new movements go to `3sp_points`
 * (log.js). Nothing is counted twice.
 *
 * Safe to run again after a failure: accounts that already have their grant on
 * chain are skipped (the contract refuses a second one anyway).
 */
const { env } = require('./config');
const { hiveAddress, magi, tokenContract } = require('./magi');
const { existingAccounts, mintBatchId, tokenStore } = require('./token');
const { POINTS_START } = require('./points');
const { replayPointsLog } = require('./log');

const MAX_BYTES = 7000;
const SNAPSHOT_LAG_MS = 2 * 60_000;

function minterAndKey() {
    const minter = env('POINTS_MINTER_ACCOUNT', 'threespeak-pro').toLowerCase();
    const key = env('POINTS_MINTER_POSTING_KEY')
        || (minter === env('POINTS_LOG_ACCOUNT', 'threespeak-pro').toLowerCase() ? env('POINTS_LOG_POSTING_KEY') : '');
    return { minter, key };
}

/**
 * What the airdrop would do now: { snapshot, ledgerRows, rows, batches, total,
 * dayRoom, differ, already, missing } or { error } when it must not run.
 */
async function planAirdrop(db, now = Date.now()) {
    if (!tokenContract()) return { error: 'POINTS_TOKEN_CONTRACT is not set.' };
    if (await tokenStore().airdropDone()) return { error: 'The airdrop is already done.', done: true };

    // The ledger up to a snapshot two minutes back: an earnings batch writes its
    // balances and rows within seconds, so every row up to then is in.
    const snapshot = new Date(now - SNAPSHOT_LAG_MS);
    const ledgerRows = await db.collection('points-ledger')
        .find({ at: { $lte: snapshot }, mint: null }, { projection: { _id: 0, id: 1, user: 1, delta: 1, kind: 1, at: 1 } }).toArray();
    // The old log must not hold a row the airdrop misses: one logged on Hive after
    // the snapshot would replay to more than was airdropped.
    const loggedLate = await db.collection('points-ledger').countDocuments({ at: { $gt: snapshot }, tx: { $ne: null }, mint: null });
    if (loggedLate > 0) {
        return {
            error: `${loggedLate} ledger row(s) after the snapshot are already on the old log: is POINTS_TOKEN_CONTRACT set on the points writer, `
                + 'and was it restarted more than 2 minutes ago? Nothing done.',
        };
    }
    const replayed = replayPointsLog(ledgerRows.map((r) => ({ user: r.user, delta: r.delta, kind: r.kind, at: r.at.getTime() })), POINTS_START);
    const docs = [...replayed].map(([user, b]) => ({ user, balance: b.balance })).filter((d) => d.balance > 0);

    // A check, not the source: Mongo balances that differ from the replay.
    const mongo = new Map((await db.collection('points').find({}, { projection: { _id: 0, user: 1, balance: 1 } }).toArray())
        .map((d) => [d.user, d.balance]));
    const differ = docs.filter((d) => mongo.has(d.user) && mongo.get(d.user) !== d.balance).map((d) => ({ ...d, mongo: mongo.get(d.user) }));

    const users = docs.map((d) => d.user);
    const exists = await existingAccounts(users);
    const missing = users.filter((u) => !exists.has(u));
    const candidates = docs.filter((d) => exists.has(d.user));
    const grantReads = await magi().read(candidates.map((d) => ({ action: 'hasGrant', payload: { account: hiveAddress(d.user) } })));
    const already = new Set(candidates.filter((_, i) => grantReads[i]?.ret?.granted).map((d) => d.user));
    const rows = candidates.filter((d) => !already.has(d.user)).map((d) => [hiveAddress(d.user), String(Math.floor(d.balance)), 'a']);

    const [capsRead] = await magi().read([{ action: 'getMintCaps', payload: {} }]);
    const caps = capsRead?.ret;
    if (!capsRead?.ok || !caps) return { error: 'Could not read the mint caps from Magi.' };
    const perBatch = Number(caps.perBatch);
    const dayRoom = Number(caps.perDay) - Number(caps.mintedToday);

    // Batches under the byte limit and the per-batch cap.
    const batches = [];
    let cur = [];
    let curTotal = 0;
    for (const r of rows) {
        const amt = Number(r[1]);
        if (amt > perBatch) {
            return { error: `${r[0]} holds ${amt}, more than one batch may mint (${perBatch}): ask the owner to raise the cap or mint it as owner.` };
        }
        const next = [...cur, r];
        if (cur.length && (curTotal + amt > perBatch || Buffer.byteLength(JSON.stringify({ id: 'a-'.padEnd(26, '0'), to: next })) * 1.3 > MAX_BYTES)) {
            batches.push(cur);
            cur = [];
            curTotal = 0;
        }
        cur.push(r);
        curTotal += amt;
    }
    if (cur.length) batches.push(cur);
    const total = rows.reduce((n, r) => n + Number(r[1]), 0);
    return { snapshot, ledgerRows, rows, batches, total, dayRoom, differ, already: [...already], missing };
}

/**
 * Broadcast the planned batches (waiting for each), then mark the covered
 * ledger rows `pre` and the airdrop done. { ok, marked } or { error, code }.
 */
async function runAirdrop(db, plan, { log = () => {}, pollMs = 5000, waitMs = 10 * 60_000, sleep } = {}) {
    const { minter, key } = minterAndKey();
    if (!key) return { error: 'No minter posting key (POINTS_MINTER_POSTING_KEY or POINTS_LOG_POSTING_KEY).', code: 1 };
    const pause = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    let room = plan.dayRoom;
    for (const b of plan.batches) {
        const bTotal = b.reduce((n, r) => n + Number(r[1]), 0);
        if (bTotal > room) return { error: 'The day cap is used up: run again in the next day window.', code: 2 };
        const id = mintBatchId(b, []).replace(/^m-/, 'a-');
        const tx = await magi().call(minter, key, 'mintBatch', { id, to: b }, Math.min(100_000, 1000 + 200 * b.length));
        log(`Batch ${id}: ${b.length} rows, ${bTotal} points, tx ${tx}`);
        const deadline = Date.now() + waitMs;
        for (;;) {
            const t = await magi().tx(tx).catch(() => null);
            if (t?.status === 'ok') { log('  confirmed'); break; }
            if (t?.status === 'failed') return { error: `ABORTED: ${t.error}. Nothing changed for this batch; fix and run again.`, code: 3 };
            if (Date.now() > deadline) return { error: `no answer after 10 minutes: check ${tx}, then run again (granted accounts are skipped).`, code: 4 };
            await pause(pollMs);
        }
        room -= bTotal;
    }
    // The airdrop covers exactly the replayed rows: never mint those.
    const marked = await db.collection('points-ledger').updateMany(
        { id: { $in: plan.ledgerRows.map((r) => r.id) }, mint: null },
        { $set: { mint: 'pre' } },
    );
    await tokenStore().markAirdropDone({ snapshot: plan.snapshot.toISOString(), accounts: plan.rows.length, total: plan.total, batches: plan.batches.length });
    return { ok: true, marked: marked.modifiedCount };
}

module.exports = { planAirdrop, runAirdrop, minterAndKey };
