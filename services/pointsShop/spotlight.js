/**
 * spotlight: the home page spotlight for one ISO week (Monday 00:00 UTC to the
 * next Monday), won in the points server's auction and sent here by the winner's
 * spend. One row per week in home_spotlight { week (unique), author, permlink,
 * owner, user, bid, spendId, at }; author/permlink are the Hive post, whichever
 * name the request used. GET /feeds/spotlight (routes/spotlight.js) shows the
 * current week's.
 *
 * Any video a promotion could be sold for (utils/promoted.js ineligibleReason),
 * not only the user's own. Refused: ineligible (with `reason`), week_taken.
 */
const { promotionEligibility } = require('../../utils/promoted');
const { DAY_MS, name, permlinkOf, badRequest, refusal, ensureIndexes, insertSpend, spent } = require('./common');

const COLL = 'home_spotlight';
const WEEK_RE = /^(\d{4})-W(\d{2})$/;
// How far ahead a week may be booked.
const MAX_WEEKS_AHEAD = 8;

/** The ISO week id ('2026-W49') of a time. */
function isoWeekOf(t) {
    const d = new Date(t);
    const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dow = day.getUTCDay() || 7; // Monday 1 .. Sunday 7
    day.setUTCDate(day.getUTCDate() + 4 - dow); // the Thursday decides the year
    const year = day.getUTCFullYear();
    const week = Math.ceil(((day.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
    return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Monday 00:00 UTC of an ISO week id, in ms, or null for something that is not one. */
function isoWeekStart(id) {
    const m = WEEK_RE.exec(String(id || ''));
    if (!m) return null;
    const year = Number(m[1]);
    const week = Number(m[2]);
    const jan4 = Date.UTC(year, 0, 4);
    const monday1 = jan4 - ((new Date(jan4).getUTCDay() || 7) - 1) * DAY_MS;
    const start = monday1 + (week - 1) * 7 * DAY_MS;
    return week >= 1 && isoWeekOf(start) === id ? start : null; // W53 only in years that have one
}

const weekEndIso = (id) => new Date(isoWeekStart(id) + 7 * DAY_MS).toISOString();

const spotlights = async (db) => {
    const coll = db.collection(COLL);
    await ensureIndexes(coll, [
        [{ spendId: 1 }, { unique: true }],
        [{ week: 1 }, { unique: true }],
        [{ user: 1 }],
    ]);
    return coll;
};

function parse(input, now) {
    const author = name(input.author);
    const permlink = permlinkOf(input.permlink);
    const week = (typeof input.week === 'string' ? input.week : '').trim();
    const bid = typeof input.bid === 'string' && input.bid.trim() ? Number(input.bid) : input.bid;
    if (!author || !permlink) throw badRequest('author and permlink are required');
    const start = isoWeekStart(week);
    const current = isoWeekStart(isoWeekOf(now));
    if (start === null || start < current || start > current + MAX_WEEKS_AHEAD * 7 * DAY_MS) {
        throw badRequest(`week must be this ISO week or one of the next ${MAX_WEEKS_AHEAD} (2026-W49)`);
    }
    if (typeof bid !== 'number' || !Number.isFinite(bid) || bid < 0) throw badRequest('bid must be a number of points');
    return { author, permlink, week, bid };
}

async function verdict(db, { author, permlink, week }) {
    const { embedDoc, reason } = await promotionEligibility(db, author, permlink);
    if (reason) return { why: refusal('ineligible', 'That video can not be in the spotlight', { reason }) };
    if (await db.collection(COLL).findOne({ week }, { projection: { _id: 1 } })) {
        return { why: refusal('week_taken', 'That week has its spotlight already') };
    }
    return { embedDoc };
}

const check = async (db, _user, fields) => (await verdict(db, fields)).why || null;

async function grant(db, { spendId, user, author, permlink, week, bid }, now) {
    const coll = await spotlights(db);
    if (await spent(coll, spendId)) return { already: true };
    const { why, embedDoc } = await verdict(db, { author, permlink, week });
    if (why) return why;
    const r = await insertSpend(coll, {
        week, author: embedDoc.hive_author, permlink: embedDoc.hive_permlink, owner: embedDoc.owner,
        user, bid, spendId, at: new Date(now),
    });
    if (r === 'already') return { already: true };
    if (r === 'conflict') return refusal('week_taken', 'That week has its spotlight already');
    return { week, until: weekEndIso(week) };
}

module.exports = { parse, check, grant, isoWeekOf, isoWeekStart, weekEndIso, COLL };
