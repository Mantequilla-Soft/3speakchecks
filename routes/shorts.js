const express = require('express');
const router = express.Router();
const { getDb } = require('../utils/db');
const { feedAgeMatch } = require('../utils/feedAge');
const { unavailableMatch } = require('../utils/unavailable');
const { hiddenFromFeedMatch, isExpiredStory } = require('../utils/hiddenFromFeed');
const { isNsfwAllowed, nsfwFilterHiveTags } = require('../utils/filters');
const { hiddenListSync } = require('../utils/hiddenCreators');
const { HIDDEN_AUTHORS, SHORT_SORT_INTERVAL, REWARD_WEIGHT, RESHARE_WEIGHT, ENABLE_MONGO_WRITES, RELATED_TOPIC_MULT, SHORTS_WINDOW_DAYS, SHORTS_FOLLOW_WINDOW_DAYS, SHORTS_RECENCY_BOOST, SHORTS_RECENCY_HALFLIFE_H } = require('../utils/config');
const { recencyBoost, ageHours } = require('../utils/discoverScore');
const { fetchHiveRewards, fetchLivePageData, fetchFollowerCounts, hiveReputationToScore, mulberry32, getFollowingList, reputationCache } = require('../utils/hive');
const { sortedShortsCache, SORTED_SHORTS_CACHE_TTL, getCachedViews, setCachedViews } = require('../utils/cache');
const { INTEREST_MULTIPLIER, parseInterests, fetchTranscriptionTags, normalizeTags, tagsMatchInterests } = require('../utils/interests');
const { getUserFilters, applyUserFilters, excludeHiddenCreators } = require('../utils/userFilters');
const { wantsHideWatched } = require('../utils/feedRank');
const { wantsHideAi, dropAiDocs } = require('../utils/aiFilter');
const { activeChannelsOf } = require('../utils/memberships');
const { checkPrivateRead } = require('../utils/privateReads');
const { getWinners } = require('../utils/effectiveTags');
const { applyRetention } = require('../utils/retentionRank');
const { getCurationCounts, curationBoost, keyOf, EMPTY } = require('../utils/curation');
const { getFollowSet, applyFollowBoost } = require('../utils/followBoost');
const { getPremiumSet, applyPremiumBoost } = require('../utils/premiumBoost');
const { getHelperMap, applyHelperBoost } = require('../utils/helperBoost');
const { getShortsPool } = require('../utils/feedPools');
const { checkedEntryKeys } = require('../utils/shortsChallenge');
const { parseChannelSort, sortChannelList } = require('../utils/channelSort');

// Endpoint to get shorts feed (original)
router.get('/shorts', async (req, res) => {
    try {
        const db = getDb();
        // Extract pagination parameters
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
        const skip = (page - 1) * limit;
        const appFilter = req.query.app; // optional frontend_app filter

        // Query the embed-video collection
        const embedVideoCollection = db.collection('embed-video');

        // Build query for published shorts from last 7 days
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

        const query = {
            short: true,
            status: 'published',
            processed: true,
            listed_on_3speak: { $ne: false }, // hide unlisted shorts (matches the video feeds)
            embed_url: { $exists: true, $ne: null },
            createdAt: { $gte: sevenDaysAgo },
            owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
            ...unavailableMatch(), ...hiddenFromFeedMatch(),
            ...nsfwFilterHiveTags(req)
        };

        // Add optional app filter
        if (appFilter) {
            query.frontend_app = appFilter;
            console.log(`Fetching shorts for app: ${appFilter}`);
        }

        // Creators this viewer dismissed (only when ?currentuser= is sent; additive).
        await excludeHiddenCreators(db, query, req.query.currentuser);

        // Fetch recent shorts (last 7 days) sorted by newest first
        const shortsData = await embedVideoCollection
            .find(query)
            .sort({ createdAt: -1 })
            .toArray();

        // Deduplicate: Keep only the most recent short for each user+thumbnail combination
        const seenVideos = new Map();
        const deduplicatedShorts = [];

        for (const short of shortsData) {
            const dedupeKey = `${short.owner}|${short.thumbnail_url || 'no-thumb'}`;
            if (!seenVideos.has(dedupeKey) || !short.thumbnail_url) {
                seenVideos.set(dedupeKey, short);
                deduplicatedShorts.push(short);
            }
        }

        // Randomize the order using Fisher-Yates shuffle
        for (let i = deduplicatedShorts.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [deduplicatedShorts[i], deduplicatedShorts[j]] = [deduplicatedShorts[j], deduplicatedShorts[i]];
        }

        // Apply pagination to randomized results
        const paginatedShorts = deduplicatedShorts.slice(skip, skip + limit);

        // Get view counts with caching
        const shorts = await Promise.all(
            paginatedShorts.map(async (short) => {
                const key = `${short.owner}/${short.permlink}`;
                let views = getCachedViews(key);
                if (views === null) {
                    views = short.views ?? 0;
                    setCachedViews(key, views);
                }
                return {
                    owner: short.owner,
                    permlink: short.permlink,
                    frontend_app: short.frontend_app,
                    views: views,
                    createdAt: short.createdAt,
                    thumbnail_url: short.thumbnail_url,
                    embed_url: short.embed_url,
                    embed_title: short.embed_title,
                    // A live 24h story: the player shows a "Story" badge with time left.
                    ...(short.story === true ? { story: true, story_expires_at: short.story_expires_at } : {}),
                    // false only when explicitly unlisted; lets the owner's profile badge it.
                    listed_on_3speak: short.listed_on_3speak !== false,
                    unlisted: short.listed_on_3speak === false
                };
            })
        );

        const total = deduplicatedShorts.length;
        const totalPages = Math.ceil(total / limit);

        res.json({
            success: true,
            page: page,
            limit: limit,
            total: total,
            totalPages: totalPages,
            app: appFilter || 'all',
            shorts: shorts
        });

    } catch (error) {
        console.error('Error fetching shorts:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// How long a short keeps its creator in the stories row above the feeds.
const SHORTS_ROW_DAYS = Number(process.env.SHORTS_ROW_DAYS) > 0 ? Number(process.env.SHORTS_ROW_DAYS) : 3;

// Endpoint to get shorts "stories" — creators with unseen shorts in the past SHORTS_ROW_DAYS (3) days, grouped by creator
// Returns a list of creators with their unseen short count, plus whether the current user posted a short recently
router.get('/shorts/stories', async (req, res) => {
    try {
        const db = getDb();
        const currentuser = req.query.currentuser; // optional: logged-in user
        const appFilter = req.query.app; // optional frontend_app filter

        const embedVideoCollection = db.collection('embed-video');

        // Fetch published shorts from the last SHORTS_ROW_DAYS days
        const since = new Date(Date.now() - SHORTS_ROW_DAYS * 24 * 60 * 60 * 1000);

        const query = {
            short: true,
            status: 'published',
            processed: true,
            listed_on_3speak: { $ne: false }, // hide unlisted shorts (matches the video feeds)
            embed_url: { $exists: true, $ne: null },
            createdAt: { $gte: since },
            owner: { $nin: [...HIDDEN_AUTHORS, ...hiddenListSync()] },
            ...unavailableMatch(), ...hiddenFromFeedMatch(),
            ...nsfwFilterHiveTags(req)
        };

        if (appFilter) {
            query.frontend_app = appFilter;
        }

        const shortsData = await embedVideoCollection
            .find(query)
            .sort({ createdAt: -1 })
            .toArray();

        // Deduplicate: keep only the most recent short per owner+thumbnail
        const seenVideos = new Map();
        const deduplicatedShorts = [];
        for (const short of shortsData) {
            const dedupeKey = `${short.owner}|${short.thumbnail_url || 'no-thumb'}`;
            if (!seenVideos.has(dedupeKey) || !short.thumbnail_url) {
                seenVideos.set(dedupeKey, short);
                deduplicatedShorts.push(short);
            }
        }

        // Filter out low-reputation authors (reuse cached reputation data)
        const filteredShorts = deduplicatedShorts.filter(short => {
            if (short.embed_url) {
                const parts = short.embed_url.replace(/^@/, '').split('/');
                const cachedRep = reputationCache.get(parts[0]);
                if (cachedRep && cachedRep.reputation <= 15) return false;
            }
            return true;
        });

        const getHivePermlink = (s) => {
            if (s.embed_url) {
                const parts = s.embed_url.replace(/^@/, '').split('/');
                if (parts.length === 2) return parts[1];
            }
            return s.permlink;
        };

        // Drop dismissed shorts / dismissed creators — ALWAYS, they aren't a toggle.
        let unwatchedShorts = filteredShorts;
        if (currentuser) {
            const uf = await getUserFilters(db, currentuser);
            unwatchedShorts = applyUserFilters(unwatchedShorts, uf,
                (s) => ({ owner: s.owner, permlink: getHivePermlink(s) }));
        }

        // The viewer's "Hide AI-generated" setting (?hideai=1). The row only carries
        // creators, so the browser cannot filter it: a creator whose recent shorts
        // are all AI-flagged must drop out here. Their own shorts never count.
        if (wantsHideAi(req)) {
            unwatchedShorts = await dropAiDocs(db, unwatchedShorts,
                { keep: (s) => !!currentuser && s.owner === currentuser });
        }

        // Then hide already-watched, but ONLY when that preference is on. The
        // frontend now always sends ?currentuser= (so dismissals apply), so this
        // must key off ?hidewatched= rather than the mere presence of currentuser.
        if (currentuser && wantsHideWatched(req)) {
            const watchHistoryCollection = db.collection('watch_history');
            const idsToCheck = unwatchedShorts.map(s => `${currentuser}:${s.owner}:${getHivePermlink(s)}`);
            const watchedEntries = await watchHistoryCollection
                .find({ _id: { $in: idsToCheck } }, { projection: { _id: 1 } })
                .toArray();
            const watchedSet = new Set(watchedEntries.map(w => w._id));
            unwatchedShorts = unwatchedShorts.filter(s => !watchedSet.has(`${currentuser}:${s.owner}:${getHivePermlink(s)}`));
        }

        // Group by creator and count unseen shorts
        const creatorMap = new Map();
        for (const short of unwatchedShorts) {
            if (!creatorMap.has(short.owner)) {
                creatorMap.set(short.owner, { username: short.owner, unseen_count: 0 });
            }
            creatorMap.get(short.owner).unseen_count++;
        }

        // Sort creators by unseen_count descending
        const creators = [...creatorMap.values()].sort((a, b) => b.unseen_count - a.unseen_count);

        // Check if currentuser has posted a short in the same window + get following list
        let currentUserHasShort = false;
        if (currentuser) {
            const [userShort, followingList] = await Promise.all([
                embedVideoCollection.findOne({
                    short: true,
                    status: 'published',
                    owner: currentuser,
                    createdAt: { $gte: since }
                }),
                getFollowingList(currentuser)
            ]);
            currentUserHasShort = !!userShort;

            // Mark each creator with followed status
            const followingSet = new Set(followingList || []);
            for (const creator of creators) {
                creator.followed = followingSet.has(creator.username);
            }
        }

        res.json({
            success: true,
            currentUserHasShort,
            creators
        });

    } catch (error) {
        console.error('Error fetching shorts stories:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Endpoint to get all shorts by a specific user, sorted by date descending
// Same response shape as /shortssorted but no weighted scoring, no time window, no dedup
// A short's `## Title` first line (the frontend's utils/shortTitle.js), for
// sorting a channel's shorts by title. No such line: ''.
function shortHeadingOf(body) {
    const first = String(body || '').split(/\r?\n/).find((l) => l.trim());
    const m = first ? first.trim().match(/^##(?!#)[ \t]*(.*)$/) : null;
    return m ? m[1].replace(/[*_`~]+/g, '').replace(/\s+#+\s*$/, '').trim() : '';
}

router.get('/shorts/:username', async (req, res) => {
    try {
        const db = getDb();
        const { username } = req.params;
        if (!username || username.length < 1 || username.length > 50) {
            return res.status(400).json({ success: false, error: 'Invalid username' });
        }

        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
        const skip = (page - 1) * limit;

        const embedVideoCollection = db.collection('embed-video');

        // On the owner's own profile the client passes include_unlisted so their
        // unlisted shorts still appear (badged) and can be re-listed. Every other
        // surface keeps the default unlisted-hidden filter. Only for the owner
        // (utils/privateReads.js); refused, the request gets the listed ones.
        let includeUnlisted = req.query.include_unlisted === '1' || req.query.include_unlisted === 'true';
        if (includeUnlisted && (await checkPrivateRead(req, username)) === 'refused') includeUnlisted = false;

        // Count total shorts for this user
        const query = {
            short: true,
            status: 'published',
            processed: true,
            embed_url: { $exists: true, $ne: null },
            owner: username,
            ...nsfwFilterHiveTags(req)
        };
        if (!includeUnlisted) {
            query.listed_on_3speak = { $ne: false }; // hide unlisted shorts (matches the video feeds)
        }
        // Stories (routes/stories.js) are listed with the creator's shorts only while
        // they are live; once the 24h are over they would only play the expired
        // placeholder, so they drop out. ?story=1 is the story viewer asking for the
        // live stories alone.
        if (req.query.story === '1') {
            query.story = true;
            query.story_expires_at = { $gt: new Date() };
        } else {
            query.$or = [{ story: { $ne: true } }, { story_expires_at: { $gt: new Date() } }];
        }
        // Members-only Stories (routes/stories.js): the creator and their channel's
        // active members (?currentuser=) see them, nobody else.
        const viewer = String(req.query.currentuser || '').trim().toLowerCase();
        const channel = String(username).toLowerCase();
        if (viewer !== channel && !(await activeChannelsOf(db, viewer, [channel])).size) {
            query.story_members_only = { $ne: true };
        }

        // The Content tab's order (utils/channelSort.js). Newest first is Mongo's
        // own sort and page; any other order reads the creator's whole list
        // (one channel's shorts), sorts it here and pages after.
        const sort = parseChannelSort(req.query.sort);
        let total;
        let shortsData;
        let sortStats = null;
        const embedKey = (s) => {
            const parts = String(s.embed_url || '').replace(/^@/, '').split('/');
            return parts[0] && parts[1] ? `${parts[0].toLowerCase()}/${parts[1]}` : null;
        };
        if (sort === 'newest') {
            [total, shortsData] = await Promise.all([
                embedVideoCollection.countDocuments(query),
                embedVideoCollection
                    .find(query)
                    .sort({ createdAt: -1 })
                    .skip(skip)
                    .limit(limit)
                    .toArray()
            ]);
        } else {
            const all = await embedVideoCollection
                .find(query)
                .sort({ createdAt: -1 })
                .toArray();
            ({ stats: sortStats } = await sortChannelList(all, sort, {
                key: embedKey,
                date: (s) => new Date(s.createdAt || 0).getTime(),
                // A `## Title` first line is the short's title, as the cards show it.
                title: (s) => shortHeadingOf(s.hive_body) || s.hive_title || s.embed_title || '',
                views: (s) => s.views,
            }));
            total = all.length;
            shortsData = all.slice(skip, skip + limit);
        }

        const totalPages = Math.ceil(total / limit);

        if (shortsData.length === 0) {
            return res.json({
                success: true,
                page,
                limit,
                total,
                totalPages,
                sort,
                shorts: []
            });
        }

        // Extract author/permlink pairs from embed_url
        const authorPerms = shortsData
            .filter(s => s.embed_url)
            .map(s => {
                const parts = s.embed_url.replace(/^@/, '').split('/');
                return { author: parts[0], permlink: parts[1] };
            });

        // Fetch Hive rewards (for title, body, tags) and live data + followers in parallel
        const uniqueAuthors = [...new Set(authorPerms.map(ap => ap.author))];
        const [hiveRewards, liveData, followerCounts] = await Promise.all([
            fetchHiveRewards(authorPerms),
            fetchLivePageData(authorPerms),
            fetchFollowerCounts(uniqueAuthors)
        ]);

        // Assemble response
        const shorts = await Promise.all(
            shortsData.map(async (short) => {
                const viewKey = `${short.owner}/${short.permlink}`;
                let views = getCachedViews(viewKey);
                if (views === null) {
                    views = short.views ?? 0;
                    setCachedViews(viewKey, views);
                }

                const embedParts = short.embed_url ? short.embed_url.replace(/^@/, '').split('/') : null;
                const rewardData = embedParts ? (hiveRewards.get(`${embedParts[0]}/${embedParts[1]}`) || { reward: 0, title: '', body: '', tags: [] }) : { reward: 0, title: '', body: '', tags: [] };
                const live = embedParts ? (liveData.get(`${embedParts[0]}/${embedParts[1]}`) || { reward: 0, votes: 0, comments: 0, author_reputation: 25 }) : { reward: 0, votes: 0, comments: 0, author_reputation: 25 };
                const followers = embedParts ? (followerCounts.get(embedParts[0]) || 0) : 0;

                return {
                    owner: short.owner,
                    permlink: short.permlink,
                    frontend_app: short.frontend_app,
                    views: views,
                    hive_reward: live.reward || rewardData.reward,
                    hive_title: rewardData.title || short.embed_title || '',
                    hive_body: rewardData.body || '',
                    hive_tags: rewardData.tags || [],
                    hive_sound: rewardData.sound || null,
                    hive_votes: live.votes,
                    hive_comments: live.comments,
                    hive_author_reputation: live.author_reputation,
                    hive_followers: followers,
                    createdAt: short.createdAt,
                    thumbnail_url: short.thumbnail_url,
                    embed_url: short.embed_url,
                    embed_title: short.embed_title,
                    // A live 24h story: the player shows a "Story" badge with time left.
                    ...(short.story === true ? { story: true, story_expires_at: short.story_expires_at } : {}),
                    ...(short.story_members_only === true ? { membersOnly: true } : {}),
                    // false only when explicitly unlisted; lets the owner's profile badge it.
                    listed_on_3speak: short.listed_on_3speak !== false,
                    unlisted: short.listed_on_3speak === false
                };
            })
        );

        res.json({
            success: true,
            page,
            limit,
            total,
            totalPages,
            // The order applied (a checker without ?sort= support sends none).
            sort,
            shorts
        });

    } catch (error) {
        console.error('Error fetching user shorts:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Endpoint to get sorted shorts feed with reward-weighted bucket sorting
router.get('/shortssorted', async (req, res) => {
    try {
        const db = getDb();
        // Extract pagination parameters
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
        const skip = (page - 1) * limit;
        const appFilter = req.query.app; // optional frontend_app filter
        const currentuser = req.query.currentuser; // optional: filter out shorts this user already watched
        // Seed for deterministic shuffle. When the client doesn't supply one
        // we bucket by 5-minute window — same seed for everyone inside the
        // window so the sorted-list cache actually hits (was a fresh random
        // per request → cache miss every call, the full pipeline re-ran).
        const SEED_BUCKET_MS = 5 * 60 * 1000;
        const seed = req.query.seed
            ? parseInt(req.query.seed)
            : Math.floor(Date.now() / SEED_BUCKET_MS);

        // Interest weighting inputs. The token goes into the cache key so each
        // distinct interest set gets its own cached ordering (and no-interest
        // callers keep the legacy 'none' ordering — backwards compatible).
        const interestSet = parseInterests(req);
        const interestsToken = interestSet.size ? [...interestSet].sort().join(',') : 'none';

        // "My interests" feed (?onlyinterests=1): HARD-filter to shorts whose winning
        // topic is one of the caller's interests, instead of merely boosting them the
        // way Discover does. Retention still re-ranks whatever survives the filter.
        // With no interests supplied there's nothing to filter on, so it's a no-op.
        const onlyInterests = req.query.onlyinterests === '1' || req.query.onlyinterests === 'true';

        // Follow feed: only shorts from creators this user follows.
        const followedBy = String(req.query.followedby || '').trim().toLowerCase().replace(/^@/, '');
        // New-content feed: newest first, no retention re-rank, no scoring.
        const chrono = req.query.chrono === '1' || req.query.chrono === 'true';
        // Watch page: boost shorts sharing the current video's winning topic, so the
        // shorts recommended beside a video are actually about the same thing.
        const topic = String(req.query.topic || '').trim().toLowerCase();

        // A short's HIVE author (embed_url is "@author/permlink"); `owner` is the
        // uploader of the asset, which is usually but not always the same.
        const hiveAuthor = (s) => {
            if (s.embed_url) {
                const parts = s.embed_url.replace(/^@/, '').split('/');
                if (parts.length === 2) return String(parts[0]).toLowerCase();
            }
            return String(s.owner || '').toLowerCase();
        };

        const getHivePermlink = (s) => {
            if (s.embed_url) {
                const parts = s.embed_url.replace(/^@/, '').split('/');
                if (parts.length === 2) return parts[1];
            }
            return s.permlink;
        };
        const hideWatched = !!currentuser && wantsHideWatched(req);

        // Check sorted list cache. Keyed by seed+app+interests+mode, PLUS the user —
        // because the already-watched filter is baked INTO the cached list (see below)
        // and the FOLLOW BOOST is per-user, so one user's list must never be served to
        // another. `user:` is keyed on its own rather than folded into `hw:`: a caller
        // with hidewatched=0 still gets a follow-boosted list, and that list is still
        // theirs alone. The client's seed is stable for their session, so this is one
        // entry per user-session, not per request.
        const cacheKey = [
            seed,
            appFilter || 'all',
            interestsToken,
            onlyInterests ? 'only' : 'boost',
            currentuser ? `user:${currentuser}` : 'anon',
            hideWatched ? 'hw' : 'nohw',
            followedBy ? `follow:${followedBy}` : 'all',
            chrono ? 'chrono' : 'ranked',
            topic ? `topic:${topic}` : 'all',
        ].join('|');
        let sortedShorts;
        const cached = sortedShortsCache.get(cacheKey);

        if (cached && Date.now() - cached.timestamp < SORTED_SHORTS_CACHE_TTL) {
            sortedShorts = cached.list;
        } else {
            // Full pipeline: MongoDB query → dedup → rewards → filter → score → sort

            // Every published short in the window, with its Hive data, comes from a
            // pool shared by all viewers (utils/feedPools.js). The follow feed gets a
            // LONGER window: it filters the pool down to one user's following list
            // further below, and the global 14-day window leaves most users with too
            // few shorts to fill even a single rail (see SHORTS_FOLLOW_WINDOW_DAYS).
            const windowDays = followedBy ? SHORTS_FOLLOW_WINDOW_DAYS : SHORTS_WINDOW_DAYS;
            const windowStart = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
            const pool = await getShortsPool(db, windowDays, isNsfwAllowed(req));

            // What the old per-miss query filtered in Mongo, applied to the pool:
            // hidden creators (the list changes live), the optional app filter, and the
            // window edge (the pool can be a few minutes older than `windowStart`).
            if (appFilter) {
                console.log(`Fetching sorted shorts for app: ${appFilter}`);
            }
            const hidden = new Set(hiddenListSync());
            const shortsData = pool.shorts.filter((s) => !hidden.has(s.owner)
                && (!appFilter || s.frontend_app === appFilter)
                && new Date(s.createdAt) >= windowStart);

            // Deduplicate: Keep only the most recent short for each user+thumbnail combination
            const seenVideos = new Map();
            const deduplicatedShorts = [];

            for (const short of shortsData) {
                const dedupeKey = `${short.owner}|${short.thumbnail_url || 'no-thumb'}`;
                if (!seenVideos.has(dedupeKey) || !short.thumbnail_url) {
                    seenVideos.set(dedupeKey, short);
                    deduplicatedShorts.push(short);
                }
            }

            // Drop authors with reputation <= 15 (spam/low-quality), then copy: the pool
            // is shared and everything below writes scores onto these objects.
            const filteredShorts = deduplicatedShorts
                .filter((s) => !pool.lowRep.has(s))
                .map((s) => ({ ...s }));

            // All three manual votes (reshares / playlist saves / viewer tags) come from
            // the one cached curation map — keyed by HIVE author+permlink, which for a
            // short lives in embed_url. This replaces a per-request `reshares`
            // aggregation that was redundant (the map already holds the collection) and
            // counted ROWS including an author's reshares of their OWN short.
            const curationCounts = await getCurationCounts(db);
            const curationOf = (s) => curationCounts.get(keyOf(hiveAuthor(s), getHivePermlink(s))) || EMPTY;

            for (const short of filteredShorts) {
                const counts = curationOf(short);
                short.reshare_count = counts.reshares;
                short.saves = counts.saves;
                short.viewer_tags = counts.tags;
            }

            // Weighted random score sorting
            // sort_score = recencyBonus + reward * REWARD_WEIGHT + reshares * RESHARE_WEIGHT + random * remainder
            const rng = mulberry32(seed);
            const now = new Date();
            const intervalMs = SHORT_SORT_INTERVAL * 24 * 60 * 60 * 1000;
            const randomWeight = Math.max(0, 1 - REWARD_WEIGHT - RESHARE_WEIGHT);

            // Find max reward and max reshares for normalization
            const maxReward = Math.max(...filteredShorts.map(s => s.hive_reward || 0), 0.001);
            const maxReshares = Math.max(...filteredShorts.map(s => s.reshare_count || 0), 1);

            // Interest weighting (WINNER-ONLY): resolve each short's single winning
            // topic (viewer votes + auto tags) so we can boost shorts whose winner
            // matches the caller's interests.
            let shortWinners = new Map();
            if (interestSet.size || topic) {
                const autoKey = (s) => ({ author: s.owner, permlink: s.permlink });
                const hiveKey = (s) => {
                    let hp = s.permlink;
                    if (s.embed_url) {
                        const parts = s.embed_url.replace(/^@/, '').split('/');
                        if (parts.length === 2) hp = parts[1];
                    }
                    return { author: s.owner, permlink: hp };
                };
                shortWinners = await getWinners(db, filteredShorts, autoKey, hiveKey);
            }

            // "My interests" mode: keep ONLY shorts whose winning topic is an interest.
            // (Discover keeps everything and merely multiplies matches by
            // INTEREST_MULTIPLIER below.) A short with no resolved winning topic can't
            // be matched to an interest, so it is excluded here by design.
            let candidateShorts = filteredShorts;
            if (onlyInterests && interestSet.size) {
                candidateShorts = filteredShorts.filter((s) => {
                    const winner = shortWinners.get(s);
                    return !!winner && interestSet.has(winner);
                });
            }

            // Follow feed: keep only shorts by creators this user follows. Matched on
            // the HIVE author (embed_url), which is who the viewer actually follows —
            // `owner` is the asset uploader and isn't always the same account.
            if (followedBy) {
                const following = await getFollowingList(followedBy);
                const followSet = new Set((following || []).map((u) => String(u).toLowerCase()));
                candidateShorts = followSet.size
                    ? candidateShorts.filter((s) => followSet.has(hiveAuthor(s)))
                    : [];
            }

            // Assign weighted sort scores
            for (const short of candidateShorts) {
                const normalizedReward = (short.hive_reward || 0) / maxReward;
                const normalizedReshares = (short.reshare_count || 0) / maxReshares;
                const randomComponent = rng();
                // Time bucket bonus: 4 recent buckets (0-8 days) + 1 big bucket (8-14 days)
                const age = now - new Date(short.createdAt);
                const recentBuckets = Math.ceil(8 / SHORT_SORT_INTERVAL); // 4 buckets for first 8 days
                const totalBuckets = recentBuckets + 1; // +1 for the big older bucket
                let bucketIndex = Math.floor(age / intervalMs);
                if (bucketIndex >= recentBuckets) bucketIndex = recentBuckets; // collapse everything 8+ days into one bucket
                const recencyBonus = (totalBuckets - bucketIndex) / totalBuckets; // 1.0 for newest, decreasing

                short.sort_score = recencyBonus + normalizedReward * REWARD_WEIGHT + normalizedReshares * RESHARE_WEIGHT + randomComponent * randomWeight;

                // Curation: playlist saves + viewer tags. Reshares are zero-weighted —
                // they're already in the additive term above (RESHARE_WEIGHT), and
                // paying for the same act twice would double-dip.
                short.sort_score *= curationBoost(curationOf(short), { reshareWeight: 0 });

                // Continuous recency premium (SHORTS_RECENCY_BOOST): the bucket bonus
                // above is additive and gets swamped by the multipliers around it, so
                // new shorts need a multiplier of their own to lead the upper pages.
                short.sort_score *= recencyBoost(ageHours(short.createdAt), SHORTS_RECENCY_BOOST, SHORTS_RECENCY_HALFLIFE_H);

                // Boost shorts whose single winning topic matches the interests.
                if (interestSet.size || topic) {
                    const winner = shortWinners.get(short);
                    if (winner) short.winner_tag = winner;
                    if (interestSet.size && winner && interestSet.has(winner)) {
                        short.sort_score *= INTEREST_MULTIPLIER;
                    }
                    // Same topic as the video being watched. A BOOST, not a filter:
                    // a narrow topic would otherwise leave the watch page with only a
                    // handful of shorts (or none), and a partly-relevant rail beats an
                    // empty one.
                    if (topic && winner === topic) short.sort_score *= RELATED_TOPIC_MULT;
                }
            }

            // Creators the caller follows rank higher. Matched on the HIVE author —
            // who the viewer actually follows. This is a BOOST; `?followedby=` above
            // is the hard filter, and the two are independent.
            //
            // Unlike the other feeds, shorts FREEZES its ranking into a 15-minute cache.
            // A cold follow-set miss (getFollowSet warms in the background rather than
            // blocking) would therefore bake an unboosted list in for the user's whole
            // session — the seed is stable, so nothing would recompute it. So we track
            // the miss and skip writing the cache, letting the next request (a moment
            // later, with the set warm) build the real list.
            const followSet = getFollowSet(currentuser);
            const followSetPending = !!currentuser && followSet === null;
            applyFollowBoost(candidateShorts, followSet, {
                scoreField: 'sort_score',
                authorOf: hiveAuthor,
            });
            applyPremiumBoost(candidateShorts, getPremiumSet(db), {
                scoreField: 'sort_score',
                authorOf: hiveAuthor,
            });
            applyHelperBoost(candidateShorts, getHelperMap(db), {
                scoreField: 'sort_score',
                authorOf: hiveAuthor,
            });

            // Retention re-rank (bounded multiplier from the cached video-retention;
            // shorts key by owner/permlink = the asset id, same as view-durations).
            // `chrono` (the New-content rail) opts out entirely: newest-first, no
            // retention, no reward/reshare/random scoring.
            if (!chrono) {
                await applyRetention(db, candidateShorts, { scoreField: 'sort_score' });
            }

            const scoreSorted = chrono
                ? [...candidateShorts].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
                : [...candidateShorts].sort((a, b) => b.sort_score - a.sort_score);

            // This week's Shorts challenge entries the team has checked take the very
            // first spots (owner 2026-12-08), ahead of the stories, in Discover and "My
            // interests" (not the follow feed, the New rail or the watch page's topic
            // rail), and only while the viewer has NOT watched them: a watched entry
            // keeps its ranked slot, whatever the hide-watched setting. In score order,
            // and like stories exempt from the same-author rule below. Only entries
            // already in the ranked list count, so every feed filter still applies.
            let challengeLead = [];
            if (!topic && !followedBy && !chrono) {
                const entryKeys = await checkedEntryKeys(db);
                if (entryKeys.size) {
                    challengeLead = scoreSorted.filter((s) => entryKeys.has(`${s.owner}/${s.permlink}`));
                }
                if (challengeLead.length && currentuser) {
                    const idOf = (s) => `${currentuser}:${s.owner}:${getHivePermlink(s)}`;
                    const seen = await db.collection('watch_history')
                        .find({ _id: { $in: challengeLead.map(idOf) } }, { projection: { _id: 1 } })
                        .toArray()
                        .then((rows) => new Set(rows.map((w) => w._id)))
                        .catch(() => null);
                    // Watch history unreadable: no lead rather than a lead of watched ones.
                    challengeLead = seen ? challengeLead.filter((s) => !seen.has(idOf(s))) : [];
                }
            }
            const leadSet = new Set(challengeLead);

            // Live 24h stories (routes/stories.js) lead the feed, in every mode but the
            // watch page's topic rail: followed creators' stories first, then the
            // newest. They skip the same-author rule below, which DROPS a short rather
            // than moving it, so a creator's second story would vanish. Watched stories
            // still go to the back with everything else (the hideWatched freeze below).
            const isLiveStory = (s) => s.story === true && !isExpiredStory(s);
            const stories = topic ? [] : scoreSorted.filter((s) => isLiveStory(s) && !leadSet.has(s));
            const followsAuthor = (s) => (followSet && followSet.has(hiveAuthor(s)) ? 1 : 0);
            stories.sort((a, b) => (followsAuthor(b) - followsAuthor(a))
                || (new Date(b.story_expires_at) - new Date(a.story_expires_at)));
            const pinned = [...challengeLead, ...stories];
            const pinnedSet = new Set(pinned);
            const rest = pinned.length ? scoreSorted.filter((s) => !pinnedSet.has(s)) : scoreSorted;

            // Store identifiers + content data for the cache
            const cacheEntry = (short) => ({
                owner: short.owner,
                permlink: short.permlink,
                embed_url: short.embed_url,
                thumbnail_url: short.thumbnail_url,
                embed_title: short.embed_title,
                frontend_app: short.frontend_app,
                createdAt: short.createdAt,
                views: short.views,
                hive_title: short.hive_title || '',
                hive_body: short.hive_body || '',
                hive_tags: short.hive_tags || [],
                hive_sound: short.hive_sound || null,
                reshare_count: short.reshare_count || 0,
                saves: short.saves || 0,
                viewer_tags: short.viewer_tags || 0,
                // Carried through the cache so the response can expose it.
                winner_tag: short.winner_tag || null,
                // The response badges a live story and the page drops an expired one.
                ...(short.story === true ? { story: true, story_expires_at: short.story_expires_at } : {})
            });

            // Remove consecutive shorts by the same author (keep first, skip until a different author appears)
            sortedShorts = pinned.map(cacheEntry);
            let lastOwner = pinned.length ? pinned[pinned.length - 1].owner : null;
            for (const short of rest) {
                if (short.owner !== lastOwner) {
                    sortedShorts.push(cacheEntry(short));
                    lastOwner = short.owner;
                }
            }

            // FREEZE the already-watched filter into the cached list.
            //
            // This must NOT be re-evaluated per request. The user watches shorts AS
            // they swipe, so a live filter shrinks the list underneath them: page 2 is
            // fetched with skip=(page-1)*limit against a list that is now shorter, so
            // it lands PAST shorts they never saw. The feed "jumps over" one, and
            // swiping back shows that skipped short instead of the real previous one.
            //
            // Frozen here, the list a user pages through stays put for their session
            // (the cache key includes the user and their seed, which is now stable per
            // page load): shorts watched in EARLIER sessions sit behind every unwatched
            // one, while ones watched right now keep their slot — so swiping back works.
            //
            // Watched shorts are moved to the END rather than dropped, least recently
            // watched first, so a viewer who has seen the whole window replays those
            // instead of hitting a dead end (the Discover shorts feed has no fallback
            // of its own). Unwatched shorts always come first.
            if (hideWatched) {
                const watchHistoryCollection = db.collection('watch_history');
                const idOf = (s) => `${currentuser}:${s.owner}:${getHivePermlink(s)}`;
                const watchedEntries = await watchHistoryCollection
                    .find({ _id: { $in: sortedShorts.map(idOf) } }, { projection: { _id: 1, last_watched_at: 1, watched_at: 1 } })
                    .toArray();
                const watchedAt = new Map(watchedEntries.map((w) => [
                    w._id, new Date(w.last_watched_at || w.watched_at || 0).getTime() || 0,
                ]));
                const unwatched = sortedShorts.filter((s) => !watchedAt.has(idOf(s)));
                const replay = sortedShorts.filter((s) => watchedAt.has(idOf(s)))
                    .sort((a, b) => watchedAt.get(idOf(a)) - watchedAt.get(idOf(b)));
                sortedShorts = [...unwatched, ...replay];
            }

            // Cache the sorted list (evict expired entries if cache grows too large)
            if (sortedShortsCache.size >= 100) {
                const now = Date.now();
                for (const [k, v] of sortedShortsCache) {
                    if (now - v.timestamp >= SORTED_SHORTS_CACHE_TTL) sortedShortsCache.delete(k);
                }
            }
            // Don't freeze a list that's missing its follow boost (see followSetPending)
            // — 15 minutes is far too long to serve a ranking we already know is wrong.
            if (!followSetPending) {
                sortedShortsCache.set(cacheKey, { list: sortedShorts, timestamp: Date.now() });
            }
        }

        // Dismissed shorts / dismissed creators stay LIVE (not frozen): they're an
        // explicit user action and should take effect immediately. Unlike the watched
        // filter they don't change while the user is scrolling, so they remove the same
        // items from every page — a constant offset, not drift.
        if (currentuser) {
            const uf = await getUserFilters(db, currentuser);
            sortedShorts = applyUserFilters(sortedShorts, uf,
                (s) => ({ owner: s.owner, permlink: getHivePermlink(s) }));
        }

        // Apply pagination to sorted results. A 24h story can expire while the pool
        // and the sorted list above are still cached (minutes), so it is dropped from
        // the page here, AFTER slicing: the page comes back one short rather than
        // shifting every later page by one.
        const paginatedShorts = sortedShorts.slice(skip, skip + limit).filter((s) => !isExpiredStory(s));

        // Fetch all display data for this page only (live from RPC, no post-level cache)
        const pageAuthorPerms = paginatedShorts
            .filter(s => s.embed_url)
            .map(s => {
                const parts = s.embed_url.replace(/^@/, '').split('/');
                return { author: parts[0], permlink: parts[1] };
            });
        const pageUniqueAuthors = [...new Set(pageAuthorPerms.map(ap => ap.author))];
        const [liveData, followerCounts] = await Promise.all([
            fetchLivePageData(pageAuthorPerms),
            fetchFollowerCounts(pageUniqueAuthors)
        ]);

        // Get view counts with caching
        const shorts = await Promise.all(
            paginatedShorts.map(async (short) => {
                const key = `${short.owner}/${short.permlink}`;
                let views = getCachedViews(key);
                if (views === null) {
                    views = short.views ?? 0;
                    setCachedViews(key, views);
                }
                const embedParts = short.embed_url ? short.embed_url.replace(/^@/, '').split('/') : null;
                const data = embedParts ? (liveData.get(`${embedParts[0]}/${embedParts[1]}`) || { reward: 0, votes: 0, comments: 0, author_reputation: 25 }) : { reward: 0, votes: 0, comments: 0, author_reputation: 25 };
                const followers = embedParts ? (followerCounts.get(embedParts[0]) || 0) : 0;
                return {
                    owner: short.owner,
                    permlink: short.permlink,
                    frontend_app: short.frontend_app,
                    views: views,
                    hive_reward: data.reward,
                    hive_title: short.hive_title || '',
                    hive_body: short.hive_body || '',
                    hive_tags: short.hive_tags || [],
                    hive_sound: short.hive_sound || null,
                    hive_votes: data.votes,
                    hive_comments: data.comments,
                    hive_author_reputation: data.author_reputation,
                    hive_followers: followers,
                    reshare_count: short.reshare_count || 0,
                    // Resolved only when the request carries interests or a topic.
                    winner_tag: short.winner_tag || null,
                    createdAt: short.createdAt,
                    thumbnail_url: short.thumbnail_url,
                    embed_url: short.embed_url,
                    embed_title: short.embed_title,
                    // A live 24h story: the player shows a "Story" badge with time left.
                    ...(short.story === true ? { story: true, story_expires_at: short.story_expires_at } : {}),
                    // false only when explicitly unlisted; lets the owner's profile badge it.
                    listed_on_3speak: short.listed_on_3speak !== false,
                    unlisted: short.listed_on_3speak === false
                };
            })
        );

        const total = sortedShorts.length;
        const totalPages = Math.ceil(total / limit);

        // Return response
        res.json({
            success: true,
            seed: seed,
            page: page,
            limit: limit,
            total: total,
            totalPages: totalPages,
            app: appFilter || 'all',
            shorts: shorts
        });

    } catch (error) {
        console.error('Error fetching sorted shorts:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

module.exports = router;
