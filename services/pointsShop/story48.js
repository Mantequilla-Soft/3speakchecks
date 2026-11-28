/**
 * story48: a live Story stays up for 48 hours from its post time instead of 24.
 * Sets `story_ttl_hours: 48` and moves `story_expires_at` on the embed-video row;
 * every reader (the Stories row, the feeds, the player's placeholder) follows
 * story_expires_at, and POST /stories/register keeps a stored story_ttl_hours.
 *
 * Ledger: story_extensions { spendId, user, owner, permlink, at }.
 * Refused: not_a_live_story (not the user's, not a Story, or expired already),
 * already_extended.
 */
const { HOUR_MS, name, permlinkOf, badRequest, refusal, ensureIndexes, insertSpend, spent } = require('./common');

const COLL = 'story_extensions';
const TTL_HOURS = 48;

const ledger = async (db) => {
    const coll = db.collection(COLL);
    await ensureIndexes(coll, [[{ spendId: 1 }, { unique: true }], [{ user: 1 }]]);
    return coll;
};

function parse(input) {
    const author = name(input.author);
    const permlink = permlinkOf(input.permlink);
    if (!author || !permlink) throw badRequest('author and permlink are required');
    return { author, permlink };
}

/** The Story by its Hive permlink or its asset id, as POST /stories/keep finds it. */
const findStory = (db, author, permlink) => db.collection('embed-video').findOne(
    { owner: author, $or: [{ hive_permlink: permlink }, { permlink }] },
    { projection: { owner: 1, permlink: 1, story: 1, story_posted_at: 1, story_expires_at: 1, story_ttl_hours: 1 } },
);

async function verdict(db, user, { author, permlink }, now) {
    if (author !== user) return { why: refusal('not_a_live_story', 'Only the author can keep their Story up longer') };
    const doc = await findStory(db, author, permlink);
    const live = doc && doc.story === true && doc.story_posted_at
        && doc.story_expires_at && new Date(doc.story_expires_at).getTime() > now;
    if (!live) return { why: refusal('not_a_live_story', 'That is not a live Story of yours') };
    if (Number(doc.story_ttl_hours) >= TTL_HOURS) return { why: refusal('already_extended', 'That Story is up for 48 hours already') };
    return { doc };
}

const check = async (db, user, fields, now) => (await verdict(db, user, fields, now)).why || null;

async function grant(db, { spendId, user, author, permlink }, now) {
    const coll = await ledger(db);
    if (await spent(coll, spendId)) return { already: true };
    const { why, doc } = await verdict(db, user, { author, permlink }, now);
    if (why) return why;

    if (await insertSpend(coll, { spendId, user, owner: doc.owner, permlink: doc.permlink, at: new Date(now) }) !== 'inserted') {
        return { already: true };
    }
    const expiresAt = new Date(new Date(doc.story_posted_at).getTime() + TTL_HOURS * HOUR_MS);
    let r;
    try {
        // Conditional, so two different spends racing on one Story extend it once.
        r = await db.collection('embed-video').updateOne(
            { _id: doc._id, story: true, story_ttl_hours: { $not: { $gte: TTL_HOURS } } },
            { $set: { story_ttl_hours: TTL_HOURS, story_expires_at: expiresAt } },
        );
    } catch (err) {
        await coll.deleteOne({ spendId }).catch(() => {});
        throw err;
    }
    if (!r.matchedCount) {
        await coll.deleteOne({ spendId });
        return refusal('already_extended', 'That Story is up for 48 hours already');
    }
    require('../../routes/stories').storiesChanged();
    return { expiresAt: expiresAt.toISOString() };
}

module.exports = { parse, check, grant, TTL_HOURS };
