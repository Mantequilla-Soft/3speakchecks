/**
 * premierefront: a front row seat at a premiere (services/premieres.js) that has
 * not ended, upcoming or live. One per viewer and premiere, in premiere_front_row
 * { owner, permlink, user, spendId, at }; GET /premieres/:owner/:permlink lists the
 * seats as `frontRow`. Refused: not_a_premiere, ended, already.
 */
const premieres = require('../premieres');
const { name, badRequest, refusal, spent } = require('./common');

// As routes/premieres.js: Hive permlinks of scheduled posts.
const PERMLINK_RE = /^[A-Za-z0-9_.-]{1,256}$/;

function parse(input) {
    const owner = name(input.owner);
    const permlink = typeof input.permlink === 'string' ? input.permlink.trim() : '';
    if (!owner || !PERMLINK_RE.test(permlink)) throw badRequest('owner and permlink are required');
    return { owner, permlink };
}

async function check(db, user, { owner, permlink }, now) {
    const p = await premieres.findPremiere(owner, permlink, now);
    if (!p) return refusal('not_a_premiere', 'That is not a premiere');
    if (p.state === 'ended') return refusal('ended', 'That premiere is over');
    const seat = await db.collection(premieres.FRONT_ROW_COLLECTION).findOne({ owner, permlink, user }, { projection: { _id: 1 } });
    if (seat) return refusal('already', 'You have a front row seat already');
    return null;
}

async function grant(db, { spendId, user, owner, permlink }, now) {
    const coll = db.collection(premieres.FRONT_ROW_COLLECTION);
    if (await spent(coll, spendId)) return { already: true };
    const why = await check(db, user, { owner, permlink }, now);
    if (why) return why;
    try {
        await premieres.joinFrontRow({ owner, permlink, user, spendId, at: new Date(now) });
    } catch (e) {
        if (e?.code !== 11000) throw e;
        if (await spent(coll, spendId)) return { already: true };
        return refusal('already', 'You have a front row seat already');
    }
    return { owner, permlink };
}

/** A fast spend that failed on chain: the front-row seat goes again. */
async function revoke(db, { spendId }) {
    await db.collection(premieres.FRONT_ROW_COLLECTION).deleteOne({ spendId });
}

module.exports = { parse, check, grant, revoke };
