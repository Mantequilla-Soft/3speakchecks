/**
 * adcredit: pay a self-promotion flight (routes/adSelfPromo.js) with 3Speak
 * Points. The campaign must be the user's, awaiting payment, and `hbd` exactly
 * its unpaid total; services/adPaymentClaim.js creditPointsPayment marks it paid
 * like a claim, ledger row `points:<spendId>` in the ad payments.
 *
 * Cap: AD_POINTS_MAX_HBD_MONTH (default 2) HBD per user per calendar month (UTC),
 * counted from those ledger rows. The points price is AD_POINTS_PER_HBD (default
 * 10000) points per HBD; the points server charges it, the checker only tells it
 * (GET /advertise/selfpromo/points-quote). Both env, read per call.
 * Refused: not_payable, monthly_limit.
 */
const { ObjectId } = require('mongodb');
const { AD_PAYMENTS_COLLECTION, AD_CAMPAIGNS_COLLECTION } = require('../../utils/config');
const { creditPointsPayment, pointsPaymentRefusal } = require('../adPaymentClaim');
const { badRequest, refusal, withLock, monthStart } = require('./common');

function adPointsConfig(env = process.env) {
    const num = (raw, fallback) => {
        const n = parseFloat(String(raw ?? '').trim());
        return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    return { perHbd: num(env.AD_POINTS_PER_HBD, 10000), maxHbdMonth: num(env.AD_POINTS_MAX_HBD_MONTH, 2) };
}

/** HBD this user paid with points in the calendar month of `now`. */
async function usedHbdMonth(db, user, now = Date.now()) {
    const [row] = await db.collection(AD_PAYMENTS_COLLECTION).aggregate([
        { $match: { method: 'points', from: user, processedAt: { $gte: monthStart(now) } } },
        { $group: { _id: null, hbd: { $sum: '$hbd' } } },
    ]).toArray();
    return Math.round((row?.hbd || 0) * 1000) / 1000;
}

function parse(input) {
    const raw = typeof input.campaignId === 'string' ? input.campaignId.trim() : '';
    const hbd = typeof input.hbd === 'string' && input.hbd.trim() ? Number(input.hbd) : input.hbd;
    if (!/^[a-f0-9]{24}$/i.test(raw)) throw badRequest('campaignId must be a campaign id');
    if (typeof hbd !== 'number' || !Number.isFinite(hbd) || hbd <= 0) throw badRequest('hbd must be a positive amount');
    return { campaignId: raw, hbd: Math.round(hbd * 1000) / 1000 };
}

async function check(db, user, { campaignId, hbd }, now) {
    const campaign = await db.collection(AD_CAMPAIGNS_COLLECTION).findOne({ _id: new ObjectId(campaignId) });
    const why = pointsPaymentRefusal(campaign, user, hbd);
    if (why) return refusal('not_payable', why);
    const { maxHbdMonth } = adPointsConfig();
    if (await usedHbdMonth(db, user, now) + hbd > maxHbdMonth + 1e-6) {
        return refusal('monthly_limit', `Points pay for at most ${maxHbdMonth} HBD of ads a month`);
    }
    return null;
}

function grant(db, { spendId, user, campaignId, hbd }, now) {
    const trxId = `points:${spendId}`;
    // One at a time per user, for the monthly cap.
    return withLock(`adcredit:${user}`, async () => {
        if (await db.collection(AD_PAYMENTS_COLLECTION).findOne({ trx_id: trxId }, { projection: { _id: 1 } })) {
            return { already: true };
        }
        const why = await check(db, user, { campaignId, hbd }, now);
        if (why) return why;
        const r = await creditPointsPayment(db, new ObjectId(campaignId), { trxId, hbd, user });
        if (r.already) return { already: true };
        if (r.refused) return refusal('not_payable', r.refused);
        return { campaignId, status: r.campaign.status, startAt: r.campaign.startAt, endAt: r.campaign.endAt };
    });
}

module.exports = { parse, check, grant, adPointsConfig, usedHbdMonth };
