/**
 * What a creator delivers for a content request (the `request` item in
 * services/points/shopAccount.js) has to be there. A delivered request pays the
 * creator when the asker approves it or when its review week runs out, so the
 * permlink is checked when it is given, and again before that week pays.
 *
 * Delivered means: a post of the CREATOR's, made after the request was placed,
 * found in this order:
 *   1. a 3Speak upload of theirs: a published embed-video row by its own permlink
 *      or its Hive permlink, or an embed-audio row by its own permlink or its post's;
 *   2. a top-level Hive post of theirs (condenser_api.get_content), not a comment.
 *
 * A Hive node (or the database) that cannot answer is never a yes or a no: the
 * delivery answers 503 and the creator tries again, the payout waits for the next
 * sweep. Only a real answer refuses or refunds.
 *
 * One post pays one request: shopAccount.js claims it (points-request-deliveries).
 */
const dbModule = require('../../utils/db');
const hive = require('../../utils/hive');
const { isNoSuchPost } = require('../../utils/adVideoExists');
const { ShopError } = require('./shop');

// Room for the node's clock and ours to disagree about when "after" starts.
const CLOCK_SKEW_MS = 60 * 1000;

const unavailable = () => new ShopError(503, 'unavailable', 'Hive cannot be asked right now. Try again in a minute.');

/**
 * The creator's own 3Speak upload at `permlink`: { createdAt, key } or null. `key` is
 * the upload's one name (its Hive permlink when it has one), so its own permlink and
 * its Hive permlink are the same delivery. Throws when the database fails.
 */
async function uploadOf(creator, permlink) {
    const db = dbModule.getDb();
    if (!db) return null;
    const video = await db.collection('embed-video').findOne(
        { owner: creator, status: 'published', createdAt: { $type: 'date' }, $or: [{ permlink }, { hive_permlink: permlink }] },
        { projection: { createdAt: 1, permlink: 1, hive_author: 1, hive_permlink: 1 } },
    );
    // Posted on Hive under another account: not this creator's post.
    if (video && (!video.hive_author || video.hive_author === creator)) {
        return { createdAt: video.createdAt, key: String(video.hive_permlink || video.permlink) };
    }
    const audio = await db.collection('embed-audio').findOne(
        { owner: creator, status: { $nin: ['deleted', 'failed'] }, createdAt: { $type: 'date' }, $or: [{ permlink }, { post_permlink: permlink }] },
        { projection: { createdAt: 1, permlink: 1, post_author: 1, post_permlink: 1 } },
    );
    if (audio && (!audio.post_author || audio.post_author === creator)) {
        return { createdAt: audio.createdAt, key: String(audio.post_permlink || audio.permlink) };
    }
    return null;
}

/**
 * The creator's Hive post at `permlink`: { created (ms), topLevel }, false when the
 * node answered that there is no such post, null when no node could say.
 */
async function hivePostOf(creator, permlink) {
    let res;
    try {
        res = await hive.hiveRpcBatch([{ jsonrpc: '2.0', id: 1, method: 'condenser_api.get_content', params: [creator, permlink] }]);
    } catch (_) {
        return null;
    }
    if (!Array.isArray(res) || res.length !== 1) return null;
    if (isNoSuchPost(res[0])) return false;
    const post = res[0] && !res[0].error ? res[0].result : null;
    if (!post || typeof post !== 'object') return null;
    if (String(post.author || '').toLowerCase() !== creator) return false;
    const created = Date.parse(`${String(post.created || '').replace(/Z$/, '')}Z`);
    if (!Number.isFinite(created)) return null;
    return { created, topLevel: !post.parent_author };
}

/**
 * May `creator` deliver `permlink` for a request placed at `since` (ms)? Resolves to
 * { key }, the post's one name for "one post pays one request", when yes; throws a
 * ShopError when not: 400 no_post (nothing of theirs there), 400 not_a_post (a
 * comment), 409 too_old (made before the request), 503 unavailable (Hive or the
 * database could not be asked: nothing changed, try again).
 */
async function checkDelivery({ creator, permlink, since }) {
    const from = Number(since) - CLOCK_SKEW_MS;
    const tooOld = () => new ShopError(409, 'too_old', 'That was posted before the request. Deliver something you made for it.');
    let upload;
    try { upload = await uploadOf(creator, permlink); } catch (_) { throw unavailable(); }
    if (upload) {
        if (new Date(upload.createdAt).getTime() < from) throw tooOld();
        return { key: upload.key };
    }
    const post = await hivePostOf(creator, permlink);
    if (post === null) throw unavailable();
    if (post === false) throw new ShopError(400, 'no_post', `There is no post of @${creator} at that link.`);
    if (!post.topLevel) throw new ShopError(400, 'not_a_post', 'That is a comment. Deliver a post.');
    if (post.created < from) throw tooOld();
    return { key: permlink };
}

/** Before a delivered request pays: is it still there? true, false (gone), or null (could not ask). */
async function deliveryStillThere(creator, permlink) {
    try {
        if (await uploadOf(creator, permlink)) return true;
    } catch (_) {
        return null;
    }
    const post = await hivePostOf(creator, permlink);
    return post === null ? null : !!post;
}

module.exports = { checkDelivery, deliveryStillThere, CLOCK_SKEW_MS };
