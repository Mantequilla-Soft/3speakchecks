/**
 * Crediting a promotion (Discover #1), shared by every way to pay for one:
 * the HBD/HIVE transfer claim (PUT /promote/claim in routes/promote.js) and
 * points (services/points/promote.js in process, and PUT /promote/points for the
 * points server of old), and the free one a Pro member gets every few days
 * (bookFreePromotion).
 */
const { MAX_PROMOTION_DAYS } = require('./config');
const { DAY_MS, existingUntilMs, promotionEligibility } = require('./promoted');

// Unique index on trx_id makes payment dedup atomic (race/replay safe). Ensured
// once per process, lazily, the first time a claim runs.
let paymentIndexEnsured = false;
async function ensurePaymentIndex(coll) {
    if (paymentIndexEnsured) return;
    try { await coll.createIndex({ trx_id: 1 }, { unique: true }); } catch (_) { /* already exists */ }
    paymentIndexEnsured = true;
}

// Credit a promotion: extend promotedUntil on the embed and legacy rows from
// max(now, existing) by `addedDays`, capped at MAX_PROMOTION_DAYS from now. The
// payment rows were reserved first; if the write fails they are released again so
// the (real) payment isn't lost on a transient DB error, and the error is rethrown.
// Returns the new promotedUntil Date.
async function creditPromotion(db, { embedDoc, videoDoc, addedDays, trxIds }) {
    const now = Date.now();
    const base = Math.max(now, existingUntilMs(embedDoc, videoDoc));
    const cap = now + MAX_PROMOTION_DAYS * DAY_MS;
    const promotedUntilDate = new Date(Math.min(base + addedDays * DAY_MS, cap));
    try {
        if (embedDoc) {
            await db.collection('embed-video').updateOne({ _id: embedDoc._id }, { $set: { promotedUntil: promotedUntilDate } });
        }
        if (videoDoc) {
            await db.collection('videos').updateOne({ _id: videoDoc._id }, { $set: { promotedUntil: promotedUntilDate } });
        }
    } catch (creditErr) {
        await db.collection('promotion_payments').deleteMany({ trx_id: { $in: trxIds } }).catch(() => {});
        throw creditErr;
    }
    return promotedUntilDate;
}

const isoOrNull = (ms) => (ms ? new Date(ms).toISOString() : null);

/**
 * Book `days` of promotion for author/permlink paid with points under `spendId`
 * ({ author, permlink, days, spendId, user, points? }). Idempotent on spendId:
 * the payment row `points:<spendId>` is reserved under the unique trx_id index
 * like a transfer, and a repeat answers alreadyCredited instead of crediting twice.
 *
 * Returns { status, body } in the shape PUT /promote/points answers:
 *   200 { success, promotedUntil, addedDays } or { success, alreadyCredited, promotedUntil }
 *   400 code 'invalid', 404 code 'not_found', 409 code 'ineligible' (+ reason) or 'too_long' (+ maxDays)
 * A database error throws.
 */
async function bookPointsPromotion(db, input) {
    const { author, permlink, spendId, user } = input;
    const days = input.days;
    const points = input.points;
    if (!author || !permlink || !spendId || spendId.length > 64 || !Number.isInteger(days) || days < 1) {
        return {
            status: 400,
            body: {
                success: false, code: 'invalid', error: 'Invalid request',
                message: 'author, permlink, days (whole number >= 1) and spendId (up to 64 characters) are required',
            },
        };
    }
    const paymentsCollection = db.collection('promotion_payments');
    await ensurePaymentIndex(paymentsCollection);
    const trxId = `points:${spendId}`;

    // A retry of a spend that was already credited must still answer success,
    // even though the cap may leave no room for it now.
    const already = async () => {
        const { untilMs } = await promotionEligibility(db, author, permlink);
        return { status: 200, body: { success: true, alreadyCredited: true, promotedUntil: isoOrNull(untilMs) } };
    };
    if (await paymentsCollection.findOne({ trx_id: trxId }, { projection: { _id: 1 } })) return already();

    const { embedDoc, videoDoc, reason, maxDays } = await promotionEligibility(db, author, permlink);
    if (reason === 'not_found') return { status: 404, body: { success: false, code: 'not_found', error: 'Video not found' } };
    if (reason) return { status: 409, body: { success: false, code: 'ineligible', reason, error: 'Video can not be promoted' } };
    if (days > maxDays) return { status: 409, body: { success: false, code: 'too_long', maxDays, error: 'Promotion too long' } };

    try {
        await paymentsCollection.insertOne({
            trx_id: trxId, author, permlink, method: 'points', user, days,
            ...(points !== undefined ? { points } : {}),
            processedAt: new Date(),
        });
    } catch (e) {
        if (e?.code !== 11000) throw e;
        return already(); // a concurrent request with the same spendId won the race
    }

    const promotedUntilDate = await creditPromotion(db, { embedDoc, videoDoc, addedDays: days, trxIds: [trxId] });
    console.log(`Promotion credited for ${author}/${permlink}: +${days}d (points, spend ${spendId}) → ${promotedUntilDate.toISOString()}`);
    return { status: 200, body: { success: true, promotedUntil: promotedUntilDate.toISOString(), addedDays: days } };
}

// The free Pro promotions are found per account, newest first.
let freeIndexEnsured = false;
async function ensureFreeIndex(coll) {
    await ensurePaymentIndex(coll);
    if (freeIndexEnsured) return;
    try {
        await coll.createIndex({ user: 1, processedAt: -1 }, { name: 'free_by_user', partialFilterExpression: { free: true } });
    } catch (_) { /* already exists */ }
    freeIndexEnsured = true;
}

/** The newest free Pro promotion of `user` ({ processedAt, seq }), or null. */
async function lastFreePromotion(db, user) {
    return db.collection('promotion_payments').findOne(
        { user, free: true },
        { sort: { processedAt: -1, seq: -1 }, projection: { _id: 0, processedAt: 1, seq: 1 } },
    );
}

const freeUsed = (lastAt, intervalMs) => ({ status: 409, body: { success: false, code: 'free_used', nextAt: lastAt + intervalMs } });

/**
 * Book a free Pro promotion of `days` for author/permlink ({ user, author,
 * permlink, days, intervalMs, now? }): one per `intervalMs`, rolling from the
 * last free one. It is a payment row like the others (method 'pro_free',
 * `free: true`, no points), numbered per account (`seq`), and its trx_id
 * `pro-free:<user>:<seq>` makes the limit race safe: two requests at once both
 * want the next number, the unique index lets one of them have it.
 *
 * Returns { status, body } like bookPointsPromotion:
 *   200 { success, promotedUntil, addedDays }
 *   409 code 'free_used' (+ nextAt, ms), 404 code 'not_found',
 *   409 code 'ineligible' (+ reason) or 'too_long' (+ maxDays)
 * A database error throws.
 */
async function bookFreePromotion(db, input) {
    const { user, author, permlink, days, intervalMs } = input;
    const now = input.now ?? Date.now();
    const paymentsCollection = db.collection('promotion_payments');
    await ensureFreeIndex(paymentsCollection);

    const last = await lastFreePromotion(db, user);
    const lastAt = last ? new Date(last.processedAt).getTime() : null;
    if (lastAt !== null && lastAt + intervalMs > now) return freeUsed(lastAt, intervalMs);

    const { embedDoc, videoDoc, reason, maxDays } = await promotionEligibility(db, author, permlink);
    if (reason === 'not_found') return { status: 404, body: { success: false, code: 'not_found', error: 'Video not found' } };
    if (reason) return { status: 409, body: { success: false, code: 'ineligible', reason, error: 'Video can not be promoted' } };
    if (days > maxDays) return { status: 409, body: { success: false, code: 'too_long', maxDays, error: 'Promotion too long' } };

    const seq = (last && Number.isInteger(last.seq) ? last.seq : 0) + 1;
    const trxId = `pro-free:${user}:${seq}`;
    try {
        await paymentsCollection.insertOne({
            trx_id: trxId, author, permlink, method: 'pro_free', free: true, seq, user, days, points: 0,
            processedAt: new Date(now),
        });
    } catch (e) {
        if (e?.code !== 11000) throw e;
        // Another request took this number a moment ago: that one is the free promotion.
        const won = await lastFreePromotion(db, user);
        return freeUsed(won ? new Date(won.processedAt).getTime() : now, intervalMs);
    }

    // A failed write releases the row again (creditPromotion), so the free one is not lost.
    const promotedUntilDate = await creditPromotion(db, { embedDoc, videoDoc, addedDays: days, trxIds: [trxId] });
    console.log(`Promotion credited for ${author}/${permlink}: +${days}d (free Pro promotion of @${user}) → ${promotedUntilDate.toISOString()}`);
    return { status: 200, body: { success: true, promotedUntil: promotedUntilDate.toISOString(), addedDays: days } };
}

/**
 * Take back a points promotion booked under `spendId` (its burn failed on chain
 * after all): the payment row goes and promotedUntil moves back by its days,
 * never into the past. Returns the new promotedUntil, or null when nothing was booked.
 */
async function unbookPointsPromotion(db, { spendId }) {
    const row = await db.collection('promotion_payments').findOneAndDelete({ trx_id: `points:${spendId}` });
    const doc = row && row.value !== undefined && row.ok !== undefined ? row.value : row;
    if (!doc) return null;
    const { embedDoc, videoDoc, untilMs } = await promotionEligibility(db, doc.author, doc.permlink);
    const now = Date.now();
    const back = new Date(Math.max(now, untilMs - (Number(doc.days) || 0) * DAY_MS));
    if (embedDoc) await db.collection('embed-video').updateOne({ _id: embedDoc._id }, { $set: { promotedUntil: back } });
    if (videoDoc) await db.collection('videos').updateOne({ _id: videoDoc._id }, { $set: { promotedUntil: back } });
    console.log(`Promotion taken back for ${doc.author}/${doc.permlink}: -${doc.days}d (points, spend ${spendId}) → ${back.toISOString()}`);
    return back;
}

module.exports = {
    ensurePaymentIndex, creditPromotion, bookPointsPromotion, unbookPointsPromotion, bookFreePromotion, lastFreePromotion, isoOrNull,
};
