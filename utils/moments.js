/**
 * Moments: a part of a video somebody saved, with one line on why it is worth
 * watching, sorted into a named stash that others can follow.
 *
 * A moment IS a Hive comment under the video, so votes, replies and payouts are
 * Hive's own. The comment says it is one in its json_metadata:
 *
 *   parentTimestamp: 860                                  (a timed comment, as before)
 *   '3speak': { moment: { start: 860, end: 890, stash: 'Creator tips' } }
 *
 * (3speak.tv src/lib/moments.js writes it; `stashKey` must stay the same there.)
 * Nothing on chain checks json_metadata, so every value is validated here and a
 * bad one means the comment is no moment.
 *
 * Mongo `moments`, one row per comment, written only from what Hive says:
 *   { author, permlink,                       the comment
 *     source_author, source_permlink,         the video (the comment's parent)
 *     start, end, note, stash, stash_key,
 *     video: { title, thumbnail, duration, media }, nsfw,
 *     created, updated_at }
 *
 * Mongo `moment_follows`: { user, owner, stash_key, at }
 */
const { parseMeta, mediaOf, titleOf, thumbnailOf, durationOf } = require('./derivedSource');

const MOMENTS = 'moments';
const FOLLOWS = 'moment_follows';

const MIN_SECONDS = 3;
const MAX_SECONDS = 120;
const MAX_NOTE = 200;
const MAX_STASH = 40;
const MAX_VIDEO_SECONDS = 24 * 3600;

/** A stash name as shown: one line, single spaces, at most MAX_STASH characters. */
function cleanStash(name) {
  return typeof name === 'string' ? [...name.replace(/\s+/g, ' ').trim()].slice(0, MAX_STASH).join('').trim() : '';
}

/**
 * The part of a stash's address made from its name: letters and digits of any
 * language, the rest dashes ("Creator tips!" -> "creator-tips"). '' when the
 * name has neither, and then it is no name.
 */
function stashKey(name) {
  return cleanStash(name).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

const seconds = (v) => {
  const n = typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n >= 0 && n <= MAX_VIDEO_SECONDS ? Math.round(n) : null;
};

/** The one line a moment's comment says, without the "replied to 14:20" link under it. */
function noteOf(body) {
  const text = String(body || '')
    .replace(/<br\s*\/?>\s*<sup>\s*replied to[\s\S]*$/i, '')
    .replace(/<sup>\s*replied to[\s\S]*$/i, '')
    // Links and pictures keep their words, markup goes.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...text];
  return chars.length > MAX_NOTE ? `${chars.slice(0, MAX_NOTE - 1).join('').trimEnd()}…` : text;
}

/** What `post` (a get_content result) saved: { start, end, note, stash, stash_key }, or null. */
function momentOf(post) {
  if (!post || !post.parent_author || !post.parent_permlink) return null;
  const block = parseMeta(post.json_metadata)['3speak']?.moment;
  if (!block || typeof block !== 'object') return null;
  const start = seconds(block.start);
  const end = seconds(block.end);
  if (start === null || end === null) return null;
  if (end - start < MIN_SECONDS || end - start > MAX_SECONDS) return null;
  const stash = cleanStash(block.stash);
  const key = stashKey(stash);
  if (!key) return null;
  return { start, end, note: noteOf(post.body), stash, stash_key: key };
}

const hiveDate = (s) => {
  const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(s || '') ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? new Date() : d;
};

const lower = (s) => String(s || '').toLowerCase();

/**
 * Our own record of the video in a post, or null. About one video in eight was
 * posted from another app (Ecency, Skatehive, ...) or edited there, and its post
 * says nothing about being a video; many say no length either.
 */
async function videoRecord(db, author, permlink) {
  const a = lower(author);
  const embed = await db.collection('embed-video').findOne(
    { $or: [{ hive_author: a, hive_permlink: permlink }, { owner: a, hive_permlink: permlink }], status: 'published' },
    { projection: { _id: 0, thumbnail_url: 1, duration: 1, short: 1, isNsfwContent: 1 } },
  );
  if (embed) {
    return { media: embed.short === true ? 'short' : 'video', thumbnail: embed.thumbnail_url || null, duration: Number(embed.duration) || null, nsfw: embed.isNsfwContent === true };
  }
  const legacy = await db.collection('videos').findOne(
    { owner: a, permlink, status: 'published' },
    { projection: { _id: 0, thumbnail: 1, duration: 1, isNsfwContent: 1 } },
  );
  return legacy && { media: 'video', thumbnail: legacy.thumbnail || null, duration: Number(legacy.duration) || null, nsfw: legacy.isNsfwContent === true };
}

/**
 * The row for a moment's comment and the video it is under (`record`: our own
 * videoRecord of it, or null), or null when the parent is not a video on 3Speak
 * or the part lies outside it.
 */
function momentRow(post, source, record = null) {
  const moment = momentOf(post);
  if (!moment || !source || !source.author) return null;
  const said = mediaOf(source);
  const media = said === 'post' && record ? record.media : said;
  if (media !== 'video' && media !== 'short') return null;
  const duration = durationOf(source) || (record && record.duration) || null;
  // A second of slack: the file and the metadata round differently.
  if (duration && moment.end > duration + 1) return null;
  const tags = parseMeta(source.json_metadata).tags;
  return {
    author: lower(post.author),
    permlink: post.permlink,
    source_author: lower(source.author),
    source_permlink: source.permlink,
    ...moment,
    video: { title: titleOf(source), thumbnail: thumbnailOf(source) || (record && record.thumbnail) || null, duration, media },
    nsfw: (Array.isArray(tags) && tags.some((t) => lower(t) === 'nsfw')) || !!(record && record.nsfw),
    created: hiveDate(post.created),
  };
}

let indexed = false;
async function ensureIndexes(db) {
  if (indexed) return;
  indexed = true;
  try {
    await db.collection(MOMENTS).createIndex({ author: 1, permlink: 1 }, { unique: true, name: 'moment_post' });
    await db.collection(MOMENTS).createIndex({ author: 1, stash_key: 1, created: -1 }, { name: 'moment_stash' });
    await db.collection(MOMENTS).createIndex({ source_author: 1, created: -1 }, { name: 'moment_source' });
    await db.collection(MOMENTS).createIndex({ created: -1 }, { name: 'moment_created' });
    await db.collection(FOLLOWS).createIndex({ user: 1, owner: 1, stash_key: 1 }, { unique: true, name: 'moment_follow' });
    await db.collection(FOLLOWS).createIndex({ owner: 1, stash_key: 1 }, { name: 'moment_followed' });
  } catch (err) {
    indexed = false;
    console.error('[moments] index setup failed:', err && err.message);
  }
}

module.exports = {
  MOMENTS, FOLLOWS, MIN_SECONDS, MAX_SECONDS, MAX_NOTE, MAX_STASH,
  cleanStash, stashKey, noteOf, momentOf, momentRow, videoRecord, ensureIndexes,
  _resetIndexed: () => { indexed = false; },
};
