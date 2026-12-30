const { getDb } = require('../utils/db');
const { durationFromManifest, UNKNOWN_DURATION } = require('../utils/videoDuration');
const {
    ENABLE_MONGO_WRITES,
    DURATION_SYNC_BATCH,
    DURATION_SYNC_CONCURRENCY,
    DURATION_SYNC_RECHECK_DAYS,
    DURATION_SYNC_FRESH_RECHECK_MIN,
    DURATION_SYNC_FRESH_DAYS,
} = require('../utils/config');

// embed-video.duration is client-supplied at upload and never measured on our side
// — see utils/videoDuration.js for the full picture. Apps that omit it leave the
// field null forever, which is roughly a quarter of the published library.
//
// This worker repairs the ONGOING half of that: a video published without a length
// gets one within a few minutes, from its own manifest. The historical backlog is
// drained separately by scripts/backfill-null-durations.js — this worker would get
// there too, just over days rather than an evening.
//
// The real fix belongs upstream, in the encoder: it produces the manifest, so it
// already knows the answer at the moment it publishes. Until that lands, this is
// the stopgap.
//
// It never overwrites a duration that is already set, with one exception: a length a
// viewer's player filled in (`durationSource: 'player'`, the player's POST
// /api/duration). That is only what one browser said, and a player that asks too early
// reads the first buffered seconds: a stream of 1:49:17 was saved as 6 s, minutes
// before this worker came by. Those are measured like a missing one, once.
const NOT_MEASURED = [...UNKNOWN_DURATION, { durationSource: 'player' }];

/** Small pooled map — the IPFS gateway is the constraint, not us. */
async function pooled(items, limit, fn) {
    const out = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]);
        }
    }));
    return out;
}

async function syncDurations() {
    const db = getDb();
    const ev = db.collection('embed-video');
    const now = Date.now();

    // A video whose manifest we cannot read would otherwise be re-fetched every run
    // forever, so every doc we look at gets stamped and then skipped for a while.
    // Recently-published docs retry on a short cadence — a manifest can be moments
    // from being reachable — while older ones get only an occasional recheck.
    const freshCutoff = new Date(now - DURATION_SYNC_FRESH_DAYS * 24 * 60 * 60 * 1000);
    const retryFresh = new Date(now - DURATION_SYNC_FRESH_RECHECK_MIN * 60 * 1000);
    const retryOld = new Date(now - DURATION_SYNC_RECHECK_DAYS * 24 * 60 * 60 * 1000);

    const docs = await ev.find({
        status: 'published',
        manifest_cid: { $nin: [null, ''] },
        $and: [
            { $or: NOT_MEASURED },
            {
                $or: [
                    { duration_sync_checked_at: { $exists: false } },
                    { createdAt: { $gte: freshCutoff }, duration_sync_checked_at: { $lt: retryFresh } },
                    { createdAt: { $lt: freshCutoff }, duration_sync_checked_at: { $lt: retryOld } },
                ],
            },
        ],
    })
        .project({ owner: 1, permlink: 1, manifest_cid: 1, storage_state: 1, s3_url: 1 })
        .sort({ createdAt: -1 })   // newest first: a just-published video gets its length soonest
        .limit(DURATION_SYNC_BATCH)
        .toArray();

    if (docs.length === 0) return { scanned: 0, updated: 0, unreadable: 0 };

    const seconds = await pooled(docs, DURATION_SYNC_CONCURRENCY,
        (d) => durationFromManifest(d.manifest_cid, d).catch(() => null));

    // Fills and misses are written separately so each modifiedCount means exactly
    // one thing — a combined bulkWrite would report the "checked" stamps as repairs.
    const fillOps = [];
    const stampOps = [];
    docs.forEach((d, i) => {
        const secs = seconds[i];
        if (!secs) {
            stampOps.push({ updateOne: { filter: { _id: d._id }, update: { $set: { duration_sync_checked_at: new Date() } } } });
            return;
        }
        fillOps.push({
            updateOne: {
                // Re-assert "still not measured" at write time: a file replacement or a
                // late client write may have set a real duration since we read the doc,
                // and theirs is not ours to overwrite.
                filter: { _id: d._id, $or: NOT_MEASURED },
                update: {
                    $set: {
                        // Never 0: a sub-second clip rounded down would still read as
                        // "unknown" (UNKNOWN_DURATION) and be refetched forever.
                        duration: Math.max(1, Math.round(secs)),
                        // Provenance. The field is otherwise unaudited — anyone looking
                        // at a duration later can tell ours from the uploader's.
                        duration_source: 'manifest',
                        duration_backfilled_at: new Date(),
                        duration_sync_checked_at: new Date(),
                    },
                    // Measured now: no longer a player's word (its watch tracker reads
                    // this mark too), and no longer a candidate here.
                    $unset: { durationSource: '', durationFilledAt: '' },
                },
            },
        });
    });

    let updated = 0;
    let unreadable = 0;
    if (ENABLE_MONGO_WRITES) {
        try {
            if (fillOps.length) {
                const res = await ev.bulkWrite(fillOps, { ordered: false });
                updated += res.modifiedCount || 0;
            }
            if (stampOps.length) {
                const res = await ev.bulkWrite(stampOps, { ordered: false });
                unreadable += res.modifiedCount || 0;
            }
        } catch (err) {
            console.error('[durationSync] bulkWrite error:', err.message);
        }
    }

    // Only log when there was something to do — this runs often and an idle
    // "0 updated" line every cycle just buries the useful entries.
    if (updated || unreadable) {
        console.log(`[durationSync] ${docs.length} video(s) checked: ${updated} length(s) recovered, ${unreadable} with no readable manifest`);
    }
    return { scanned: docs.length, updated, unreadable };
}

// The legacy `videos` collection (old uploader, HiveSuite) has the same hole: ~960
// published rows with no duration, and those uploads have no embed-video row at all,
// so adServe falls back to this collection for their length. Their manifest lives in
// `video_v2` as `ipfs://<cid>/manifest.m3u8`.
//
// Run on every LEGACY_EVERY-th cycle only. The candidate query walks the
// {status, created} index across ~138k published rows once the backlog is drained,
// and legacy uploads are a trickle (~20 a month), so hourly is plenty.
const LEGACY_EVERY = 6;
const LEGACY_MANIFEST = /^ipfs:\/\/([^/]+)\/manifest\.m3u8$/;
let cycle = 0;

async function syncLegacyDurations() {
    const db = getDb();
    const v = db.collection('videos');
    const now = Date.now();
    const freshCutoff = new Date(now - DURATION_SYNC_FRESH_DAYS * 24 * 60 * 60 * 1000);
    const retryFresh = new Date(now - DURATION_SYNC_FRESH_RECHECK_MIN * 60 * 1000);
    const retryOld = new Date(now - DURATION_SYNC_RECHECK_DAYS * 24 * 60 * 60 * 1000);

    const docs = await v.find({
        status: 'published',
        video_v2: LEGACY_MANIFEST,
        $and: [
            { $or: UNKNOWN_DURATION },
            {
                $or: [
                    { duration_sync_checked_at: { $exists: false } },
                    { created: { $gte: freshCutoff }, duration_sync_checked_at: { $lt: retryFresh } },
                    { created: { $lt: freshCutoff }, duration_sync_checked_at: { $lt: retryOld } },
                ],
            },
        ],
    })
        .project({ video_v2: 1, storage_state: 1, s3_url: 1 })
        .sort({ created: -1 })
        .limit(DURATION_SYNC_BATCH)
        .toArray();

    if (docs.length === 0) return { scanned: 0, updated: 0, unreadable: 0 };

    const seconds = await pooled(docs, DURATION_SYNC_CONCURRENCY,
        (d) => durationFromManifest(String(d.video_v2).match(LEGACY_MANIFEST)[1], d).catch(() => null));

    const fillOps = [];
    const stampOps = [];
    docs.forEach((d, i) => {
        const secs = seconds[i];
        if (!secs) {
            stampOps.push({ updateOne: { filter: { _id: d._id }, update: { $set: { duration_sync_checked_at: new Date() } } } });
            return;
        }
        fillOps.push({
            updateOne: {
                filter: { _id: d._id, $or: UNKNOWN_DURATION },
                update: {
                    $set: {
                        // Unrounded, like the legacy uploader's own values (181.649705).
                        duration: secs,
                        duration_source: 'manifest',
                        duration_backfilled_at: new Date(),
                        duration_sync_checked_at: new Date(),
                    },
                },
            },
        });
    });

    let updated = 0;
    let unreadable = 0;
    if (ENABLE_MONGO_WRITES) {
        try {
            if (fillOps.length) updated += (await v.bulkWrite(fillOps, { ordered: false })).modifiedCount || 0;
            if (stampOps.length) unreadable += (await v.bulkWrite(stampOps, { ordered: false })).modifiedCount || 0;
        } catch (err) {
            console.error('[durationSync:legacy] bulkWrite error:', err.message);
        }
    }
    if (updated || unreadable) {
        console.log(`[durationSync:legacy] ${docs.length} video(s) checked: ${updated} length(s) recovered, ${unreadable} with no readable manifest`);
    }
    return { scanned: docs.length, updated, unreadable };
}

/** One scheduled cycle: embed-video every time, legacy videos every LEGACY_EVERY-th. */
async function syncAllDurations() {
    const embed = await syncDurations();
    const legacy = (cycle++ % LEGACY_EVERY === 0) ? await syncLegacyDurations() : null;
    return { embed, legacy };
}

module.exports = { syncDurations, syncLegacyDurations, syncAllDurations };
