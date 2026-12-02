/**
 * publishslot: one more publish of a kind ('video' or 'short') for 24 hours. A
 * row in publish_slot_grants { owner, kind, spendId, startsAt, endsAt }, which
 * utils/publishQuota.js adds to the daily limit of that kind while it is active
 * (GET /publish-quota/:owner shows it as `extra`).
 *
 * Refused with not_needed when the limit does not apply to the account (switched
 * off, or exempt: listed or 3Speak Pro), as the slot would buy nothing.
 */
const { KINDS, limitsConfig } = require('../../utils/publishLimit');
const { exemptionOf, SLOT_GRANTS } = require('../../utils/publishQuota');
const { DAY_MS, badRequest, refusal, ensureIndexes, insertSpend, spent } = require('./common');

const SLOT_MS = DAY_MS;

const grants = async (db) => {
    const coll = db.collection(SLOT_GRANTS);
    await ensureIndexes(coll, [
        [{ spendId: 1 }, { unique: true }],
        [{ owner: 1, kind: 1, endsAt: 1 }],
    ]);
    return coll;
};

function parse(input) {
    const kind = (typeof input.kind === 'string' ? input.kind : '').trim().toLowerCase();
    if (!KINDS.includes(kind)) throw badRequest('kind must be video or short');
    return { kind };
}

async function check(db, user) {
    const cfg = limitsConfig();
    if (!cfg.enabled) return refusal('not_needed', 'There is no daily publish limit right now');
    const reason = await exemptionOf(db, user, cfg, { warmup: false });
    if (reason) return refusal('not_needed', 'This account has no daily publish limit');
    return null;
}

async function grant(db, { spendId, user, kind }, now) {
    const coll = await grants(db);
    if (await spent(coll, spendId)) return { already: true };
    const why = await check(db, user);
    if (why) return why;
    const endsAt = new Date(now + SLOT_MS);
    const r = await insertSpend(coll, {
        owner: user, kind, spendId, startsAt: new Date(now), endsAt, createdAt: new Date(now),
    });
    if (r !== 'inserted') return { already: true };
    return { kind, endsAt: endsAt.toISOString() };
}

/** A fast spend that failed on chain: the slot goes again. */
async function revoke(db, { spendId }) {
    await db.collection(SLOT_GRANTS).deleteOne({ spendId });
}

module.exports = { parse, check, grant, revoke, SLOT_MS };
