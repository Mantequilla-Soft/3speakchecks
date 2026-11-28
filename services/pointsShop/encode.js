/**
 * encode: the user's video jumps the encoding queue. The upload service
 * (embedvideos) keeps one job per upload in `embed-jobs`, keyed by the upload's
 * owner + permlink (embed-video.owner / .permlink), status pending | encoding |
 * completed | failed, and hands out pending jobs by { priority: -1, createdAt: 1 }.
 * This sets `priority: 1` on the user's pending job.
 *
 * `author`/`permlink` may name the upload itself or its Hive post: the job is
 * looked up as { owner: author, permlink } first, then through the embed-video row
 * of the Hive post. Only the user's own (author must be the user). No job exists
 * yet while an upload is still uploading or awaiting encode.
 *
 * Ledger: encode_priority_grants { spendId, user, owner, permlink, at }.
 * Refused: not_waiting (no pending job of the user's), already (first in line).
 */
const { name, permlinkOf, badRequest, refusal, ensureIndexes, insertSpend, spent } = require('./common');

const COLL = 'encode_priority_grants';
const JOBS = 'embed-jobs';
const PENDING = 'pending';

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

/** The pending job of author/permlink (upload or Hive post), or null. */
async function pendingJob(db, author, permlink) {
    const jobs = db.collection(JOBS);
    const projection = { owner: 1, permlink: 1, priority: 1 };
    const direct = await jobs.findOne({ owner: author, permlink, status: PENDING }, { projection });
    if (direct) return direct;
    const ev = await db.collection('embed-video').findOne(
        { $or: [{ hive_author: author }, { owner: author }], hive_permlink: permlink },
        { projection: { owner: 1, permlink: 1 } },
    );
    return ev ? jobs.findOne({ owner: ev.owner, permlink: ev.permlink, status: PENDING }, { projection }) : null;
}

async function verdict(db, user, { author, permlink }) {
    const notWaiting = { why: refusal('not_waiting', 'There is no video of yours waiting to be encoded') };
    if (author !== user) return notWaiting;
    const job = await pendingJob(db, author, permlink);
    if (!job) return notWaiting;
    if (Number(job.priority) >= 1) return { why: refusal('already', 'That video is first in line already') };
    return { job };
}

const check = async (db, user, fields) => (await verdict(db, user, fields)).why || null;

async function grant(db, { spendId, user, author, permlink }, now) {
    const coll = await ledger(db);
    if (await spent(coll, spendId)) return { already: true };
    const { why, job } = await verdict(db, user, { author, permlink });
    if (why) return why;
    if (await insertSpend(coll, { spendId, user, owner: job.owner, permlink: job.permlink, at: new Date(now) }) !== 'inserted') {
        return { already: true };
    }
    let r;
    try {
        r = await db.collection(JOBS).updateOne(
            // Not first in line yet, so two spends racing on one job raise it once.
            { owner: job.owner, permlink: job.permlink, status: PENDING, priority: { $ne: 1 } },
            { $set: { priority: 1, updatedAt: new Date(now) } },
        );
    } catch (err) {
        await coll.deleteOne({ spendId }).catch(() => {});
        throw err;
    }
    if (!r.matchedCount) {
        // An encoder took it between the read and the write, or another spend won.
        await coll.deleteOne({ spendId });
        return (await verdict(db, user, { author, permlink })).why
            || refusal('not_waiting', 'That video is not waiting to be encoded any more');
    }
    return { owner: job.owner, permlink: job.permlink };
}

module.exports = { parse, check, grant };
