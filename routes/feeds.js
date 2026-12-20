const express = require('express');
const router = express.Router();
const { getDb } = require('../utils/db');
const { feedAgeMatch, recommendAgeMatch } = require('../utils/feedAge');
const { isStreamVod } = require('../utils/streamVod');
const { unavailableMatch } = require('../utils/unavailable');
const { hiddenFromFeedMatch } = require('../utils/hiddenFromFeed');
const { isNsfwAllowed, nsfwFilterTags, nsfwFilterHiveTags } = require('../utils/filters');
const { isNsfwEntry } = require('../utils/nsfwCreators');
const { hiddenListSync } = require('../utils/hiddenCreators');
const { HIDDEN_AUTHORS, TRENDING_CANDIDATE_LIMIT, TRENDING_VIEWS_WEIGHT, TRENDING_VOTES_WEIGHT, TRENDING_COMMENTS_WEIGHT, TRENDING_REWARD_WEIGHT, TRENDING_RESHARE_WEIGHT, RESHARE_WEIGHT } = require('../utils/config');
const { fetchHiveRewards, fetchLivePageData, mulberry32, getFollowingList } = require('../utils/hive');
const {
    INTEREST_MULTIPLIER, parseInterests, fetchTranscriptionTags, normalizeTags, tagsMatchInterests,
    resolveInterestTiers, interestTierForTag, interestTierMultiplier,
} = require('../utils/interests');
const { applyRetention } = require('../utils/retentionRank');
const { rankFeed, applyInterestBoost, filterForUser } = require('../utils/feedRank');
const { getUserFilters, applyUserFilters, applyUserFilterQuery, normUser } = require('../utils/userFilters');
const { NEW_FROM_FOLLOWING_DAYS } = require('../utils/config');
const { RETENTION_FOLLOW_HALFLIFE_H, INTEREST_RECENCY_TILT, INTEREST_RECENCY_DAYS } = require('../utils/config');

// Mild "favor newer" tilt for the interests feed, on top of `base`'s own freshness:
//   × (1 + TILT · max(0, 1 − ageDays/DAYS))   → new ×(1+TILT), tapering to ×1 at DAYS+.
// Undated entries get ×1 (no tilt), never a penalty.
function interestRecencyTilt(created) {
    if (!(INTEREST_RECENCY_TILT > 0) || !(INTEREST_RECENCY_DAYS > 0)) return 1;
    const t = created ? new Date(created).getTime() : NaN;
    if (!Number.isFinite(t)) return 1;
    const ageDays = Math.max(0, (Date.now() - t) / 86400000);
    return 1 + INTEREST_RECENCY_TILT * Math.max(0, 1 - ageDays / INTEREST_RECENCY_DAYS);
}
const {
    DISCOVER_INTEREST_MULTIPLIER,
    DISCOVER_INTEREST_EXACT_MULT, DISCOVER_INTEREST_SIBLING_MULT,
} = require('../utils/config');
const DISCOVER_TIER_MULTS = {
    exact: DISCOVER_INTEREST_EXACT_MULT,
    sibling: DISCOVER_INTEREST_SIBLING_MULT,
};
const {
    RELATED_TOPIC_MULT, RELATED_INTEREST_MULT, RELATED_CREATOR_MULT,
    RELATED_CREATOR_POOL, RELATED_JITTER, RELATED_PRO_OWN_MAX,
} = require('../utils/config');
const { jitter, weightedOrder, interleaveExploration, interleaveByAge, interleaveByInterest, spreadCreators, freshness, ageHours } = require('../utils/discoverScore');
const {
    DISCOVER_AGE_STRATIFY, DISCOVER_AGE_WEIGHTS, DISCOVER_INTEREST_SHARE,
    DISCOVER_FRONT_TILT, DISCOVER_FRONT_HALFLIFE_SLOTS, DISCOVER_SAMPLE_POWER,
    DISCOVER_CREATOR_MAX, DISCOVER_CREATOR_WINDOW,
} = require('../utils/config');
// Pool entries carry the HIVE author (who a viewer follows) and the asset owner.
const poolCreator = (e) => String(e.author || e.owner || '').toLowerCase();
const spreadByCreator = (list) => spreadCreators(list, DISCOVER_CREATOR_MAX, DISCOVER_CREATOR_WINDOW, poolCreator);
const { getCurationCounts, curationBoost, keyOf, EMPTY } = require('../utils/curation');
const { getCommentCounts, commentBoost, keyOf: commentKeyOf } = require('../utils/commentBoost');
const { getFollowSetForReq, applyFollowBoost } = require('../utils/followBoost');
const { getPremiumSet, getProMembers, applyPremiumBoost } = require('../utils/premiumBoost');
const { getHelperMap, applyHelperBoost } = require('../utils/helperBoost');
const { getEngagementAffinity, applyEngagementBoost } = require('../utils/engagementBoost');
const { getSuggestedCreators } = require('../utils/suggestedCreators');
const { attachTopicTags } = require('../utils/topicTag');
const { getCached } = require('../utils/feedCache');
const { getTrendingPool, getNewSources } = require('../utils/feedPools');
const { SUGGEST_MAX_LIMIT } = require('../utils/config');
const { getPool, hydrate } = require('../utils/discoverPool');
const { getInterestPool } = require('../utils/interestPool');
const { getTranscriptionTags } = require('../utils/transcriptionTags');
const { expandTag } = require('../utils/interestTags');
const { pickWinner, fetchViewerWeights } = require('../utils/effectiveTags');
const { promotedMatch, filterPromotedForUser, videoCardOf } = require('../utils/promoted');

/**
 * GET /feeds/interests — the "Interests" row / tab.
 *
 * Dedicated endpoint with its OWN stratified pool, rather than
 * /feeds/discover?interestsOnly=1 filtering the discover pool. The discover pool
 * is a ~2.7k UNIFORM sample of a ~104k tagged catalogue, so its topic mix mirrors
 * the catalogue and a single-topic filter starved the feed: `science` surfaced 29
 * of its 785 videos — one page, and paging produced nothing more.
 *
 * The interest pool samples up to INTEREST_POOL_PER_TAG per TOPIC, so every topic
 * has depth. Everything in it already carries a winning topic, so the only work
 * here is the interest match + seeded jitter, then the shared user filters.
 *
 * Query: ?page&limit&interests&currentuser&hidewatched&nsfw&seed&chrono
 */
router.get('/interests', async (req, res) => {
    try {
        const db = getDb();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 100);
        const skip = (page - 1) * limit;

        const interestSet = parseInterests(req);
        // No interests → nothing to show. The tab only makes sense with them.
        if (!interestSet.size) {
            return res.json({ success: true, feed: 'interests', page, limit, total: 0, totalPages: 0, videos: [] });
        }

        const SEED_BUCKET_MS = 5 * 60 * 1000;
        const seed = parseInt(req.query.seed) || Math.floor(Date.now() / SEED_BUCKET_MS);
        const rng = mulberry32(seed);

        const pool = await getInterestPool(db);
        if (!pool.length) {
            // Worker hasn't built it yet (fresh deploy). Empty, not an error.
            return res.json({ success: true, feed: 'interests', page, limit, total: 0, totalPages: 0, seed, videos: [] });
        }

        // A CATEGORY pick ("tech-science") keeps the category tag itself plus every
        // topic under it, same as /feeds/discover?interestsOnly=1. Topic picks stay
        // literal (no sibling topics).
        const matchSet = new Set([...interestSet].flatMap(expandTag));
        const allowNsfw = req.query.nsfw === 'true';
        const candidates = pool.filter((e) =>
            (allowNsfw || !isNsfwEntry(e)) && e.winnerTag && matchSet.has(e.winnerTag)
        );

        // `base` already carries freshness × newBoost × curationBoost × retention.
        // Every candidate matches an interest by definition, so there's no interest
        // multiplier to apply here — just a mild recency tilt, the follow boost and jitter.
        const chrono = req.query.chrono === '1' || req.query.chrono === 'true';
        const followSet = getFollowSetForReq(req);
        const affinity = await getEngagementAffinity(db, req.query.currentuser);
        const scored = candidates.map((e) => ({
            ...e,
            interest_match: true,
            discover_score: (Number(e.base) || 0) * interestRecencyTilt(e.created) * jitter(rng()),
        }));
        applyFollowBoost(scored, followSet, { scoreField: 'discover_score' });
        applyPremiumBoost(scored, getPremiumSet(db), { scoreField: 'discover_score' });
        applyHelperBoost(scored, getHelperMap(db), { scoreField: 'discover_score' });
        // Creators you replied to / reshared / saved, and the topics you do that in.
        // AFTER applyFollowBoost: a creator you both follow and engage with takes the
        // larger of the two multipliers, not their product (see engagementBoost.js).
        applyEngagementBoost(scored, affinity, { scoreField: 'discover_score' });

        if (chrono) {
            scored.sort((a, b) => new Date(b.created || 0) - new Date(a.created || 0));
        } else {
            scored.sort((a, b) => b.discover_score - a.discover_score);
        }

        // Dismissals (always) + already-watched (when hidewatched=1), then no creator
        // takes more than DISCOVER_CREATOR_MAX of any DISCOVER_CREATOR_WINDOW slots.
        const filtered = await filterForUser(db, req, scored);
        const visible = chrono ? filtered : spreadByCreator(filtered);
        const pageEntries = visible.slice(skip, skip + limit);
        const videos = await hydrate(db, pageEntries);
        videos.forEach((v) => { delete v._pool; });

        res.json({
            success: true,
            feed: 'interests',
            page,
            limit,
            seed,
            total: visible.length,
            totalPages: Math.ceil(visible.length / limit),
            interests: [...interestSet],
            videos,
        });
    } catch (error) {
        console.error('Error building interests feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * GET /feeds/new-from-following — "New from creators you follow" rail on home.
 *
 * Creators the caller follows who uploaded in the last NEW_FROM_FOLLOWING_DAYS
 * days and still have something the caller HASN'T watched, with the unwatched
 * work split into shorts vs videos so the rail can render "3 shorts / 2 videos".
 *
 * Deliberately not a video feed: it returns creators, so the answer stays small
 * (a few dozen rows) no matter how much those creators posted.
 *
 * Counting rules, and why:
 *  - "Unwatched" reads the SAME watch_history the feeds use (_id
 *    "viewer:owner:permlink"), so anything watched anywhere on 3Speak stops
 *    counting here too.
 *  - Dismissed creators/videos are dropped (utils/userFilters), like every feed.
 *  - The caller's own uploads never count.
 *  - Visibility matches the feeds exactly: shorts use `listed_on_3speak != false`,
 *    videos use `listed_on_3speak == true` — the two feeds disagree on the
 *    missing-field case, and a creator advertising "1 new video" that appears in
 *    no feed would be a dead end.
 *
 *  - `since` (ISO time, optional): only uploads after it count. The frontend's
 *    "Mark all as seen" stores the moment it was clicked and sends it, so the
 *    rail comes back with just what was posted after that. Never earlier than
 *    the `days` window; an unreadable or future value is ignored.
 *
 * Query: ?currentuser=<viewer>&days&limit&nsfw&since
 */
router.get('/new-from-following', async (req, res) => {
    try {
        const db = getDb();
        const viewer = normUser(req.query.currentuser || req.query.username);
        if (!viewer) {
            return res.status(400).json({ error: 'currentuser is required' });
        }

        const days = Math.min(Math.max(parseInt(req.query.days, 10) || NEW_FROM_FOLLOWING_DAYS, 1), 30);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);

        const followingList = await getFollowingList(viewer);
        const authors = (followingList || []).map(normUser).filter((a) => a && a !== viewer);
        if (!authors.length) {
            return res.json({ creators: [], days, total_creators: 0, total_items: 0 });
        }

        const windowStart = new Date(Date.now() - days * 86400000);
        const seenUntil = req.query.since ? new Date(String(req.query.since)) : null;
        const since = seenUntil && !Number.isNaN(seenUntil.getTime()) && seenUntil > windowStart && seenUntil <= new Date()
            ? seenUntil
            : windowStart;
        const hidden = hiddenListSync();

        // ~320 uploads platform-wide in a 7-day window, so this cap sits far above
        // anything a real following list produces. It's here so a pathological
        // window (?days=30 on a huge follow list) can't pull an unbounded set.
        const CANDIDATE_LIMIT = 1000;

        const embedCollection = db.collection('embed-video');
        const videosCollection = db.collection('videos');

        const [embedDocs, legacyDocs] = await Promise.all([
            embedCollection.find({
                owner: { $in: authors, $nin: [...HIDDEN_AUTHORS, ...hidden] },
                status: 'published',
                hive_permlink: { $ne: null },
                createdAt: { $gte: since },
                $or: [
                    { short: true, listed_on_3speak: { $ne: false } },
                    { short: false, listed_on_3speak: true },
                ],
                ...nsfwFilterHiveTags(req), ...unavailableMatch(), ...hiddenFromFeedMatch(),
            }, { projection: { owner: 1, hive_author: 1, hive_permlink: 1, short: 1, createdAt: 1 } })
                .sort({ createdAt: -1 }).limit(CANDIDATE_LIMIT).toArray(),
            videosCollection.find({
                owner: { $in: authors, $nin: [...HIDDEN_AUTHORS, ...hidden] },
                status: 'published',
                created: { $gte: since },
                ...nsfwFilterTags(req), ...unavailableMatch(), ...hiddenFromFeedMatch(),
            }, { projection: { owner: 1, author: 1, permlink: 1, created: 1 } })
                .sort({ created: -1 }).limit(CANDIDATE_LIMIT).toArray(),
        ]);

        // One shape for both collections. `owner` (not hive_author) is the key the
        // feeds and the shorts player write into watch_history, so grouping and the
        // seen-check both use it.
        const items = [];
        const seenKeys = new Set();
        const push = (owner, permlink, isShort, created) => {
            const o = normUser(owner);
            if (!o || !permlink) return;
            const key = `${o}/${permlink}`;
            if (seenKeys.has(key)) return;      // an embed doc can also exist as a legacy doc
            seenKeys.add(key);
            items.push({ owner: o, permlink, short: !!isShort, created: created || null });
        };
        for (const d of legacyDocs) push(d.owner || d.author, d.permlink, false, d.created);
        for (const d of embedDocs) push(d.owner || d.hive_author, d.hive_permlink, d.short, d.createdAt);

        // Dismissed creators / videos, same as every feed.
        const filters = await getUserFilters(db, viewer);
        let fresh = applyUserFilters(items, filters, (v) => ({ owner: v.owner, permlink: v.permlink }));

        // Already watched → not new to this viewer. Unconditional: unlike the feeds'
        // optional "hide watched", what's left over IS the point of this rail.
        if (fresh.length) {
            const ids = fresh.map((v) => `${viewer}:${v.owner}:${v.permlink}`);
            const watched = await db.collection('watch_history')
                .find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray();
            const seen = new Set(watched.map((w) => w._id));
            fresh = fresh.filter((v) => !seen.has(`${viewer}:${v.owner}:${v.permlink}`));
        }

        const byCreator = new Map();
        for (const v of fresh) {
            let row = byCreator.get(v.owner);
            if (!row) {
                row = { username: v.owner, shorts: 0, videos: 0, total: 0, latest_at: null };
                byCreator.set(v.owner, row);
            }
            if (v.short) row.shorts++; else row.videos++;
            row.total++;
            const t = v.created ? new Date(v.created) : null;
            if (t && !Number.isNaN(t.getTime()) && (!row.latest_at || t > row.latest_at)) row.latest_at = t;
        }

        // Newest activity first — the rail reads as "who just posted", not a ranking.
        const creators = [...byCreator.values()]
            .sort((a, b) => (b.latest_at?.getTime() || 0) - (a.latest_at?.getTime() || 0) || b.total - a.total);

        return res.json({
            creators: creators.slice(0, limit).map((c) => ({ ...c, latest_at: c.latest_at || undefined })),
            days,
            total_creators: creators.length,
            total_items: fresh.length,
        });
    } catch (error) {
        console.error('Error building new-from-following:', error);
        return res.status(500).json({ error: 'Failed to fetch new uploads from your creators' });
    }
});

/**
 * GET /feeds/suggested-creators — the "follow these" rail for discover / interests.
 *
 * Creators who posted interest-matching videos in the last 30 days, ranked by the
 * engagement on their recent work (views + comments + reshares), excluding the
 * caller and anyone they already follow. Topic membership comes from the pre-built
 * `leaderboard-topics-v2` (robust to un-transcribed fresh uploads); the engagement is
 * aggregated from the video docs + video-comment-counts + reshares. See
 * utils/suggestedCreators.js.
 *
 * The frontend renders as many tiles as fit its row, so it just passes ?limit=X.
 * Query: ?interests&currentuser&limit
 */
router.get('/suggested-creators', async (req, res) => {
    try {
        const db = getDb();
        const interestSet = parseInterests(req);
        if (!interestSet.size) {
            return res.json({ success: true, feed: 'suggested-creators', interests: [], creators: [] });
        }
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 12, 1), SUGGEST_MAX_LIMIT);
        // `pool` + `seed` → seeded-random `limit` out of the top `pool`, so discover
        // (e.g. pool=20&seed=…) shows a different slice than the interests tab (which
        // sends neither → the deterministic top `limit`).
        const pool = Math.min(Math.max(parseInt(req.query.pool) || 0, 0), SUGGEST_MAX_LIMIT);
        const seed = req.query.seed != null ? parseInt(req.query.seed) : null;
        // Non-blocking follow set: a cold miss returns null (no follow-exclusion this
        // one request; it warms in the background), so the rail never stalls on Hive.
        const followSet = getFollowSetForReq(req);

        const creators = await getSuggestedCreators(db, {
            interests: [...interestSet],
            followSet,
            excludeUser: req.query.currentuser,
            limit, pool, seed,
        });

        res.json({
            success: true,
            feed: 'suggested-creators',
            interests: [...interestSet],
            count: creators.length,
            creators,
        });
    } catch (error) {
        console.error('Error building suggested-creators:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Discover #1 rotation. Every promotion (HBD, HIVE or points) shares the first
// Discover slot: each page load puts ONE currently promoted video first, picked
// from the request seed, so the promotions take turns at #1 about equally.
// Candidates are exactly what /feeds/promoted would show this viewer. The raw list
// is cached briefly (one Mongo query per DISCOVER_PROMO_TTL_MS, not per load) and
// re-checked against the clock, so an expired promotion never outlives its end.
const DISCOVER_PROMO_TTL_MS = 30 * 1000;
const DISCOVER_PROMO_MAX = 200;

// Sorted by key, so the pick depends on the seed only, never on Mongo order.
function loadDiscoverPromos(db, req) {
    return db.collection('embed-video').find(promotedMatch(req), {
        projection: { owner: 1, permlink: 1, hive_author: 1, hive_permlink: 1, createdAt: 1, promotedUntil: 1 },
    }).sort({ hive_author: 1, hive_permlink: 1 }).limit(DISCOVER_PROMO_MAX).toArray();
}

/** The promoted embed doc this seed puts at #1 ({ ev, n, index }), or null. */
async function pickDiscoverPromo(db, req, seed) {
    const nsfw = req.query.nsfw === 'true';
    const docs = await getCached(`discover-promos:${nsfw ? 'nsfw' : 'sfw'}`, DISCOVER_PROMO_TTL_MS,
        () => loadDiscoverPromos(db, req), []);
    const now = Date.now();
    const live = docs
        .filter((ev) => new Date(ev.promotedUntil).getTime() > now)
        .map((ev) => ({ owner: ev.owner, author: ev.hive_author, permlink: ev.hive_permlink, ev }));
    const candidates = await filterPromotedForUser(db, req, live);
    const n = candidates.length;
    if (!n) return null;
    // Mixed so consecutive seeds (the 5-minute buckets) spread over the candidates.
    const index = Math.floor(mulberry32(seed ^ 0x9e3779b9)() * n);
    return { ev: candidates[index].ev, n, index };
}

/** Does pool entry e address the embed video ev (by its asset or its Hive post)? */
function isSameVideo(e, ev) {
    return (e.owner === ev.owner && e.assetPermlink === ev.permlink)
        || (e.author === ev.hive_author && e.permlink === ev.hive_permlink);
}

/**
 * GET /feeds/discover — interest + retention driven discovery.
 *
 * Unlike trendingSorted this feed ignores votes, views and rewards entirely:
 * those signals concentrate attention on what is already popular. It ranks a
 * PRECOMPUTED pool (built hourly by services/discoverWorker.js) that unions the
 * recent window, a fresh random slice of the transcription-tagged back catalogue,
 * and anything still being watched — so old work keeps getting a shot.
 *
 *   discover_score = base(freshness × newBoost × reshareBoost × retention)
 *                    × interest × jitter
 *
 * then random picks from the lower half are interleaved into every Nth slot.
 * All randomness is seeded (?seed=, else a 5-min bucket) so pagination is stable.
 * Slot #1 goes to one promoted video (pickDiscoverPromo), `promoted: true` on its card.
 * Query: ?page&limit&interests&currentuser&nsfw&seed&debug=1
 */
router.get('/discover', async (req, res) => {
    try {
        const db = getDb();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 100);
        const skip = (page - 1) * limit;
        const debug = req.query.debug === '1';

        // Deterministic seed: explicit ?seed= wins, else a 5-minute bucket so the
        // row is stable across a refresh but does rotate over time.
        const SEED_BUCKET_MS = 5 * 60 * 1000;
        const seed = parseInt(req.query.seed) || Math.floor(Date.now() / SEED_BUCKET_MS);
        const rng = mulberry32(seed);

        const pool = await getPool(db);
        if (!pool.length) {
            // Worker hasn't produced a pool yet (fresh deploy). Empty, not an error.
            return res.json({ success: true, feed: 'discover', page, limit, total: 0, totalPages: 0, seed, videos: [] });
        }

        // NSFW is filtered here (not baked into the pool) because it's per-request.
        const allowNsfw = req.query.nsfw === 'true';
        let candidates = allowNsfw ? pool : pool.filter((e) => !isNsfwEntry(e));

        const interestSet = parseInterests(req);
        // Resolved once per request, not per video: picks split into topics vs
        // categories, plus the sibling neighbourhood both imply.
        const interestTiers = resolveInterestTiers(interestSet);

        // "Interests" feed variant: ONLY videos whose winning topic is in the
        // user's interests. The pool already mixes recent + retention-active + a
        // random slice of the back catalogue, so filtering to interest-matches
        // naturally yields interest videos re-ranked by retention with older ones
        // sprinkled in. No interests → empty (the tab only makes sense with them).
        const interestsOnly = req.query.interestsOnly === '1' || req.query.interestsOnly === 'true';
        if (interestsOnly) {
            if (!interestSet.size) {
                return res.json({ success: true, feed: 'interests', page, limit, total: 0, totalPages: 0, seed, videos: [] });
            }
            // Expanded, not literal: picking the CATEGORY "tech-science" has to keep
            // videos whose winner is `technology`/`science`/…, otherwise a category
            // pick matches only the handful of videos tagged with the bare category
            // itself (13 site-wide for tech-science) and the tab looks empty.
            candidates = candidates.filter((e) => interestTierForTag(e.winnerTag, interestTiers) !== null);
        }

        // Per-user scoring: the pool already carries freshness × newBoost ×
        // curationBoost × retention in `base`, and the winning topic in `winnerTag`
        // (viewer votes + auto tags, precomputed hourly). All that's left is the
        // WINNER-ONLY interest match, the follow boost and jitter.
        // `chrono=1` (algo-off / simple feed) bypasses all of that and just sorts
        // newest-first — for interestsOnly it stays interest-filtered but chronological.
        const chrono = req.query.chrono === '1' || req.query.chrono === 'true';
        const followSet = getFollowSetForReq(req);
        const affinity = await getEngagementAffinity(db, req.query.currentuser);
        const scored = candidates.map((e) => {
            // Tiered rather than a flat interest/not-interest split: an exact pick
            // outranks its neighbours, which outrank everything else. Pick
            // `technology` and technology leads, the rest of tech-science follows,
            // and the wider catalogue fills in behind — interests drive the feed,
            // other topics only fill.
            const tier = interestTierForTag(e.winnerTag, interestTiers);
            const score = (Number(e.base) || 0)
                * interestTierMultiplier(tier, DISCOVER_TIER_MULTS)
                * jitter(rng());
            return { ...e, interest_match: tier !== null, interest_tier: tier, discover_score: score };
        });
        // Creators you follow rank higher here too — discover is still discovery, so
        // this only tilts (×1.6, below the 2.5 interest multiplier), never filters.
        applyFollowBoost(scored, followSet, { scoreField: 'discover_score' });
        applyPremiumBoost(scored, getPremiumSet(db), { scoreField: 'discover_score' });
        applyHelperBoost(scored, getHelperMap(db), { scoreField: 'discover_score' });
        // Creators you engaged with in the last 90 days (commented / reshared / saved),
        // and the topics you engage with, rank higher. Capped below the hand-picked
        // interest multipliers, and applied AFTER the follow boost so the two don't
        // compound for the same creator — see utils/engagementBoost.js.
        applyEngagementBoost(scored, affinity, { scoreField: 'discover_score' });

        // Not a plain score sort: that put the same handful of videos on screen 1 on
        // every reload (the jitter above is too small to reorder them). A seeded
        // weighted draw keeps quality in front while each seed, i.e. each page
        // load, picks a different selection. Pagination stays stable within a seed.
        let ordered;
        if (chrono) {
            ordered = scored.sort((a, b) => new Date(b.created || 0) - new Date(a.created || 0));
        } else if (DISCOVER_SAMPLE_POWER > 0) {
            ordered = weightedOrder(scored, rng, (e) => Math.pow(e.discover_score, DISCOVER_SAMPLE_POWER));
        } else {
            ordered = scored.sort((a, b) => b.discover_score - a.discover_score);
        }

        // Drop dismissed ("not interested" / hidden creator) and — when the
        // preference is on — already-watched, BEFORE pagination so pages stay full.
        const visible = await filterForUser(db, req, ordered);

        // Compose the page to the target AGE DISTRIBUTION (skipped in chrono mode).
        // The list is already score-sorted; interleaveByAge splits it into age bands
        // and emits them at DISCOVER_AGE_WEIGHTS proportions (quality still orders
        // within each band). This REPLACES the old head+explore interleave, which
        // couldn't hit an arbitrary target because its head slots were ~100% <30d.
        // interleaveExploration is kept for the legacy path / when stratify is off.
        // The front tilt makes the upper pages fresher than that mix (see config).
        const composed = chrono
            ? visible
            : (DISCOVER_AGE_STRATIFY
                ? interleaveByAge(visible, DISCOVER_AGE_WEIGHTS, Date.now(), {
                    tilt: DISCOVER_FRONT_TILT, halfLifeSlots: DISCOVER_FRONT_HALFLIFE_SLOTS,
                })
                : interleaveExploration(visible, rng, { weightOf: (e) => e.discover_score }));

        // Then guarantee interest matches a SHARE of every prefix. The score boost
        // alone cannot do this: `base` spans ~15x, so the handful of non-matching
        // videos at the top of that range outrank a boosted median match and take
        // the first screen. Runs AFTER the age pass, and since each stream keeps
        // its incoming order, the age composition still governs within each.
        // Skipped in chrono mode (algo off) and when the viewer has no interests.
        const withInterests = (chrono || !interestTiers.any)
            ? composed
            : interleaveByInterest(composed, DISCOVER_INTEREST_SHARE, (e) => e.interest_match);

        // Last: no creator takes more than DISCOVER_CREATOR_MAX of any
        // DISCOVER_CREATOR_WINDOW slots, so one busy uploader can't fill screen 1.
        // Nothing is dropped, the extras move a few slots down. Skipped in chrono mode.
        let finalEntries = chrono ? withInterests : spreadByCreator(withInterests);

        // Discover #1: one promoted video (seeded pick) goes first and leaves the
        // ranked list on EVERY page, so page 1 = [promo, first limit-1 ranked] and
        // page 2 carries on without a gap or a repeat. Not on the Interests variant.
        // Its own pool entry when it is pooled (debug=1 keeps its scores), else a
        // minimal one that hydrate() turns into the same card as any other video.
        let promo = null;
        if (!interestsOnly) {
            const pick = await pickDiscoverPromo(db, req, seed);
            if (pick) {
                const { ev } = pick;
                const pooled = finalEntries.find((e) => isSameVideo(e, ev));
                const entry = {
                    ...(pooled || {
                        source: 'embed', src: 'promoted', created: ev.createdAt,
                        owner: ev.owner, assetPermlink: ev.permlink,
                        author: ev.hive_author, permlink: ev.hive_permlink,
                    }),
                    promotedUntil: ev.promotedUntil,
                };
                finalEntries = [entry, ...finalEntries.filter((e) => !isSameVideo(e, ev))];
                promo = { entry, n: pick.n, index: pick.index };
            }
        }

        const total = finalEntries.length;
        const pageEntries = finalEntries.slice(skip, skip + limit);

        // Only the page slice is hydrated into full video docs.
        const videos = await hydrate(db, pageEntries);

        videos.forEach((v) => {
            const p = v._pool || {};
            delete v._pool;
            if (promo && p === promo.entry) {
                v.promoted = true;
                v.promotedUntil = p.promotedUntil;
            }
            if (debug) {
                v.discover_score = Math.round(p.discover_score * 100000) / 100000;
                v.base = p.base;
                v.freshness = p.freshness;
                v.new_boost = p.newBoost;
                v.recency_boost = p.recencyBoost;
                v.curation_boost = p.curationBoost;
                v.reshares = p.reshares;
                v.saves = p.saves;
                v.viewer_tags = p.viewerTags;
                v.comment_boost = p.commentBoost;
                v.comments = p.comments;
                v.native_comments = p.native3Speak;
                v.commenters = p.commenters;
                v.follow_match = !!p.follow_match;
                v.engagement_match = !!p.engagement_match;
                v.engagement_boost = p.engagement_boost;
                v.helper_lift = p.helper_lift || 0;
                v.retention_mult = p.retentionMult;
                v.retention_relq = p.relQ;
                v.retention_viewers = p.retentionViewers;
                v.interest_match = p.interest_match;
                v.winnerTag = p.winnerTag;
                v.pool_src = p.src;
                v.age_hours = p.created ? Math.round(((Date.now() - new Date(p.created).getTime()) / 3600000) * 10) / 10 : null;
            }
        });

        res.json({
            success: true,
            feed: interestsOnly ? 'interests' : 'discover',
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
            seed,           // pass back so the client can pin it across pages
            poolSize: pool.length,
            ...(debug && promo ? { promoted_pick: { n: promo.n, index: promo.index } } : {}),
            videos
        });
    } catch (error) {
        console.error('Error fetching discover feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * GET /feeds/related/:author/:permlink — sidebar recommendations for a watch page.
 *
 * Biased, in this order of pull:
 *   - same TOPIC as the current video (its winner tag)         × RELATED_TOPIC_MULT
 *   - the user's INTERESTS (candidate's winner ∈ ?interests=)  × RELATED_INTEREST_MULT
 *   - same CREATOR (newest first — recency is already in base) × RELATED_CREATOR_MULT
 * The multipliers STACK, so "same topic AND same creator" naturally ranks highest,
 * and when the current topic isn't in the user's interests, interest-matching
 * videos still get pulled in (sprinkled) via the interest multiplier.
 *
 * Pro perk: when the video's author is Pro, up to RELATED_PRO_OWN_MAX (8) of
 * their OTHER videos come first, in their score order, then the rest as usual.
 * They pass every filter the other items do (NSFW, hidden, dismissed, watched).
 * Query: ?limit&interests&currentuser&nsfw&seed
 */
router.get('/related/:author/:permlink', async (req, res) => {
    try {
        const db = getDb();
        const author = String(req.params.author || '').trim().toLowerCase().replace(/^@/, '');
        const permlink = String(req.params.permlink || '').trim();
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 40);
        const allowNsfw = req.query.nsfw === 'true';
        const interestSet = parseInterests(req);
        const SEED_BUCKET_MS = 5 * 60 * 1000;
        const seed = parseInt(req.query.seed) || Math.floor(Date.now() / SEED_BUCKET_MS);
        const rng = mulberry32(seed);

        if (!author || !permlink) {
            return res.status(400).json({ success: false, error: 'author and permlink are required' });
        }

        // 1. Winning topic of the CURRENT video (auto tags + viewer votes).
        const [auto, vwMap] = await Promise.all([
            getTranscriptionTags(db, author, permlink),
            fetchViewerWeights(db, [{ author, permlink }]),
        ]);
        const currentTopic = pickWinner(auto.tags || [], vwMap.get(`${author}/${permlink}`) || {});

        // 2. Pool candidates (already carry winnerTag + base). Exclude the current
        //    video and NSFW (unless allowed).
        const pool = await getPool(db);
        const isCurrent = (e) => e.owner === author && e.permlink === permlink;
        const candidates = new Map(); // "owner/permlink" -> pool-entry-shaped
        for (const e of pool) {
            if (isCurrent(e) || (!allowNsfw && isNsfwEntry(e))) continue;
            candidates.set(`${e.owner}/${e.permlink}`, { ...e });
        }

        // A Pro creator's own videos lead the rail (the cached Pro set: a cold
        // miss just leaves this one request as it always was).
        const proOwn = RELATED_PRO_OWN_MAX > 0 && !!getProMembers(db)?.has(author);
        // Room for that many besides the current video, whatever the pool holds.
        const creatorPool = proOwn ? Math.max(RELATED_CREATOR_POOL, RELATED_PRO_OWN_MAX + 1) : RELATED_CREATOR_POOL;

        // 3. Supplement with the creator's most-recent videos (they may sit outside
        //    the discover pool). Newest first → recency flows into the score via
        //    freshness below. Shaped like pool entries so hydrate() can render them.
        //    Same 1-year recommendation bound as the pool.
        if (author) {
            const [recentEmbed, recentLegacy] = await Promise.all([
                db.collection('embed-video').find(
                    { ...recommendAgeMatch('createdAt'), ...unavailableMatch(), ...hiddenFromFeedMatch(), owner: author, status: 'published', short: false, listed_on_3speak: true, hive_permlink: { $ne: null } },
                    { projection: { owner: 1, permlink: 1, hive_permlink: 1, createdAt: 1, isNsfwContent: 1 } }
                ).sort({ createdAt: -1 }).limit(creatorPool).toArray(),
                db.collection('videos').find(
                    { ...recommendAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(), owner: author, status: 'published', publishFailed: { $ne: true } },
                    { projection: { owner: 1, permlink: 1, created: 1, isNsfwContent: 1 } }
                ).sort({ created: -1 }).limit(creatorPool).toArray(),
            ]);
            const addCreator = (owner, hivePermlink, assetPermlink, source, created, ownNsfw) => {
                const key = `${owner}/${hivePermlink}`;
                const nsfw = ownNsfw === true || isNsfwEntry({ owner, author });
                if (owner === author && hivePermlink === permlink) return;   // exclude current
                if (!allowNsfw && nsfw) return;
                if (!candidates.has(key)) {
                    candidates.set(key, {
                        owner,
                        // Both supplement queries filter on `owner: author`, so this is
                        // always the current video's Hive author. Set it explicitly so the
                        // follow boost matches on `author` like it does for pool entries,
                        // rather than leaning on owner-equals-author holding here.
                        author,
                        permlink: hivePermlink, assetPermlink, source,
                        created, nsfw: !!nsfw, winnerTag: null, base: freshness(ageHours(created)),
                    });
                }
            };
            recentEmbed.forEach((e) => addCreator(e.owner, e.hive_permlink, e.permlink, 'embed', e.createdAt, e.isNsfwContent));
            recentLegacy.forEach((v) => addCreator(v.owner, v.permlink, v.permlink, 'legacy', v.created, v.isNsfwContent));
        }

        // 4. Score with the stacking multipliers.
        const followSet = getFollowSetForReq(req);
        const scored = [...candidates.values()].map((e) => {
            let m = 1;
            if (currentTopic && e.winnerTag === currentTopic) m *= RELATED_TOPIC_MULT;
            if (interestSet.size && e.winnerTag && interestSet.has(e.winnerTag)) m *= RELATED_INTEREST_MULT;
            if (e.owner === author) m *= RELATED_CREATOR_MULT;
            const score = (Number(e.base) || 0.01) * m * jitter(rng(), RELATED_JITTER);
            return { ...e, _relScore: score };
        });
        applyFollowBoost(scored, followSet, { scoreField: '_relScore' });
        applyPremiumBoost(scored, getPremiumSet(db), { scoreField: '_relScore' });
        applyHelperBoost(scored, getHelperMap(db), { scoreField: '_relScore' });
        scored.sort((a, b) => b._relScore - a._relScore);

        // 5. Drop dismissed / already-watched, then take the page.
        let visible = await filterForUser(db, req, scored);
        if (proOwn) {
            // The Pro creator's own videos first, in their score order; the rest after.
            const isOwn = (e) => e.owner === author || String(e.author || '').toLowerCase() === author;
            const own = visible.filter(isOwn).slice(0, RELATED_PRO_OWN_MAX);
            const lead = new Set(own);
            visible = [...own, ...visible.filter((e) => !lead.has(e))];
        }
        const pageEntries = visible.slice(0, limit);
        const videos = await hydrate(db, pageEntries);
        videos.forEach((v) => { delete v._pool; });

        res.json({
            success: true,
            feed: 'related',
            author,
            permlink,
            currentTopic,
            topicInInterests: !!(currentTopic && interestSet.has(currentTopic)),
            total: visible.length,
            videos,
        });
    } catch (error) {
        console.error('Error fetching related feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Endpoint to get recommended feed
router.get('/recommended', async (req, res) => {
    try {
        const db = getDb();
        // Extract pagination parameters
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        const videosCollection = db.collection('videos');

        // Query for recommended videos
        const query = {
            ...feedAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
            recommended: true,
            status: 'published',
            owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
            ...nsfwFilterTags(req)
        };

        // Exclude this user's dismissals at the QUERY level — this feed paginates in
        // Mongo, so a post-fetch filter would give short pages and a wrong `total`.
        applyUserFilterQuery(query, await getUserFilters(db, req.query.currentuser));

        // Get total count for pagination
        const total = await videosCollection.countDocuments(query);
        const totalPages = Math.ceil(total / limit);

        // Fetch videos with pagination, sorted by created descending (newest first)
        const videos = await videosCollection
            .find(query)
            .sort({ created: -1 })
            .skip(skip)
            .limit(limit)
            .toArray();

        // Return response
        res.json({
            success: true,
            feed: 'recommended',
            page: page,
            limit: limit,
            total: total,
            totalPages: totalPages,
            videos: videos
        });

    } catch (error) {
        console.error('Error fetching recommended feed:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Endpoint to get currently-promoted videos (promotedUntil in the future).
// Powers the home "Promoted" section (logged-in) and is mixed into Home Feed
// for logged-out viewers. Sorted by soonest-expiring first so freshly-paid
// promotions rotate through. NSFW/banned/listed filters still apply.
router.get('/promoted', async (req, res) => {
    try {
        const db = getDb();
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 50);
        const embedVideoCollection = db.collection('embed-video');
        const now = new Date();

        const embedVideosRaw = await embedVideoCollection.find(promotedMatch(req, now))
            .sort({ promotedUntil: 1 }).limit(limit).toArray();

        const videos = embedVideosRaw.map(ev => ({
            ...videoCardOf(ev),
            promoted: true,
            promotedUntil: ev.promotedUntil,
        }));

        // Dismissals (always) + already-watched (hidewatched=1) BEFORE the client sees
        // them; filtering only in the browser flashed a watched promo on first paint.
        const visible = await filterPromotedForUser(db, req, videos);

        res.json({ success: true, feed: 'promoted', limit, total: visible.length, videos: visible });
    } catch (error) {
        console.error('Error fetching promoted feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Endpoint to get new content feed (excludes first uploads)
router.get('/new', async (req, res) => {
    try {
        const db = getDb();
        // Extract pagination parameters
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        // The newest limit+skip of each source, as the old per-request queries
        // returned them. Usually served from a shared pool (utils/feedPools.js), which
        // re-applies hidden creators live; deep pages still go to Mongo.
        const { legacy: legacyWithDate, embed: embedVideos } =
            await getNewSources(db, isNsfwAllowed(req), limit + skip);

        // Deduplicate: remove embed videos that already exist in legacy
        const legacyKeys = new Set(legacyWithDate.map(v => `${v.author || v.owner}/${v.permlink}`));
        const uniqueEmbed = embedVideos.filter(ev => !legacyKeys.has(`${ev.author}/${ev.permlink}`));

        // Merge and sort by date descending. Copies: the sources may be pool items,
        // and this route and the response middleware both write to what it returns.
        const merged = [...legacyWithDate, ...uniqueEmbed].map((v) => ({ ...v }));
        merged.sort((a, b) => b._sortDate - a._sortDate);

        // This feed stays purely chronological — no interest/retention ranking — but
        // explicit dismissals ("not interested" / hidden creator) must be honoured
        // everywhere. Callers send ?currentuser=&hidewatched=0 to get exactly that.
        const allVideos = await filterForUser(db, req, merged);

        const total = allVideos.length;
        const totalPages = Math.ceil(total / limit);
        const videos = allVideos.slice(skip, skip + limit);

        // Clean up internal fields
        videos.forEach(v => { delete v._sortDate; delete v._source; });

        // Return response
        res.json({
            success: true,
            feed: 'new',
            page: page,
            limit: limit,
            total: total,
            totalPages: totalPages,
            videos: videos
        });

    } catch (error) {
        console.error('Error fetching new content feed:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Endpoint to get trending feed
router.get('/trending', async (req, res) => {
    try {
        const db = getDb();
        // Extract pagination parameters
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        const videosCollection = db.collection('videos');

        // Query for trending videos
        const query = {
            ...feedAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
            trending: true,
            status: 'published',
            owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
            ...nsfwFilterTags(req)
        };

        // Exclude this user's dismissals at the QUERY level — this feed paginates in
        // Mongo, so a post-fetch filter would give short pages and a wrong `total`.
        applyUserFilterQuery(query, await getUserFilters(db, req.query.currentuser));

        // Get total count for pagination
        const total = await videosCollection.countDocuments(query);
        const totalPages = Math.ceil(total / limit);

        // Fetch videos with pagination, sorted by created descending
        const videos = await videosCollection
            .find(query)
            .sort({ created: -1 })
            .skip(skip)
            .limit(limit)
            .toArray();

        // Return response
        res.json({
            success: true,
            feed: 'trending',
            page: page,
            limit: limit,
            total: total,
            totalPages: totalPages,
            videos: videos
        });

    } catch (error) {
        console.error('Error fetching trending feed:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Endpoint to get trending feed sorted by score with reshare influence
router.get('/trendingSorted', async (req, res) => {
    try {
        const db = getDb();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        // Candidates, live Hive rewards and HIVE identities are the same for every
        // viewer, so they come from a shared pool (utils/feedPools.js). Copy before
        // scoring: the pool is shared. Hidden creators are re-checked here because the
        // list changes live (the pool was built with the list at load time). Embed
        // candidates too, on both the uploader (`owner`) and the Hive author.
        const hidden = new Set(hiddenListSync());
        const isHiddenName = (u) => !!u && hidden.has(String(u).toLowerCase());
        const entries = (await getTrendingPool(db, isNsfwAllowed(req)))
            .filter(({ video }) => !isHiddenName(video.owner) && !(video._source === 'embed' && isHiddenName(video.author)));
        const candidateVideos = entries.map(({ video }) => ({ ...video }));

        // ALL THREE manual votes come from the one cached curation map (utils/curation.js).
        // This used to be a per-request `reshares` aggregation, which was both redundant
        // (the map already holds the whole collection) and semantically different: it
        // counted ROWS and included an author's reshares of their OWN video — the exact
        // lever the curation map's self-exclusion exists to close. One source, one meaning.
        const curationCounts = await getCurationCounts(db);
        // Comment counts live only on Hive (stats.num_comments in base_score is 0 for
        // every embed upload), so discussion enters here, from the synced map, as the
        // same bounded multiplier the discover / follow feeds use. No record → ×1.
        const commentCounts = await getCommentCounts(db);
        candidateVideos.forEach((video, i) => {
            const hivePl = entries[i].hive;
            const counts = curationCounts.get(keyOf(hivePl.author, hivePl.permlink)) || EMPTY;
            const cmt = commentCounts.get(commentKeyOf(hivePl.author, hivePl.permlink));

            video.reshare_count = counts.reshares;
            video.saves = counts.saves;
            video.viewer_tags = counts.tags;

            // Reshares stay ADDITIVE here (TRENDING_RESHARE_WEIGHT is tuned in .env), so
            // they are zero-weighted in the multiplicative boost below — paying for the
            // same act twice would double-dip.
            video.trending_score = (video.base_score || 0) + counts.reshares * TRENDING_RESHARE_WEIGHT;
            video.trending_score *= curationBoost(counts, { reshareWeight: 0 });
            video.trending_score *= commentBoost(cmt ? cmt.effective : 0);
        });

        // Interest weighting (WINNER-ONLY): multiply the score of videos whose
        // single winning topic (viewer votes + auto tags) matches the caller's
        // ?interests=. No-op when no interests are supplied.
        await applyInterestBoost(db, req, candidateVideos, undefined, 'trending_score');

        // Creators the caller follows rank higher (×FOLLOW_BOOST). A tilt, not a
        // filter — trending must stay trending, not turn into a follow feed.
        applyFollowBoost(candidateVideos, getFollowSetForReq(req), { scoreField: 'trending_score' });
        applyPremiumBoost(candidateVideos, getPremiumSet(db), { scoreField: 'trending_score' });
        applyHelperBoost(candidateVideos, getHelperMap(db), { scoreField: 'trending_score' });

        // Retention re-rank: multiply trending_score by each video's bounded
        // retention factor (cached in video-retention; no-op for videos without a
        // record). This is the shared quality signal applied to every feed that
        // already uses interests / watch-history. See algo.md.
        await applyRetention(db, candidateVideos, { scoreField: 'trending_score' });

        // Sort by final score — or newest-first when algo is off (?chrono=1).
        if (req.query.chrono === '1' || req.query.chrono === 'true') {
            candidateVideos.sort((a, b) =>
                new Date(b.created || b.created_at || 0) - new Date(a.created || a.created_at || 0));
        } else {
            candidateVideos.sort((a, b) => b.trending_score - a.trending_score);
        }

        // Drop dismissed ("not interested" / hidden creator) always, and
        // already-watched when the preference is on — server-side, before
        // pagination so pages stay full. Only when ?currentuser= is supplied.
        const visibleVideos = await filterForUser(db, req, candidateVideos);

        const total = visibleVideos.length;
        const totalPages = Math.ceil(total / limit);
        const videos = visibleVideos.slice(skip, skip + limit);

        // Clean up internal fields (the raw counts — reshare_count / saves /
        // viewer_tags — stay: they're facts about the video, not scoring internals).
        videos.forEach(v => {
            delete v._source; delete v._embedPermlink;
            delete v.retention_mult; delete v.retention_relq; delete v.retention_viewers;
            delete v.interest_match; delete v.follow_match;
        });

        res.json({
            success: true,
            feed: 'trendingSorted',
            page,
            limit,
            total,
            totalPages,
            videos
        });

    } catch (error) {
        console.error('Error fetching trendingSorted feed:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Endpoint to get first uploads feed
router.get('/firstUploads', async (req, res) => {
    try {
        const db = getDb();
        // Extract pagination parameters
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        const videosCollection = db.collection('videos');
        const embedVideoCollection = db.collection('embed-video');

        // Query for first time uploads (exclude trending)
        const query = {
            ...feedAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
            firstUpload: true,
            status: 'published',
            owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
            trending: { $ne: true },
            publishFailed: { $ne: true },
            ...nsfwFilterTags(req)
        };

        // Fetch legacy first uploads and embed videos in parallel
        const [legacyVideos, embedVideosRaw] = await Promise.all([
            videosCollection.find(query).sort({ created: -1 }).limit(limit + skip).toArray(),
            embedVideoCollection.find({
                ...feedAgeMatch('createdAt'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                short: false,
                listed_on_3speak: true,
                hive_author: { $ne: null },
                hive_permlink: { $ne: null },
                ...nsfwFilterHiveTags(req)
            }).sort({ createdAt: -1 }).limit(200).toArray()
        ]);

        // For embed videos, check if the owner has NO legacy videos (= first upload on 3speak)
        const embedOwners = [...new Set(embedVideosRaw.map(ev => ev.owner))];
        let ownersWithLegacy = new Set();
        let embedCountByOwner = {};
        if (embedOwners.length > 0) {
            // Check for legacy videos
            const existing = await videosCollection.distinct('owner', { owner: { $in: embedOwners } });
            ownersWithLegacy = new Set(existing);

            // Count total listed embed videos per owner (not just the ones in current query)
            const embedCounts = await embedVideoCollection.aggregate([
                { $match: { owner: { $in: embedOwners }, listed_on_3speak: true } },
                { $group: { _id: '$owner', count: { $sum: 1 } } }
            ]).toArray();
            for (const ec of embedCounts) {
                embedCountByOwner[ec._id] = ec.count;
            }
        }

        // Only include embed video if owner has NO legacy videos AND only 1 embed video total
        const firstEmbedByOwner = new Map();
        for (let i = embedVideosRaw.length - 1; i >= 0; i--) {
            const ev = embedVideosRaw[i];
            if (!ownersWithLegacy.has(ev.owner) && (embedCountByOwner[ev.owner] || 0) <= 1) {
                firstEmbedByOwner.set(ev.owner, ev);
            }
        }

        // Transform first-time embed videos
        const embedVideos = [...firstEmbedByOwner.values()].map(ev => ({
            owner: ev.owner,
            author: ev.hive_author,
            permlink: ev.hive_permlink,
            title: ev.hive_title || ev.originalFilename || '',
            body: ev.hive_body || '',
            status: 'published',
            firstUpload: true,
            created: ev.createdAt,
            created_at: ev.createdAt,
            duration: ev.duration || 0,
            tags: ev.hive_tags || [],
            tags_v2: (ev.hive_tags || []).map(t => t.toLowerCase()),
            images: {
                thumbnail: ev.thumbnail_url || `https://img.3speak.tv/${ev.permlink}/thumbnail.png`,
                poster: ev.thumbnail_url || `https://img.3speak.tv/${ev.permlink}/poster.jpg`
            },
            spkvideo: {
                duration: ev.duration || 0,
                video_v2: ev.permlink,
                play_url: ev.manifest_cid ? `https://ipfs.3speak.tv/ipfs/${ev.manifest_cid}` : null
            },
            streamVod: isStreamVod(ev),
            _source: 'embed',
            _embedPermlink: ev.permlink,   // asset id — retention/interest key
            _sortDate: new Date(ev.createdAt || 0).getTime()
        }));

        // Add sort dates to legacy videos
        const legacyWithDate = legacyVideos.map(v => ({
            ...v,
            _sortDate: new Date(v.created || v.created_at || 0).getTime()
        }));

        // Deduplicate
        const legacyKeys = new Set(legacyWithDate.map(v => `${v.author || v.owner}/${v.permlink}`));
        const uniqueEmbed = embedVideos.filter(ev => !legacyKeys.has(`${ev.author}/${ev.permlink}`));

        // Recency-decayed base, then the shared pipeline (interests → retention →
        // sort → hide-seen). Recency stays dominant so this still showcases the
        // newest first-time uploads; retention is ~neutral for brand-new creators
        // (no data) and interests/hide-seen apply when the caller sends them.
        const allVideos = [...legacyWithDate, ...uniqueEmbed];
        const nowMs = Date.now();
        const halfLifeMs = Math.max(1, RETENTION_FOLLOW_HALFLIFE_H) * 3600 * 1000;
        for (const v of allVideos) {
            const ageMs = Math.max(0, nowMs - (v._sortDate || 0));
            v._rankScore = Math.max(1e-6, Math.pow(0.5, ageMs / halfLifeMs)); // floor > 0 (see follow feed)
        }
        const rankedVideos = await rankFeed(db, req, allVideos, { scoreField: '_rankScore' });

        const total = rankedVideos.length;
        const totalPages = Math.ceil(total / limit);
        const videos = rankedVideos.slice(skip, skip + limit);

        // Clean up internal fields
        videos.forEach(v => { delete v._sortDate; delete v._source; delete v._embedPermlink; delete v._rankScore; delete v.retention_mult; delete v.retention_relq; delete v.interest_match; });

        // Return response
        res.json({
            success: true,
            feed: 'firstUploads',
            page: page,
            limit: limit,
            total: total,
            totalPages: totalPages,
            videos: videos
        });

    } catch (error) {
        console.error('Error fetching first uploads feed:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

/* ─── Community feeds ─────────────────────────────────────────────────
 * Replacements for the legacy `${LEGACY}/apiv2/feeds/community/:id/...`
 * endpoints. Same shape as /new and /trending, scoped to one community.
 *
 * `videos.community` is the community id (e.g. "hive-181335") on the legacy
 * indexer. For freshly uploaded embed videos the community id lands in
 * `hive_tags` (as the post's first tag), so we filter on that.
 * ──────────────────────────────────────────────────────────────────── */

// Translate an embed-video doc into the same shape /new / /firstUploads return.
// Mirrors the inline transform those routes already do — kept inline here too
// so it stays trivial to grep for and tweak alongside the others.
function transformEmbedVideoToLegacy(ev) {
    return {
        owner: ev.owner,
        author: ev.hive_author,
        permlink: ev.hive_permlink,
        title: ev.hive_title || ev.originalFilename || '',
        body: ev.hive_body || '',
        status: 'published',
        created: ev.createdAt,
        created_at: ev.createdAt,
        views: ev.views || 0,
        duration: ev.duration || 0,
        tags: ev.hive_tags || [],
        tags_v2: (ev.hive_tags || []).map(t => t.toLowerCase()),
        images: {
            thumbnail: ev.thumbnail_url || `https://img.3speak.tv/${ev.permlink}/thumbnail.png`,
            poster: ev.thumbnail_url || `https://img.3speak.tv/${ev.permlink}/poster.jpg`,
        },
        spkvideo: {
            duration: ev.duration || 0,
            video_v2: ev.permlink,
            play_url: ev.manifest_cid ? `https://ipfs.3speak.tv/ipfs/${ev.manifest_cid}` : null,
        },
        // 🔐 Supporters-only. Card renders a lock badge; the gate is what
        // enforces access, so this is presentation only.
        streamVod: isStreamVod(ev),
        gated: ev.gated === true,
        _source: 'embed',
        _embedPermlink: ev.permlink,   // asset id — retention/interest key
        _sortDate: new Date(ev.createdAt || 0).getTime(),
    };
}

/* ────────────────────────────────────────────────────────────────────
 * GET /feeds/creator-gated/:username
 *
 * A creator's supporters-only videos, newest first, for the profile page.
 *
 * Deliberately PUBLIC and unfiltered by viewer entitlement: the point of the
 * shelf is to show non-subscribers what they are missing. Cards carry
 * `gated: true` so the UI draws a lock, and playback is refused by the gate
 * rather than by hiding the listing.
 *
 * Returns an empty array rather than 404 for a creator with no gated content,
 * so the profile page can simply hide the section when the list is empty.
 * ──────────────────────────────────────────────────────────────────── */
router.get('/creator-gated/:username', async (req, res) => {
    try {
        const username = String(req.params.username || '').trim().toLowerCase().replace(/^@/, '');
        if (!username || !/^[a-z0-9.-]{3,16}$/.test(username)) {
            return res.status(400).json({ error: 'invalid username', videos: [] });
        }

        const limit = Math.min(parseInt(req.query.limit, 10) || 24, 100);
        const db = await getDb();

        // `$and` rather than a bare `$or`: unavailableMatch()/hiddenFromFeedMatch()
        // spread their own keys in, and a second top-level `$or` would clobber
        // this one silently.
        const query = {
            $and: [{ $or: [{ owner: username }, { hive_author: username }] }],
            gated: true,
            status: 'published',
            hive_author: { $ne: null },
            hive_permlink: { $ne: null },
            ...unavailableMatch(),
            ...hiddenFromFeedMatch(),
        };

        const docs = await db.collection('embed-video')
            .find(query)
            .sort({ createdAt: -1 })
            .limit(limit)
            .toArray();

        const videos = docs.map(transformEmbedVideoToLegacy);
        return res.json({ videos, count: videos.length });
    } catch (err) {
        console.error('GET /feeds/creator-gated error:', err.message);
        return res.status(500).json({ error: 'internal', videos: [] });
    }
});

function validateCommunityId(id) {
    return /^hive-\d+$/.test(String(id || '').trim());
}

// An embed video belongs to a community when the Hive post's `category`
// (parent_permlink) is that community — persisted by embedCategorySync. Some
// posting clients also drop the community id into json_metadata tags, so we match
// either source. This goes in a `$or` (its own key) so it never collides with the
// `hive_tags: { $nin: [...] }` that nsfwFilterHiveTags() spreads in for nsfw exclusion.
function communityMatchClause(communityId) {
    return { $or: [{ category: communityId }, { hive_tags: communityId }] };
}

router.get('/community/:id/new', async (req, res) => {
    try {
        const communityId = String(req.params.id || '').trim();
        if (!validateCommunityId(communityId)) {
            return res.status(400).json({ success: false, error: 'community id must look like "hive-<digits>"' });
        }

        const db = getDb();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        const videosCollection = db.collection('videos');
        const embedVideoCollection = db.collection('embed-video');

        const [legacyVideos, embedVideosRaw] = await Promise.all([
            videosCollection.find({
                ...feedAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
                publishFailed: { $ne: true },
                community: communityId,
                ...nsfwFilterTags(req),
            }).sort({ created: -1 }).limit(limit + skip).toArray(),
            embedVideoCollection.find({
                ...feedAgeMatch('createdAt'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                short: false,
                listed_on_3speak: true,
                hive_author: { $nin: [null, ...HIDDEN_AUTHORS, ...hiddenListSync()] },
                hive_permlink: { $ne: null },
                ...nsfwFilterHiveTags(req),
                ...communityMatchClause(communityId),
            }).sort({ createdAt: -1 }).limit(limit + skip).toArray(),
        ]);

        const embedVideos = embedVideosRaw.map(transformEmbedVideoToLegacy);
        const legacyWithDate = legacyVideos.map(v => ({
            ...v,
            _sortDate: new Date(v.created || v.created_at || 0).getTime(),
        }));

        // Dedup: drop embed entries that already exist in the legacy index.
        const legacyKeys = new Set(legacyWithDate.map(v => `${v.author || v.owner}/${v.permlink}`));
        const uniqueEmbed = embedVideos.filter(ev => !legacyKeys.has(`${ev.author}/${ev.permlink}`));

        const merged = [...legacyWithDate, ...uniqueEmbed].sort((a, b) => b._sortDate - a._sortDate);

        // Chronological like /feeds/new — no ranking — but dismissals still apply.
        const allVideos = await filterForUser(db, req, merged);

        const total = allVideos.length;
        const totalPages = Math.ceil(total / limit);
        const videos = allVideos.slice(skip, skip + limit);
        // Display topic (`tag_v2`), same as the profile grid + home feeds — the
        // community grid uses Card3 too. video_id (legacy) / _embedPermlink (embed)
        // is the ASSET permlink for auto-tags; permlink is the HIVE permlink for
        // viewer tags. Runs before the cleanup delete below.
        await attachTopicTags(
            db,
            videos,
            (v) => ({ author: v.owner, permlink: v.video_id || v._embedPermlink }),
            (v) => ({ author: v.author || v.owner, permlink: v.permlink }),
        );
        videos.forEach(v => { delete v._sortDate; delete v._source; });

        res.json({
            success: true,
            feed: 'community-new',
            community: communityId,
            page, limit, total, totalPages,
            videos,
        });
    } catch (error) {
        console.error('Error fetching community new feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

router.get('/community/:id/trending', async (req, res) => {
    try {
        const communityId = String(req.params.id || '').trim();
        if (!validateCommunityId(communityId)) {
            return res.status(400).json({ success: false, error: 'community id must look like "hive-<digits>"' });
        }

        const db = getDb();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;

        const videosCollection = db.collection('videos');
        const embedVideoCollection = db.collection('embed-video');

        // "Trending" = most-viewed videos in the community *within a recent
        // window* (vs /new which ranks the same recent window by date). The old
        // `trending: true` flag is never set on embed videos, so an embed-based
        // community's trending row was identical to /new. Ranking by `views`
        // (present on both collections) makes it meaningful — but WITHOUT the
        // recency window it surfaced old high-view legacy videos and dropped all
        // recent content, so trending looked disconnected from new. Windowing
        // both collections keeps trending = "recently popular".
        const CANDIDATE_LIMIT = 200;
        const TRENDING_WINDOW_DAYS = 30;
        const windowStart = new Date(Date.now() - TRENDING_WINDOW_DAYS * 24 * 60 * 60 * 1000);

        const [legacyVideos, embedVideosRaw] = await Promise.all([
            videosCollection.find({
                ...feedAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
                publishFailed: { $ne: true },
                community: communityId,
                created: { $gte: windowStart },
                ...nsfwFilterTags(req),
            }).sort({ views: -1 }).limit(CANDIDATE_LIMIT).toArray(),
            embedVideoCollection.find({
                ...feedAgeMatch('createdAt'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                short: false,
                listed_on_3speak: true,
                hive_author: { $nin: [null, ...HIDDEN_AUTHORS, ...hiddenListSync()] },
                hive_permlink: { $ne: null },
                createdAt: { $gte: windowStart },
                ...nsfwFilterHiveTags(req),
                ...communityMatchClause(communityId),
            }).sort({ views: -1 }).limit(CANDIDATE_LIMIT).toArray(),
        ]);

        const embedVideos = embedVideosRaw.map(transformEmbedVideoToLegacy);
        const legacyWithMeta = legacyVideos.map(v => ({
            ...v,
            views: v.views || 0,
            _views: v.views || 0,
            _sortDate: new Date(v.created || v.created_at || 0).getTime(),
        }));
        const embedWithMeta = embedVideos.map(v => ({
            ...v,
            _views: v.views || 0,
            _sortDate: new Date(v.created || v.created_at || 0).getTime(),
        }));

        const legacyKeys = new Set(legacyWithMeta.map(v => `${v.author || v.owner}/${v.permlink}`));
        const uniqueEmbed = embedWithMeta.filter(ev => !legacyKeys.has(`${ev.author}/${ev.permlink}`));

        // Base = views (this is the community "trending" row), then the shared
        // pipeline (interests → retention → sort → hide-seen) tilts it.
        const allVideos = [...legacyWithMeta, ...uniqueEmbed];
        for (const v of allVideos) v._rankScore = (v._views || 0) + 1;
        const rankedVideos = await rankFeed(db, req, allVideos, { scoreField: '_rankScore' });
        const total = rankedVideos.length;
        const totalPages = Math.ceil(total / limit);
        const videos = rankedVideos.slice(skip, skip + limit);
        // Display topic (`tag_v2`) for Card3 — run BEFORE the cleanup delete strips
        // _embedPermlink (the embed asset permlink used for auto-tags).
        await attachTopicTags(
            db,
            videos,
            (v) => ({ author: v.owner, permlink: v.video_id || v._embedPermlink }),
            (v) => ({ author: v.author || v.owner, permlink: v.permlink }),
        );
        videos.forEach(v => { delete v._views; delete v._sortDate; delete v._source; delete v._embedPermlink; delete v._rankScore; delete v.retention_mult; delete v.retention_relq; delete v.interest_match; });

        res.json({
            success: true,
            feed: 'community-trending',
            community: communityId,
            page, limit, total, totalPages,
            videos,
        });
    } catch (error) {
        console.error('Error fetching community trending feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// "Top" = the community's most-viewed videos over a chosen window, ranked by
// views and nothing else. Trending already covers "what is hot for YOU" (it runs
// the interest/retention pipeline and can hide what you have seen); Top is the
// objective leaderboard, so a best-of-the-year video stays findable after it
// drops out of the 30-day trending window. Dismissals still apply, like /new.
const COMMUNITY_TOP_WINDOWS = { '7d': 7, '30d': 30, '365d': 365, all: null };

router.get('/community/:id/top', async (req, res) => {
    try {
        const communityId = String(req.params.id || '').trim();
        if (!validateCommunityId(communityId)) {
            return res.status(400).json({ success: false, error: 'community id must look like "hive-<digits>"' });
        }
        const windowKey = String(req.query.window || '30d');
        if (!(windowKey in COMMUNITY_TOP_WINDOWS)) {
            return res.status(400).json({ success: false, error: `window must be one of ${Object.keys(COMMUNITY_TOP_WINDOWS).join(', ')}` });
        }

        const db = getDb();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const skip = (page - 1) * limit;
        // Each collection is sorted by views on its own, so taking skip+limit from
        // both is enough to rank any page correctly after the merge.
        const take = Math.min(skip + limit, 500);

        const days = COMMUNITY_TOP_WINDOWS[windowKey];
        const windowStart = days ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;

        const [legacyVideos, embedVideosRaw] = await Promise.all([
            db.collection('videos').find({
                ...feedAgeMatch('created'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
                publishFailed: { $ne: true },
                community: communityId,
                ...(windowStart ? { created: { $gte: windowStart } } : {}),
                ...nsfwFilterTags(req),
            }).sort({ views: -1 }).limit(take).toArray(),
            db.collection('embed-video').find({
                ...feedAgeMatch('createdAt'), ...unavailableMatch(), ...hiddenFromFeedMatch(),
                status: 'published',
                short: false,
                listed_on_3speak: true,
                hive_author: { $nin: [null, ...HIDDEN_AUTHORS, ...hiddenListSync()] },
                hive_permlink: { $ne: null },
                ...(windowStart ? { createdAt: { $gte: windowStart } } : {}),
                ...nsfwFilterHiveTags(req),
                ...communityMatchClause(communityId),
            }).sort({ views: -1 }).limit(take).toArray(),
        ]);

        const legacyKeys = new Set(legacyVideos.map(v => `${v.author || v.owner}/${v.permlink}`));
        const uniqueEmbed = embedVideosRaw.map(transformEmbedVideoToLegacy)
            .filter(ev => !legacyKeys.has(`${ev.author}/${ev.permlink}`));

        const merged = [...legacyVideos, ...uniqueEmbed]
            .map(v => ({ ...v, views: v.views || 0 }))
            .sort((a, b) => b.views - a.views);
        const allVideos = await filterForUser(db, req, merged);

        const videos = allVideos.slice(skip, skip + limit);
        await attachTopicTags(
            db,
            videos,
            (v) => ({ author: v.owner, permlink: v.video_id || v._embedPermlink }),
            (v) => ({ author: v.author || v.owner, permlink: v.permlink }),
        );
        videos.forEach(v => { delete v._sortDate; delete v._source; delete v._embedPermlink; });

        res.json({
            success: true,
            feed: 'community-top',
            community: communityId,
            window: windowKey,
            page, limit,
            videos,
        });
    } catch (error) {
        console.error('Error fetching community top feed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ─── Community directory activity ──────────────────────────────────────────
// What the /communities directory shows on each card: videos posted today and
// this week, plus the newest few as a thumbnail strip. One pass over the last
// 30 days for EVERY community, cached whole: the directory lists ~100 cards,
// and asking per card would be ~100 Mongo round trips at 110-390ms each (see
// utils/feedCache.js). ~1.1k videos a month, projected down, is small to hold.
//
// NSFW is always excluded (a directory thumbnail is shown to everyone, before
// anyone has opted into anything), as are hidden/unavailable videos.
const ACTIVITY_WINDOW_DAYS = 30;
const ACTIVITY_LATEST = 3;
const ACTIVITY_TTL_MS = 10 * 60 * 1000;
const COMMUNITY_RE = /^hive-\d+$/;
const STRICT_NSFW_REQ = { query: {}, headers: {} };

async function loadCommunityActivity() {
    const db = getDb();
    const since = new Date(Date.now() - ACTIVITY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const hidden = [...HIDDEN_AUTHORS, ...hiddenListSync()];

    const [legacy, embeds] = await Promise.all([
        db.collection('videos').find({
            ...unavailableMatch(), ...hiddenFromFeedMatch(),
            status: 'published',
            publishFailed: { $ne: true },
            owner: { $nin: hidden },
            community: COMMUNITY_RE,
            created: { $gte: since },
            ...nsfwFilterTags(STRICT_NSFW_REQ),
        }, { projection: { owner: 1, permlink: 1, title: 1, created: 1, community: 1, thumbnail: 1, thumbUrl: 1, images: 1 } }).toArray(),
        db.collection('embed-video').find({
            ...unavailableMatch(), ...hiddenFromFeedMatch(),
            status: 'published',
            short: false,
            listed_on_3speak: true,
            hive_author: { $nin: [null, ...hidden] },
            hive_permlink: { $ne: null },
            createdAt: { $gte: since },
            ...nsfwFilterHiveTags(STRICT_NSFW_REQ),
            $or: [{ category: COMMUNITY_RE }, { hive_tags: COMMUNITY_RE }],
        }, { projection: { owner: 1, hive_author: 1, hive_permlink: 1, hive_title: 1, permlink: 1, createdAt: 1, category: 1, hive_tags: 1, thumbnail_url: 1 } }).toArray(),
    ]);

    const rows = [
        ...legacy.map((v) => ({
            community: v.community,
            video: { author: v.owner, owner: v.owner, permlink: v.permlink, title: v.title || '', created: v.created, thumbnail: v.thumbnail, thumbUrl: v.thumbUrl, images: v.images },
        })),
        ...embeds.map((ev) => {
            // Same membership rule as the community feeds: the post's category,
            // else a community id some clients put in the tags.
            const community = COMMUNITY_RE.test(ev.category || '')
                ? ev.category
                : (ev.hive_tags || []).find((t) => COMMUNITY_RE.test(t));
            const v = transformEmbedVideoToLegacy(ev);
            return { community, video: { author: v.author, owner: v.owner, permlink: v.permlink, title: v.title, created: v.created, images: v.images } };
        }),
    ].filter((r) => r.community && r.video.permlink);

    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const out = {};
    const seen = new Set();
    rows.sort((a, b) => new Date(b.video.created) - new Date(a.video.created));
    for (const { community, video } of rows) {
        const key = `${video.author}/${video.permlink}`;
        if (seen.has(key)) continue; // the same post indexed in both collections
        seen.add(key);
        const c = out[community] || (out[community] = { today: 0, week: 0, month: 0, latest: [] });
        const t = new Date(video.created).getTime();
        c.month += 1;
        if (t >= weekAgo) c.week += 1;
        if (t >= dayAgo) c.today += 1;
        (c._all || (c._all = [])).push(video);
    }
    // The strip is a glimpse of the community, so it prefers different creators:
    // newest video of each creator first, then more by the same ones if needed.
    for (const c of Object.values(out)) {
        const firsts = [];
        const rest = [];
        const authors = new Set();
        for (const v of c._all) {
            (authors.has(v.author) ? rest : firsts).push(v);
            authors.add(v.author);
        }
        c.latest = [...firsts, ...rest].slice(0, ACTIVITY_LATEST);
        delete c._all;
    }
    return out;
}

router.get('/communities/activity', async (req, res) => {
    try {
        const communities = await getCached('communities:activity', ACTIVITY_TTL_MS, loadCommunityActivity, {});
        res.json({ success: true, windowDays: ACTIVITY_WINDOW_DAYS, communities });
    } catch (error) {
        console.error('Error building community activity:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ─── /feeds/stream-vods ─────────────────────────────────────────────────────
// The newest stream recording (VOD) of each creator, newest first: what the
// Home activity panel's Live tab lists while nobody is live. A recording is
// told apart the way utils/streamVod.js does it. Viewer-independent, so built
// once per nsfw variant and cached; hidden creators and the viewer's own
// dismissals are applied per request. Hosts in LIVE_EXCLUDED_HOSTS (house and
// test accounts) are left out, as their streams are everywhere else.
const STREAM_VODS_WINDOW_DAYS = 180;
const STREAM_VODS_SCAN = 500;          // newest recordings looked at before grouping
const STREAM_VODS_MAX = 24;
const STREAM_VODS_TTL_MS = 5 * 60 * 1000;

async function loadStreamVods(nsfwReq) {
    const db = getDb();
    const { LIVE_EXCLUDED_HOSTS } = require('../utils/config');
    const hidden = [...HIDDEN_AUTHORS, ...hiddenListSync(), ...LIVE_EXCLUDED_HOSTS];
    const since = new Date(Date.now() - STREAM_VODS_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const rows = await db.collection('embed-video').aggregate([
        {
            $match: {
                ...unavailableMatch(), ...hiddenFromFeedMatch(),
                createdAt: { $gte: since },
                status: 'published',
                short: { $ne: true },
                listed_on_3speak: true,
                publishFailed: { $ne: true },
                hive_author: { $nin: [null, ...hidden] },
                hive_permlink: { $ne: null },
                ...nsfwFilterHiveTags(nsfwReq),
                $or: [
                    { frontend_app: '3speak-hangouts' },
                    { is_openpod_stream: true },
                    { originalFilename: /^stream-/ },
                ],
            },
        },
        { $sort: { createdAt: -1 } },
        { $limit: STREAM_VODS_SCAN },
        { $group: { _id: '$hive_author', doc: { $first: '$$ROOT' } } },
        { $replaceRoot: { newRoot: '$doc' } },
        { $sort: { createdAt: -1 } },
        { $limit: STREAM_VODS_MAX * 2 },
    ]).toArray();
    return rows.filter(isStreamVod).map((ev) => ({
        owner: ev.owner,
        author: ev.hive_author,
        permlink: ev.hive_permlink,
        title: ev.hive_title || ev.originalFilename || '',
        status: 'published',
        created: ev.createdAt,
        created_at: ev.createdAt,
        duration: ev.duration || 0,
        tags: ev.hive_tags || [],
        images: {
            thumbnail: ev.thumbnail_url || `https://img.3speak.tv/${ev.permlink}/thumbnail.png`,
            poster: ev.thumbnail_url || `https://img.3speak.tv/${ev.permlink}/poster.jpg`,
        },
        spkvideo: {
            duration: ev.duration || 0,
            video_v2: ev.permlink,
            play_url: ev.manifest_cid ? `https://ipfs.3speak.tv/ipfs/${ev.manifest_cid}` : null,
        },
        streamVod: true,
    }));
}

/** Query: ?limit (1-24, default 8)&currentuser&hidewatched&nsfw */
router.get('/stream-vods', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 8, 1), STREAM_VODS_MAX);
        const nsfw = isNsfwAllowed(req);
        const nsfwReq = nsfw ? { query: { nsfw: 'true' }, headers: {} } : { query: {}, headers: {} };
        const pool = await getCached(`stream-vods:${nsfw ? 'nsfw' : 'sfw'}`, STREAM_VODS_TTL_MS,
            () => loadStreamVods(nsfwReq), []);
        // Creators hidden since the pool loaded drop out now. Copies: the pool is shared.
        const hiddenNow = new Set(hiddenListSync());
        const fresh = (pool || []).filter((v) => !hiddenNow.has(v.author)).map((v) => ({ ...v }));
        const videos = (await filterForUser(getDb(), req, fresh)).slice(0, limit);
        res.json({ success: true, feed: 'stream-vods', limit, videos });
    } catch (error) {
        console.error('Error fetching stream VODs:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Exposed for scripts/test-gated-feed-flag.js. The card mappers drop any field
// they do not name explicitly, which is exactly the kind of regression a test
// should catch rather than a reviewer.
router.__testables = { transformEmbedVideoToLegacy };

module.exports = router;
