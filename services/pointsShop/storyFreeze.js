/**
 * storyfreeze: a UTC day without a Story counts as a Story day for the streak.
 * A row in story_streak_freezes { user, day: 'YYYY-MM-DD', spendId, at }, read by
 * the streak in routes/stories.js and by storyStreakAwards
 * (services/pointsAwards/content.js) through frozenDays().
 *
 * Rules: the day is one of the last FREEZE_LOOKBACK_DAYS days and not today (today
 * can still get a Story), the user had no Story on it and has not frozen it yet
 * (not_needed), it is not older than that (too_old), and at most
 * FREEZES_PER_MONTH days are frozen per calendar month (UTC) of the frozen day
 * (monthly_limit), so a streak skips two days a month at the most.
 */
const {
    DAY_MS, badRequest, refusal, ensureIndexes, insertSpend, spent, withLock, dayKey, dayStartMs,
} = require('./common');

const COLL = 'story_streak_freezes';
const FREEZE_LOOKBACK_DAYS = 14;
const FREEZES_PER_MONTH = 2;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const freezes = async (db) => {
    const coll = db.collection(COLL);
    await ensureIndexes(coll, [
        [{ spendId: 1 }, { unique: true }],
        [{ user: 1, day: 1 }, { unique: true }],
        [{ day: 1 }],
    ]);
    return coll;
};

function parse(input) {
    const day = (typeof input.day === 'string' ? input.day : '').trim();
    const ms = DAY_RE.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    if (!Number.isFinite(ms) || dayKey(ms) !== day) throw badRequest('day must be a date, YYYY-MM-DD (UTC)');
    return { day };
}

async function check(db, user, { day }, now) {
    const start = Date.parse(`${day}T00:00:00Z`);
    const today = dayStartMs(now);
    if (start >= today) return refusal('not_needed', 'Only a day that is over can be frozen');
    if (start < today - FREEZE_LOOKBACK_DAYS * DAY_MS) {
        return refusal('too_old', `Only the last ${FREEZE_LOOKBACK_DAYS} days can be frozen`);
    }
    const hadStory = await db.collection('embed-video').findOne(
        { owner: user, story_posted_at: { $exists: true, $gte: new Date(start), $lt: new Date(start + DAY_MS) } },
        { projection: { _id: 1 } },
    );
    if (hadStory) return refusal('not_needed', 'There is a Story on that day already');
    const coll = db.collection(COLL);
    if (await coll.findOne({ user, day }, { projection: { _id: 1 } })) {
        return refusal('not_needed', 'That day is frozen already');
    }
    const month = day.slice(0, 7);
    const used = await coll.countDocuments({ user, day: { $gte: `${month}-01`, $lte: `${month}-31` } });
    if (used >= FREEZES_PER_MONTH) {
        return refusal('monthly_limit', `At most ${FREEZES_PER_MONTH} days a month can be frozen`);
    }
    return null;
}

function grant(db, { spendId, user, day }, now) {
    // One at a time per user: the monthly count must not be read twice before a write.
    return withLock(`storyfreeze:${user}`, async () => {
        const coll = await freezes(db);
        if (await spent(coll, spendId)) return { already: true };
        const why = await check(db, user, { day }, now);
        if (why) return why;
        const r = await insertSpend(coll, { user, day, spendId, at: new Date(now) });
        if (r === 'already') return { already: true };
        if (r === 'conflict') return refusal('not_needed', 'That day is frozen already');
        require('../../routes/stories').storiesChanged();
        return { day };
    });
}

/**
 * Frozen days from `sinceMs` on: Map(user -> Set(day start ms)). `users` limits
 * it to those accounts.
 */
async function frozenDays(db, sinceMs, users = null) {
    const q = { day: { $gte: dayKey(dayStartMs(sinceMs)) } };
    if (users) q.user = { $in: users };
    const rows = await db.collection(COLL).find(q, { projection: { _id: 0, user: 1, day: 1 } }).toArray();
    const out = new Map();
    for (const r of rows) {
        if (!out.has(r.user)) out.set(r.user, new Set());
        out.get(r.user).add(Date.parse(`${r.day}T00:00:00Z`));
    }
    return out;
}

/** A fast spend that failed on chain: the day is not frozen after all. */
async function revoke(db, { spendId }) {
    await db.collection(COLL).deleteOne({ spendId });
}

module.exports = { parse, check, grant, revoke, frozenDays, FREEZE_LOOKBACK_DAYS, FREEZES_PER_MONTH };
