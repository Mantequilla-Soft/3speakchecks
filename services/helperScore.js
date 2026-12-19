/**
 * Helper score background job: who helped which OTHER creators in the last
 * HELPER_WINDOW_DAYS, scored per helper into `creator-pushers` (one row per account,
 * _id = Hive name). The feeds read that collection through utils/helperBoost.js.
 *
 * Where each kind of help comes from:
 *   comments  Hive: the top-level replies under every 3Speak video, Short and audio
 *             post of the window (condenser get_content_replies, 20 per batch).
 *             Only comments WRITTEN ON 3SPEAK (json_metadata.app names 3Speak, owner
 *             2026-12-19), in the window, long enough (utils/helperScore.js) and not
 *             a text the same person already posted elsewhere.
 *   remixes   `derived-content` (the "made from this" index): any derived post whose
 *             source belongs to someone else.
 *   boosts    `supports` (boosts and tips, verified on chain) and
 *             `promotion_payments` (paid promotions: `from` for HBD, `user` for points).
 *   tags      `viewer-tags`.
 * Accounts on the global comment mutelist (bots) never earn a score.
 *
 * In-process like services/commentCounts.js: the work is Hive network I/O and a few
 * small Mongo reads, it yields on every await and never blocks feed serving.
 *
 * Safety: when more than half the Hive batches fail, nothing is written (a Hive outage
 * must not wipe everyone's comment credit). Rows not refreshed by a good run are
 * removed, so a helper who stopped helping drops back to no lift.
 */
const { getDb } = require('../utils/db');
const { hiveRpcBatch, isNative3SpeakComment } = require('../utils/hive');
const { getMutedSet } = require('../utils/commentMutes');
const { createCollector } = require('../utils/helperScore');
const helperBoost = require('../utils/helperBoost');
const {
  HELPER_SYNC_ENABLED, HELPER_SYNC_INTERVAL_MIN, HELPER_WINDOW_DAYS, HELPER_MAX_POSTS,
  ENABLE_MONGO_WRITES,
} = require('../utils/config');

const COLLECTION = 'creator-pushers';
const DAY = 24 * 60 * 60 * 1000;
const BATCH = 20;
const lc = (s) => String(s || '').trim().toLowerCase();
// Hive dates come without a zone and are UTC.
const hiveTime = (s) => {
  const t = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s || '') ? s : `${s}Z`);
  return Number.isNaN(t) ? 0 : t;
};

let running = false;

/** Every 3Speak video, Short and audio post of the window, deduped by Hive key. */
async function windowPosts(db, since) {
  const [legacy, embed, audio] = await Promise.all([
    db.collection('videos').find(
      { status: 'published', publishFailed: { $ne: true }, created: { $gte: since } },
      { projection: { owner: 1, author: 1, permlink: 1 } },
    ).toArray(),
    db.collection('embed-video').find(
      {
        status: 'published', listed_on_3speak: true, createdAt: { $gte: since },
        hive_author: { $ne: null }, hive_permlink: { $ne: null },
      },
      { projection: { hive_author: 1, hive_permlink: 1 } },
    ).toArray(),
    db.collection('embed-audio').find(
      { status: 'published', post_permlink: { $nin: [null, ''] }, createdAt: { $gte: since } },
      { projection: { owner: 1, post_permlink: 1 } },
    ).toArray(),
  ]);
  const posts = new Map();
  const put = (author, permlink) => {
    const a = lc(author);
    if (a && permlink) posts.set(`${a}/${permlink}`, { author: a, permlink });
  };
  for (const v of legacy) put(v.author || v.owner, v.permlink);
  for (const e of embed) put(e.hive_author, e.hive_permlink);
  for (const a of audio) put(a.owner, a.post_permlink);
  return [...posts.values()];
}

/** Long comments: feeds the collector, returns how the Hive batches went. */
async function collectComments(collector, posts, sinceMs) {
  let ok = 0;
  let failed = 0;
  let replies = 0;
  let native = 0;
  for (let i = 0; i < posts.length; i += BATCH) {
    const batch = posts.slice(i, i + BATCH);
    let arr = null;
    try {
      arr = await hiveRpcBatch(batch.map((p, idx) => ({
        jsonrpc: '2.0', id: i + idx, method: 'condenser_api.get_content_replies', params: [p.author, p.permlink],
      })));
    } catch (_) { arr = null; }
    if (!Array.isArray(arr) || !arr.length) { failed += 1; continue; }
    ok += 1;
    for (const r of arr) {
      if (!r || !Array.isArray(r.result)) continue;
      const post = batch[Number(r.id) - i];
      if (!post) continue;
      for (const rep of r.result) {
        if (!rep || hiveTime(rep.created) < sinceMs) continue;
        replies += 1;
        // Only comments written on 3Speak itself count (owner 2026-12-19).
        if (!isNative3SpeakComment(rep)) continue;
        native += 1;
        collector.add('comments', rep.author, post.author, rep.body);
      }
    }
  }
  return { ok, failed, replies, native };
}

/** Remixes, boosts and tags: all already in Mongo. */
async function collectMongo(collector, db, since) {
  const [derived, supports, promos, tags] = await Promise.all([
    db.collection('derived-content').find(
      { created: { $gte: since } }, { projection: { author: 1, source_author: 1 } },
    ).toArray(),
    db.collection('supports').find(
      { tippedAt: { $gte: since } }, { projection: { tipper: 1, author: 1 } },
    ).toArray(),
    db.collection('promotion_payments').find(
      { processedAt: { $gte: since } }, { projection: { from: 1, user: 1, author: 1 } },
    ).toArray(),
    db.collection('viewer-tags').find(
      { createdAt: { $gte: since } }, { projection: { voter: 1, author: 1 } },
    ).toArray(),
  ]);
  for (const d of derived) collector.add('remixes', d.author, d.source_author);
  for (const s of supports) collector.add('boosts', s.tipper, s.author);
  for (const p of promos) collector.add('boosts', p.from || p.user, p.author);
  for (const t of tags) collector.add('tags', t.voter, t.author);
  return { derived: derived.length, supports: supports.length, promos: promos.length, tags: tags.length };
}

/**
 * One run. `dryRun` computes and returns the rows without writing anything.
 * @returns {Promise<object>} run stats (+ `rows` on a dry run)
 */
async function syncHelperScores({ dryRun = false, now = Date.now() } = {}) {
  if (running) return { skipped: 'already-running' };
  running = true;
  const runAt = new Date(now);
  const since = new Date(now - HELPER_WINDOW_DAYS * DAY);
  try {
    const db = getDb();
    const muted = await getMutedSet(db);
    const collector = createCollector({ exclude: muted });

    let posts = await windowPosts(db, since);
    let capped = 0;
    if (posts.length > HELPER_MAX_POSTS) { capped = posts.length - HELPER_MAX_POSTS; posts = posts.slice(0, HELPER_MAX_POSTS); }
    const hive = await collectComments(collector, posts, since.getTime());
    const mongo = await collectMongo(collector, db, since);
    const rows = collector.rows();
    const stats = {
      posts: posts.length, capped, hive, mongo, helpers: rows.length,
      lifted: rows.filter((r) => r.lift > 0).length, ms: Date.now() - now,
    };
    if (dryRun) return { ...stats, rows };

    const batches = hive.ok + hive.failed;
    if (batches && hive.failed / batches > 0.5) return { ...stats, skipped: 'hive-unreliable' };
    if (!ENABLE_MONGO_WRITES) return { ...stats, skipped: 'writes-disabled' };

    const coll = db.collection(COLLECTION);
    const ops = rows.map((r) => ({
      updateOne: {
        filter: { _id: r.helper },
        update: { $set: {
          comments: r.comments, remixes: r.remixes, boosts: r.boosts, tags: r.tags,
          helped: r.helped, raw: r.raw, lift: r.lift, percent: r.percent,
          window_days: HELPER_WINDOW_DAYS, updatedAt: runAt,
        } },
        upsert: true,
      },
    }));
    for (let i = 0; i < ops.length; i += 1000) {
      await coll.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
    }
    // Helpers with no help left in the window drop back to no lift.
    const del = await coll.deleteMany({ updatedAt: { $lt: runAt } });
    helperBoost.invalidate();
    return { ...stats, written: ops.length, removed: del.deletedCount || 0 };
  } catch (err) {
    console.error('[helperScore] sync failed:', err && err.message);
    return { error: String((err && err.message) || err) };
  } finally {
    running = false;
  }
}

/** Kick off on boot (after the other syncs) then on an interval. Never overlaps. */
function scheduleHelperScores() {
  if (!HELPER_SYNC_ENABLED) {
    console.log('[helperScore] disabled (HELPER_SYNC_ENABLED=false)');
    return;
  }
  const runOnce = () => {
    syncHelperScores()
      .then((s) => { if (s && !s.skipped) console.log('[helperScore]', JSON.stringify(s)); else if (s) console.warn('[helperScore] skipped:', s.skipped); })
      .catch((e) => console.error('[helperScore] run error:', e && e.message));
  };
  setTimeout(runOnce, 5 * 60 * 1000);
  setInterval(runOnce, Math.max(15, HELPER_SYNC_INTERVAL_MIN) * 60 * 1000);
  console.log(`[helperScore] scheduled every ${HELPER_SYNC_INTERVAL_MIN} min (last ${HELPER_WINDOW_DAYS}d), first run in ~5 min`);
}

module.exports = { syncHelperScores, scheduleHelperScores, COLLECTION, _test: { windowPosts, collectComments, collectMongo } };
