/**
 * The weekly quests that count something other than award rows
 * (services/points/quests.js): reads only, nothing is stored.
 *
 *   comment  comments the account wrote in the week (top level or replies) under
 *            someone else's published 3Speak upload (video, Short, story, audio),
 *            from HAF SQL
 *   hype     3Speak hypes (the `reshares` collection) of someone else's post
 *   audio    the account's own audio uploads published in the week (embed-audio)
 *
 * Each counter is (user, since, until) -> a number, `since`/`until` ms. Kept out
 * of quests.js, which must not load the database layer (its live-watching
 * minutes never touch Mongo); tests swap these with setQuestCounters there.
 */
const { getDb } = require('../../utils/db');
const hafsql = require('../../utils/hafsql');

// More than any quest's target: a count is only compared with it.
const ROW_LIMIT = 200;
// Comments are read from all of Hive and only then matched to 3Speak uploads, so
// someone busy elsewhere needs more rows before their 3Speak ones show up.
const COMMENT_ROW_LIMIT = 1000;

const lc = (s) => String(s || '').toLowerCase();

async function comment(user, since, until) {
    const db = getDb();
    if (!db) return 0;
    const rows = await hafsql.query(
        `select root_author, root_permlink from hafsql.comments
          where author = $1 and parent_author <> '' and root_author <> $1 and deleted = false
            and created >= $2 and created < $3
          order by created limit $4`,
        [user, new Date(since).toISOString(), new Date(until).toISOString(), COMMENT_ROW_LIMIT],
    );
    if (!rows.length) return 0;
    const posts = [...new Map(rows.map((r) => [`${r.root_author}/${r.root_permlink}`, { author: r.root_author, permlink: r.root_permlink }])).values()];
    // Loaded here: the finders load a lot this file never needs otherwise.
    const ours = await require('../pointsAwards/content').publishedUploads(db, posts);
    return rows.filter((r) => ours.has(`${r.root_author}/${r.root_permlink}`)).length;
}

async function hype(user, since, until) {
    const db = getDb();
    if (!db) return 0;
    const rows = await db.collection('reshares')
        .find({ username: user, reshared_at: { $gte: new Date(since), $lt: new Date(until) } }, { projection: { _id: 0, author: 1 } })
        .limit(ROW_LIMIT)
        .toArray();
    return rows.filter((r) => lc(r.author) && lc(r.author) !== user).length;
}

async function audio(user, since, until) {
    const db = getDb();
    if (!db) return 0;
    return db.collection('embed-audio').countDocuments({
        owner: user, status: 'published', post_permlink: { $type: 'string' },
        createdAt: { $gte: new Date(since), $lt: new Date(until) },
    }, { limit: ROW_LIMIT });
}

module.exports = { comment, hype, audio };
