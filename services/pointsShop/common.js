/**
 * Small helpers the points shop items share (services/pointsShop/*.js).
 *
 * An item is a module with three functions:
 *   parse(input, now)            the item's own fields out of a request body or
 *                                query, or throws badRequest(message)
 *   check(db, user, fields, now) null when it can be granted, else a refusal
 *                                { error: '<code>', message }
 *   revoke?(db, { spendId, user }) takes a grant back (a fast spend that failed
 *                                on chain); items without it keep what they gave
 *   grant(db, { spendId, user, ...fields }, now)
 *                                { ...extra } granted, { already: true } for a
 *                                spendId seen before, or a refusal
 * routes/pointsGrant.js turns those into the HTTP answers of the contract.
 *
 * Idempotency: every item writes one row per spend under a unique index on
 * `spendId` (the ad credit uses the payment ledger's unique trx_id instead), so a
 * retry of the same spend finds its row, and two racing ones meet on the index.
 */

const HIVE_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[a-z0-9][a-z0-9._-]{0,254}$/i;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

const name = (v) => {
    const s = (typeof v === 'string' ? v : '').trim().toLowerCase().replace(/^@/, '');
    return HIVE_RE.test(s) ? s : '';
};
const permlinkOf = (v) => {
    const s = (typeof v === 'string' ? v : '').trim();
    return PERMLINK_RE.test(s) ? s : '';
};

/** A malformed request: the route answers 400 bad_request with the message. */
function badRequest(message) {
    return Object.assign(new Error(message), { badRequest: true });
}

const refusal = (error, message, extra = {}) => ({ error, message, ...extra });

// Indexes are made lazily, once per collection per process, the first time an
// item writes (the same habit as routes/promote.js).
const ensured = new Set();
async function ensureIndexes(coll, specs) {
    if (ensured.has(coll.collectionName)) return;
    for (const [keys, options] of specs) {
        try { await coll.createIndex(keys, options || {}); } catch (_) { /* exists in another shape */ }
    }
    ensured.add(coll.collectionName);
}

/**
 * Insert a spend's row. 'inserted', or on a duplicate key 'already' when a row
 * with this spendId is there (a retry, or a racing twin) and 'conflict' when
 * another unique index refused it (somebody else's spend took the place).
 */
async function insertSpend(coll, doc) {
    try {
        await coll.insertOne(doc);
        return 'inserted';
    } catch (e) {
        if (e?.code !== 11000) throw e;
        const mine = await coll.findOne({ spendId: doc.spendId }, { projection: { _id: 1 } });
        return mine ? 'already' : 'conflict';
    }
}

const spent = async (coll, spendId) => !!(await coll.findOne({ spendId }, { projection: { _id: 1 } }));

/**
 * One at a time per key, within this process: for the rules that count earlier
 * grants (a monthly cap), where two different spends could both read the count
 * before either writes. Same queue as services/adPaymentClaim.js.
 */
const inFlight = new Map();
function withLock(key, fn) {
    const prev = inFlight.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    inFlight.set(key, tail);
    tail.then(() => { if (inFlight.get(key) === tail) inFlight.delete(key); });
    return run;
}

const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const dayStartMs = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
const monthStart = (t) => { const d = new Date(t); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); };

module.exports = {
    HIVE_RE, PERMLINK_RE, HOUR_MS, DAY_MS,
    name, permlinkOf, badRequest, refusal, ensureIndexes, insertSpend, spent, withLock,
    dayKey, dayStartMs, monthStart,
};
