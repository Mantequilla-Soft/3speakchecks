const express = require('express');
// Before any route: async handlers' rejected promises go to the error middleware
// instead of crashing the process (see utils/asyncErrors.js).
const { handleRouteError } = require('./utils/asyncErrors');
const cors = require('cors');
const cron = require('node-cron');

const { PORT, TRENDING_INTERVAL_MIN, COMMUNITY_SYNC_DELAY_H, COMMUNITY_SYNC_INTERVAL_H, PROFILE_SYNC_DELAY_H, PROFILE_SYNC_INTERVAL_H, BADGE_SYNC_INTERVAL_H, THUMBNAIL_SYNC_ENABLED, THUMBNAIL_SYNC_INTERVAL_MIN, THUMBNAIL_FRAME_ENABLED, THUMBNAIL_FRAME_INTERVAL_MIN, VIDEO_HIVE_SYNC_ENABLED, VIDEO_HIVE_SYNC_INTERVAL_MIN, DURATION_SYNC_ENABLED, DURATION_SYNC_INTERVAL_MIN, AD_INVENTORY_ENABLED, AD_INVENTORY_INTERVAL_H, BACKGROUND_JOBS, LIVE_NOTIFY_ENABLED } = require('./utils/config');
const { connectToMongo, getDb } = require('./utils/db');
const { calculateAndFlagTrendingVideos } = require('./services/trending');
const { syncHiveCommunities } = require('./services/communitySync');
const { syncHiveProfiles } = require('./services/profileSync');
const badgeSync = require('./services/badgeSync');
const { denormalizeCommunityTitles } = require('./services/communityDenorm');
const { startTagSyncWatcher } = require('./services/tagSync');
const { syncAudioHiveLinks, syncAudioPostTitles } = require('./services/audioHiveSync');
const { syncEmbedCategories } = require('./services/embedCategorySync');
const { syncThumbnails } = require('./services/thumbnailSync');
const { generateFrameThumbnails } = require('./services/thumbnailFrame');
const { syncVideoHiveLinks } = require('./services/videoHiveSync');
const { syncAllDurations } = require('./services/durationSync');
const { syncPremiumFromSubs } = require('./services/premiumSubsSync');
const { schedule: scheduleCollectSubs } = require('./services/collectSubscriptions');
const { schedule: scheduleVerifiedFollow } = require('./services/verifiedFollow');
const { schedule: schedulePointsAwards } = require('./services/pointsAwards');
const { schedule: scheduleAudioPayouts } = require('./services/audioPayouts');
const { schedule: scheduleListenConsolidation } = require('./services/listenConsolidation');
const { schedule: scheduleScheduledPosts } = require('./services/scheduledPosts');
const { schedule: scheduleWatchRetention } = require('./services/watchRetention');
const { scheduleRetention } = require('./services/retention');
const adInventory = require('./services/adInventory');
const adPaymentWatch = require('./services/adPaymentWatch');
const susScan = require('./services/susScan');
const podpingFeeds = require('./services/podpingFeeds');
const lightningSupports = require('./services/lightningSupports');
const podcastFeeds = require('./services/podcastFeeds');
const adPayouts = require('./services/adPayouts');
const adCreativeSync = require('./services/adCreativeSync');
const adTts = require('./utils/adTts');
const adSettings = require('./utils/adSettings');
const { scheduleDiscover } = require('./services/discover');
const { scheduleCommentCounts } = require('./services/commentCounts');
const { scheduleEngagementSync } = require('./services/engagementSync');
const { scheduleHelperScores } = require('./services/helperScore');

// Routes
const healthRoutes = require('./routes/health');
const searchRoutes = require('./routes/search');
const userRoutes = require('./routes/user');
const videosRoutes = require('./routes/videos');
const shortsRoutes = require('./routes/shorts');
const audioRoutes = require('./routes/audio');
const feedsRoutes = require('./routes/feeds');
const watchedFeedRoutes = require('./routes/watchedFeed');
const rssRoutes = require('./routes/rss');
const pushRoutes = require('./routes/push');
const incubationRoutes = require('./routes/incubation');
const pushNotify = require('./services/pushNotify');
const pushHive = require('./services/pushHive');
const webPush = require('./utils/webPush');
const verifyRoutes = require('./routes/verify');
const scheduledPostsRoutes = require('./routes/scheduledPosts');
const communitiesRoutes = require('./routes/communities');
const promoteRoutes = require('./routes/promote');
const analyticsRoutes = require('./routes/analytics');
const userFiltersRoutes = require('./routes/userFilters');
const viewerTagsRoutes = require('./routes/viewerTags');
const leaderboardRoutes = require('./routes/leaderboard');
const gdprRoutes = require('./routes/gdpr');
const gdprAdminRoutes = require('./routes/gdprAdmin');
const snapsRoutes = require('./routes/snaps');
const playlistsFeedRoutes = require('./routes/playlistsFeed');
const reviewsRoutes = require('./routes/reviews');
const reportsRoutes = require('./routes/reports');
const streamStatsRoutes = require('./routes/streamStats');
const subtitleProxyRoutes = require('./routes/subtitleProxy');
const subtitleEditRoutes = require('./routes/subtitleEdit');
const advertiseRoutes = require('./routes/advertise');
const adCampaignRoutes = require('./routes/adCampaigns');
const adSelfPromoRoutes = require('./routes/adSelfPromo');
const adServeRoutes = require('./routes/adServe');
const badgeRoutes = require('./routes/badges');
const announcementRoutes = require('./routes/announcements');

const app = express();

// Middleware
app.use(cors());
// express.json(), except for the few routes that parse a larger body themselves.
app.use(require('./utils/jsonBody').jsonBody);

// Serve static files (XSL stylesheet for RSS feed viewer, etc.)
app.use(express.static('public'));

// Public GET reads from the Mongo mirror next to this instance (MONGO_READ_TAGS);
// a no-op when that is unset. Before every route. See utils/dbRouting.js.
app.use(require('./utils/dbRouting').mirrorReads);


// Drop the full post `body`/`description` from feed LIST responses — cards never
// read them and they were ~79% of the payload (94KB → 9KB brotli on a 50-item
// feed). Mounted per-path, NOT globally: single-video detail routes
// (/videodetails, /api/video) must keep returning a body. See utils/slimFeed.js.
const { slimFeed, makeSlimFeed, SHORTS_HEAVY_FIELDS } = require('./utils/slimFeed');
app.use('/feeds', slimFeed);                       // every /feeds/* route is a list
app.use(['/feed', '/videos/tag'], slimFeed);       // list routes inside the videos router
// Shorts keep `hive_body` — it's their visible caption, not dead weight.
app.use(['/shorts', '/shortssorted'], makeSlimFeed(SHORTS_HEAVY_FIELDS));

// Stamp payout/vote/comment counts onto feed list items from our own `video-stats`
// cache, so browsers no longer fetch them from Hive per card. No-op unless
// VIDEO_STATS_ENABLED. Same list paths as slimFeed above.
const { videoStatsMiddleware, scheduleVideoStats } = require('./services/videoStats');
app.use('/feeds', videoStatsMiddleware);
app.use(['/feed', '/videos/tag'], videoStatsMiddleware);

// Mount routes
app.use('/', healthRoutes);
app.use('/search', searchRoutes);
app.use('/', userRoutes);
app.use('/', videosRoutes);
app.use('/', promoteRoutes);
app.use('/', shortsRoutes);
app.use('/audio/listen', require('./routes/audioListen')); // listening time for all audio, like video watch time
app.use('/audio', audioRoutes);
app.use('/sounds', require('./routes/sounds')); // sound pages: a sound and the Shorts using it (before the streamStats gate)
app.use('/feeds', require('./routes/continueWatching')); // POST /feeds/continue-watching (+ /hide), the home strip
app.use('/feeds', require('./routes/spotlight')); // GET /feeds/spotlight, the home spotlight bought with points
app.use('/feeds', feedsRoutes);
app.use('/feeds', watchedFeedRoutes);              // /feeds/watched/:username (history as cards)
app.use('/rss', rssRoutes);
app.use('/client-errors', require('./routes/clientErrors')); // frontend route-error reports (before the streamStats gate)
app.use('/verify', verifyRoutes);
app.use('/scheduled-posts', scheduledPostsRoutes);
app.use('/premieres', require('./routes/premieres')); // premiere countdown, Notify me, live chat; before the streamStats gate
app.use('/', communitiesRoutes);
app.use('/', analyticsRoutes);
app.use('/', require('./routes/galaxy')); // galaxy follow graph from HafSQL; before the streamStats gate
app.use('/', gdprRoutes);
app.use('/gdpr-admin', gdprAdminRoutes);
app.use('/', userFiltersRoutes);
app.use('/', viewerTagsRoutes);
app.use('/', leaderboardRoutes);
app.use('/', snapsRoutes);
app.use('/', playlistsFeedRoutes);
app.use('/', reviewsRoutes);
app.use('/', reportsRoutes);
// Mounted BEFORE streamStatsRoutes: that router's auth gate (routes/streamStats.js)
// is registered with router.use() and no path, so it unconditionally 401s every
// request that reaches it — including ones meant for routes mounted after it.
// Ordering this route first sidesteps that instead of touching streamStats.js.
app.use('/', subtitleProxyRoutes);
app.use('/', subtitleEditRoutes);          // author caption edits; same ordering rule (before streamStats)
app.use('/', require('./routes/commentPins')); // author pins comments on own video; same ordering rule
app.use('/podcasts', require('./routes/podcasts')); // outside podcast feeds (External on /audio); same ordering rule (before streamStats)
app.use('/', require('./routes/supports'));    // every tip on a video (profile Supporters); same ordering rule
app.use('/', require('./routes/cardReach'));   // cards seen / opened per surface, creator stats reach; same ordering rule
app.use('/', require('./routes/commentInbox')); // creator comment inbox (vouched); same ordering rule
app.use('/', require('./routes/askBot'));  // Ask 3Speak chat bot (vouched, streamed); same ordering rule
app.use('/', require('./routes/clipIdeas'));  // Shorts from this video: clip ranges for the owner (vouched); same ordering rule
app.use('/', require('./routes/derived'));    // "Made from this": clips, audiograms, remixes, reactions of a post; same ordering rule
app.use('/', require('./routes/moments'));    // Moments: parts of videos saved into stashes; same ordering rule
app.use('/', require('./routes/helper'));     // helper score of one account (profile popup); same ordering rule
app.use('/', require('./routes/scripts'));    // Scripts: plan videos from idea to upload, + /script-plan, the content plan's rhythm (vouched); same ordering rule
app.use('/', require('./routes/ideaShorts')); // Ideas: idea shorts for the shorts feed and the Ideas tab, seen marks (vouched); same ordering rule
app.use('/', require('./routes/creatorEarnings')); // creator earnings per day and source; same ordering rule
app.use('/', require('./routes/curation'));    // GET /curation/:user, the curator page; same ordering rule
app.use('/', require('./routes/boosts'));      // GET /boosts/:author/:permlink, a post's boost wall; same ordering rule
app.use('/', require('./routes/shareBounties')); // Share & earn: funded videos, sharer stats, funding claim; same ordering rule
app.use('/', require('./routes/shortsChallenges')); // weekly Shorts challenge + team review (admin); same ordering rule
app.use('/', require('./routes/publishQuota')); // GET /publish-quota/:owner, the daily publish limit; same ordering rule
app.use('/', require('./routes/pointsGrant')); // PUT /points/grant (+ /check), the points shop items; same ordering rule
app.use('/', require('./routes/points'));      // 3Speak Points core: balances, history, transfers, spends, /points/internal/* (POINTS_ENABLED); same ordering rule
app.use('/', require('./routes/pointsAwards')); // 3Speak Points awards, daily, pwa, streak, quests, events, bell (POINTS_ENABLED); same ordering rule
app.use('/', require('./routes/pointsShop')); // 3Speak Points shop, cosmetics, supporters, requests, spotlight (POINTS_ENABLED); same ordering rule
app.use('/', require('./routes/pointsShopInternal')); // the shop for hangouts' room routes (POINTS_INTERNAL_SECRET); same ordering rule
app.use('/', require('./routes/pointsPromote')); // promote a video with points; same ordering rule
app.use('/', require('./routes/proGift')); // a Pro member gifts a Pro day pass (GET/POST /points/pro/gift); same ordering rule
app.use('/', require('./routes/shareBountyPoints')); // put points into a Share & earn pool (POINTS_ENABLED); same ordering rule
app.use('/', require('./routes/pointsMemberships')); // pay memberships, playlists and posts with points; same ordering rule
app.use('/advertise', advertiseRoutes);   // same reason as above: must precede streamStatsRoutes
app.use('/advertise', adCampaignRoutes);  // booking + payment, same mount, same ordering rule
app.use('/advertise', adSelfPromoRoutes); // a creator promoting their OWN video, same mount
// Ad SERVING lives at /m, deliberately not under /advertise: every URL the browser
// fetches during playback has to be indistinguishable from ordinary streaming, and
// a path containing "advertise" is the easiest possible thing for a filter list to
// match. See the header of routes/adServe.js.
app.use('/m', adServeRoutes);
app.use('/push', pushRoutes);             // same ordering rule as above
app.use('/incubation', incubationRoutes); // same ordering rule as above
app.use('/badges', badgeRoutes);          // same ordering rule as above
app.use('/', announcementRoutes);         // same ordering rule as above
app.use('/', require('./routes/stories')); // 24h stories row + follower notifications; same ordering rule
app.use('/pulse', require('./routes/pulse')); // Video Pulse hot set (#93); same ordering rule
app.use('/', require('./routes/polls'));   // poll votes on community snaps (one per account); same ordering rule
app.use('/', require('./routes/collabs')); // collab post invites (accept / decline); same ordering rule
app.use('/', require('./routes/notify'));  // per-creator notification levels + the bell's "went live" feed; same ordering rule
app.use('/', require('./routes/memberships')); // channel memberships (MEMBERSHIPS_ENABLED); same ordering rule
// GET /points/:channel (older clients): AFTER every other points router, its
// parameter would shadow GET /points/<word>; still before the streamStats gate.
app.use('/', require('./routes/pointsChannel'));
app.use('/', streamStatsRoutes);

// Last: any error a route did not answer itself becomes a JSON 500.
app.use(handleRouteError);

// Track whether heavy sync tasks are running
let syncRunning = false;

// Start server
async function startServer() {
    await connectToMongo();

    // Warm the hidden-creators set on boot so the very first feed/search/watch
    // request is already filtered (the sync accessors otherwise warm lazily on the
    // first hit, leaving a sub-second fail-open window after a restart).
    require('./utils/hiddenCreators').getHiddenSet().catch(() => {});
    // @hiveio's Hive blacklist, part of that set: read it from Hive now and keep it
    // fresh (utils/hiveBlacklist.js). Until Hive answers, its seed list applies.
    require('./utils/hiveBlacklist').start();

    // Build the trending / new / shorts candidate pools now and keep them fresh, so
    // no viewer waits on a cold one (each costs seconds of Mongo + Hive to build).
    require('./utils/feedPools').startFeedPoolWarmer(getDb);

    // ── Per-process jobs: EVERY instance runs these. They fill this process's own
    // memory (rates, queues, hot set) that its routes answer from; what they write to
    // Mongo is an idempotent cache upsert, harmless when two instances do it.
    //
    // Platform rate defaults live in Mongo so a price can change without a restart.
    // Loaded before anything can quote: platformRate() falls back to the compiled
    // default until this resolves, so a slow first read prices at the built-in rate
    // rather than at zero, but there is no reason to serve even one quote that way.
    adSettings.schedule()
        .then(() => console.log('Ad platform rates loaded'))
        .catch((e) => console.error('[ad-settings] initial load:', e.message));

    // Engagement affinity: per-viewer "whose videos do I engage with, and about
    // what" for the discover/interests boost. DEMAND-SEEDED — the queue is filled by
    // viewers who actually request a feed, so Hive load tracks real traffic rather
    // than the size of the user table. In-process, like commentCounts below. The
    // queue is per process, so each instance drains what its own viewers asked for.
    scheduleEngagementSync();

    // Feed card stats (payout/votes/comments): drain the lazily-built refresh queue
    // from Hive into `video-stats`. Populated by what the feeds actually serve —
    // see services/videoStats.js. No-op unless VIDEO_STATS_ENABLED. Per-process
    // queue, as above.
    scheduleVideoStats();

    // Pulse hot set: old videos being watched again, for Video Pulse to restore to a
    // hotnode (#93). Read-only, in memory. No-op unless PULSE_HOTSET_ENABLED.
    require('./services/pulseHotSet').schedulePulseHotSet();

    // Outside podcast feeds: a worker thread polls every followed feed every 30 min,
    // and podping announces channel feeds that gained an episode (a no-op while the
    // local podping-hivepinger is not up). The worker also answers this instance's
    // routes (probe a followed feed, episode notes), so every instance spawns it;
    // the polling, gc and podping run on the background-jobs instance only.
    podcastFeeds.start({ shared: BACKGROUND_JOBS });

    // Datacenter IP ranges for the ad server (utils/datacenterIp.js): refresh the
    // checker's own copy daily. EVERY instance, replicas too: each box reads its own
    // file, and without one the ad gate fails open. Fetch-only, writes no shared data.
    require('./services/ipRanges').start();

    // 3Speak Points (POINTS_ENABLED): routes answer on every instance; the timers
    // (mint queue, chain log, spend follower...) run only where POINTS_WRITER=true,
    // a choice of its own so Helsinki and the US never both run them.
    if (require('./services/points/config').pointsEnabled()) {
        require('./services/points/core').startPointsCore();
        if (!require('./services/points/timers').startPointsTimers()) console.log('[Points] not the points writer: routes only');
    }

    // ── Shared jobs: ONE instance only. Everything below writes shared data, moves
    // money or broadcasts to Hive (payouts, scheduled posts, follows, syncs, scans),
    // so a second instance on the same Mongo would do all of it twice. Replicas set
    // BACKGROUND_JOBS=false and stop here.
    if (!BACKGROUND_JOBS) {
        console.log('BACKGROUND_JOBS=false: replica instance, serving requests only (no payouts, broadcasts, syncs or scans)');
        listen();
        return;
    }

    // GDPR request retention. A closed request still holds the requester's email +
    // message. We keep it a short window after fulfilment (audit / appeal) then
    // delete it — otherwise, for someone whose data we just ERASED, we'd be sitting
    // on their contact details again. Daily at 04:45.
    const GDPR_REQUEST_RETENTION_DAYS = parseInt(process.env.GDPR_REQUEST_RETENTION_DAYS, 10) || 30;
    const purgeClosedGdprRequests = async () => {
        try {
            const cutoff = new Date(Date.now() - GDPR_REQUEST_RETENTION_DAYS * 24 * 60 * 60 * 1000);
            const res = await getDb().collection('gdpr-requests')
                .deleteMany({ status: 'done', closedAt: { $lt: cutoff } });
            if (res.deletedCount) console.log(`[gdpr] purged ${res.deletedCount} closed request(s) older than ${GDPR_REQUEST_RETENTION_DAYS}d`);
        } catch (e) {
            console.error('[gdpr] closed-request retention cleanup failed:', e.message);
        }
    };
    purgeClosedGdprRequests(); // once on boot, then daily
    cron.schedule('45 4 * * *', purgeClosedGdprRequests);
    console.log(`GDPR closed-request retention: delete ${GDPR_REQUEST_RETENTION_DAYS}d after close (daily 04:45)`);

    // Start change stream watcher to keep hive_tags_lower in sync
    startTagSyncWatcher();

    // Initialize trending videos on startup
    console.log('Initializing trending videos...');
    await calculateAndFlagTrendingVideos();

    // Schedule trending calculation (skip if a sync is running)
    cron.schedule(`*/${TRENDING_INTERVAL_MIN} * * * *`, () => {
        if (syncRunning) {
            console.log('Skipping trending calculation — sync in progress');
            return;
        }
        console.log('Running scheduled trending calculation...');
        calculateAndFlagTrendingVideos();
    });
    console.log(`Trending calculation scheduled every ${TRENDING_INTERVAL_MIN} minutes`);

    // Sync communities (delayed after startup, then on interval)
    const commDelayMs = COMMUNITY_SYNC_DELAY_H * 60 * 60 * 1000;
    const commIntervalMs = COMMUNITY_SYNC_INTERVAL_H * 60 * 60 * 1000;
    setTimeout(() => {
        const runCommunitySync = async () => {
            syncRunning = true;
            console.log('Running community sync...');
            try {
                await syncHiveCommunities();
                await denormalizeCommunityTitles();
            } catch (err) {
                console.error('Community sync error:', err);
            } finally {
                syncRunning = false;
            }
        };
        runCommunitySync();
        setInterval(runCommunitySync, commIntervalMs);
    }, commDelayMs);
    console.log(`Community sync scheduled every ${COMMUNITY_SYNC_INTERVAL_H}h (first run in ${COMMUNITY_SYNC_DELAY_H}h)`);

    // Sync profiles (delayed after startup, then on interval)
    const profDelayMs = PROFILE_SYNC_DELAY_H * 60 * 60 * 1000;
    const profIntervalMs = PROFILE_SYNC_INTERVAL_H * 60 * 60 * 1000;
    setTimeout(() => {
        const runProfileSync = async () => {
            syncRunning = true;
            console.log('Running profile sync...');
            try {
                await syncHiveProfiles();
            } catch (err) {
                console.error('Profile sync error:', err);
            } finally {
                syncRunning = false;
            }
        };
        runProfileSync();
        setInterval(runProfileSync, profIntervalMs);
    }, profDelayMs);
    console.log(`Profile sync scheduled every ${PROFILE_SYNC_INTERVAL_H}h (first run in ${PROFILE_SYNC_DELAY_H}h)`);

    // Badge index. Runs SOON after boot rather than on a long delay like the
    // community sync: the directory is served straight from these rows, so an
    // empty or stale index is a visibly empty page, not just slower data.
    const badgeIntervalMs = BADGE_SYNC_INTERVAL_H * 60 * 60 * 1000;
    let badgeRunning = false;
    const runBadgeSync = async () => {
        if (badgeRunning) return;          // an hourly pass must never overlap itself
        badgeRunning = true;
        try {
            await badgeSync.runOnce();
        } finally {
            badgeRunning = false;
        }
    };
    setTimeout(runBadgeSync, 60 * 1000);
    setInterval(runBadgeSync, badgeIntervalMs);
    console.log(`Badge index scheduled every ${BADGE_SYNC_INTERVAL_H}h (first run in 1m)`);

    // Sync audio → Hive post links (delayed 2min, then every 30min)
    // Then give the linked rows their post's title.
    const runAudioHiveSync = () => syncAudioHiveLinks()
        .catch(err => console.error('Audio Hive sync error:', err))
        .then(() => syncAudioPostTitles())
        .catch(err => console.error('Audio title sync error:', err));
    setTimeout(() => {
        runAudioHiveSync();
        setInterval(() => {
            if (syncRunning) return;
            runAudioHiveSync();
        }, 30 * 60 * 1000);
    }, 2 * 60 * 1000);
    console.log('Audio-Hive link + title sync scheduled every 30min (first run in 2min)');

    // Resolve & persist the Hive community (category) on embed-video docs so
    // /feeds/community/* can filter reliably (first run in 1min, then every 15min).
    setTimeout(() => {
        syncEmbedCategories().catch(err => console.error('Embed category sync error:', err));
        setInterval(() => {
            if (syncRunning) return;
            syncEmbedCategories().catch(err => console.error('Embed category sync error:', err));
        }, 15 * 60 * 1000);
    }, 60 * 1000);
    console.log('Embed category sync scheduled every 15min (first run in 1min)');

    // 🏁 New Shorts challenge entries to the team's Discord (off without
    // SHORTS_CHALLENGE_DISCORD_WEBHOOK). See services/shortsChallengeNotify.js.
    require('./services/shortsChallengeNotify').start();

    // Backfill thumbnail_url from the Hive post for docs the upstream publisher
    // left empty (livestream VODs, third-party embed-API uploads) — without it
    // the card falls back to a constructed img.3speak.tv URL that 404s.
    if (THUMBNAIL_SYNC_ENABLED) {
        const thumbIntervalMs = THUMBNAIL_SYNC_INTERVAL_MIN * 60 * 1000;
        setTimeout(() => {
            syncThumbnails().catch(err => console.error('Thumbnail sync error:', err));
            setInterval(() => {
                if (syncRunning) return;
                syncThumbnails().catch(err => console.error('Thumbnail sync error:', err));
            }, thumbIntervalMs);
        }, 90 * 1000);
        console.log(`Thumbnail sync scheduled every ${THUMBNAIL_SYNC_INTERVAL_MIN}min (first run in 90s)`);
    }

    // Videos with no thumbnail anywhere get a frame of the video instead (after
    // thumbnailSync has looked at the post). Runs are serialised: one ffmpeg at a time.
    if (THUMBNAIL_FRAME_ENABLED) {
        let frameRunning = false;
        const runFrames = () => {
            if (syncRunning || frameRunning) return;
            frameRunning = true;
            generateFrameThumbnails()
                .catch(err => console.error('Frame thumbnail error:', err))
                .finally(() => { frameRunning = false; });
        };
        setTimeout(() => {
            runFrames();
            setInterval(runFrames, THUMBNAIL_FRAME_INTERVAL_MIN * 60 * 1000);
        }, 5 * 60 * 1000);
        console.log(`Frame thumbnails scheduled every ${THUMBNAIL_FRAME_INTERVAL_MIN}min (first run in 5min)`);
    }

    // Link embed-video docs to their Hive post where the external indexer left
    // hive_author/hive_permlink null. That pair is the join key for thumbnailSync,
    // embedCategorySync, commentCounts, pushNotify and the feeds, and it is what
    // /video/thumbnail matches on — so without it a creator editing a short's
    // thumbnail gets a Hive broadcast and a silent 404 on the Mongo write.
    if (VIDEO_HIVE_SYNC_ENABLED) {
        const vhsIntervalMs = VIDEO_HIVE_SYNC_INTERVAL_MIN * 60 * 1000;
        setTimeout(() => {
            syncVideoHiveLinks().catch(err => console.error('Video Hive link sync error:', err));
            setInterval(() => {
                if (syncRunning) return;
                syncVideoHiveLinks().catch(err => console.error('Video Hive link sync error:', err));
            }, vhsIntervalMs);
        }, 150 * 1000);
        console.log(`Video-Hive link sync scheduled every ${VIDEO_HIVE_SYNC_INTERVAL_MIN}min (first run in 150s)`);
    }

    // Recover embed-video.duration for videos published without one. The field is
    // client-supplied at upload and never measured on our side, so an app that omits
    // it leaves the length unknown forever — which silently removes the video from
    // every length-targeted ad campaign, and from anything else that asks how long it
    // is. Read back from the video's own HLS manifest.
    if (DURATION_SYNC_ENABLED) {
        const durIntervalMs = DURATION_SYNC_INTERVAL_MIN * 60 * 1000;
        setTimeout(() => {
            syncAllDurations().catch(err => console.error('Duration sync error:', err));
            setInterval(() => {
                if (syncRunning) return;
                syncAllDurations().catch(err => console.error('Duration sync error:', err));
            }, durIntervalMs);
        }, 120 * 1000);
        console.log(`Duration sync scheduled every ${DURATION_SYNC_INTERVAL_MIN}min (first run in 2min)`);
    }

    // Sync VSC subscription status → embed-users.premium. Runs on a
    // tight 60s cadence so the 1-day pass expires within ±1min of its
    // 24h window. Source of truth is the Okinoko Hasura indexer; worker
    // only touches rows tagged premium_source='subs' on demote so
    // manual upgrades stay sticky.
    setTimeout(() => {
        syncPremiumFromSubs().catch(err => console.error('Premium subs sync error:', err));
        setInterval(() => {
            syncPremiumFromSubs().catch(err => console.error('Premium subs sync error:', err));
        }, 60 * 1000);
    }, 30 * 1000);
    console.log('Premium subs sync scheduled every 60s (first run in 30s)');

    // Channel memberships from the same Okinoko indexer (services/channelMembershipsSync.js).
    // Off unless MEMBERSHIPS_ENABLED=true; the routes answer 404 then too.
    if (require('./utils/memberships').membershipsEnabled()) {
        const { syncChannelMemberships } = require('./services/channelMembershipsSync');
        const membershipsMs = (parseInt(process.env.MEMBERSHIPS_SYNC_INTERVAL_SEC, 10) || 120) * 1000;
        const runMemberships = () => syncChannelMemberships().catch((err) => console.error('Memberships sync error:', err));
        setTimeout(() => { runMemberships(); setInterval(runMemberships, membershipsMs); }, 40 * 1000);
        console.log(`Channel memberships sync scheduled every ${membershipsMs / 1000}s (first run in 40s)`);
    }

    // Periodic collect_subscriptions for the Pro contract. Self-gated on
    // env (THREESPEAK_PRO_USERNAME + THREESPEAK_PRO_POSTING_KEY); no-op
    // and logs "disabled" when credentials aren't configured.
    scheduleCollectSubs();

    // Verified-badge auto-follow: @VERIFIED_BADGE_ACCOUNT follows every
    // contentcreators.verified creator it isn't already following. Self-gated on
    // env (account + posting key); logs "disabled" when credentials aren't set.
    scheduleVerifiedFollow();

    // 3Speak Points awards: last month's #1 of every main leaderboard board,
    // remixes/reactions and the other finders, paid in process
    // (services/points/awards.js). Self-gated on POINTS_ENABLED + POINTS_WRITER.
    schedulePointsAwards();

    // Pay-per-listen weekly payout (period ends Sun 00:00 UTC, checked every
    // 12h with catch-up). Runs in DRY RUN until PPL_PAYOUT_ACTIVE_KEY is set.
    scheduleAudioPayouts();
    scheduleScheduledPosts();

    // Consolidate audio-listen-log rows older than 5 months: fold their counts
    // into embed-audio (archivedListens) then delete them. Keeps unpaid payable
    // rows. Set LISTEN_CONSOLIDATE_DRY_RUN=true to preview without deleting.
    scheduleListenConsolidation();

    // Delete watch-time records (view-durations/heatmaps/sessions) for videos
    // whose post date is older than 3 months (WATCH_RETENTION_DAYS).
    scheduleWatchRetention();

    // Retention ranking: score every video from its watch-duration data in a
    // worker thread every RETENTION_INTERVAL_MIN; feeds multiply their score by it.
    scheduleRetention();

    // "Someone you follow posted" push notifications. Cheap (two indexed finds
    // plus one HTTPS call per subscriber with a match), so it runs on the main
    // thread. Silent no-op until VAPID keys are configured.
    if (pushNotify && webPush.isConfigured()) {
        const pushIntervalMs = Math.max(1, parseInt(process.env.PUSH_INTERVAL_MIN, 10) || 3) * 60 * 1000;
        webPush.ensureIndexes().catch((e) => console.warn('[push] index setup:', e.message));
        setTimeout(() => {
            pushNotify.runOnce().catch((e) => console.error('[push] first run:', e.message));
            setInterval(() => pushNotify.runOnce().catch((e) => console.error('[push] run:', e.message)), pushIntervalMs);
            // Hive's own notifications (replies, mentions, follows…). Separate
            // interval: this one costs a Hive call per subscriber, so it runs
            // less often than the upload check, which is two indexed finds.
            const hiveIntervalMs = Math.max(1, parseInt(process.env.PUSH_HIVE_INTERVAL_MIN, 10) || 5) * 60 * 1000;
            pushHive.runOnce().catch((e) => console.error('[push] hive first run:', e.message));
            setInterval(() => pushHive.runOnce().catch((e) => console.error('[push] hive run:', e.message)), hiveIntervalMs);
        }, 90 * 1000);   // after boot, so it never competes with the first feed requests
        console.log(`Push notifications scheduled every ${pushIntervalMs / 60000} min`);
    } else {
        console.log('Push notifications disabled (no VAPID keys)');
    }

    // "Went live" notifications: polls the streaming servers' public /streams,
    // records each stream that went live, pushes it to followers. One row per
    // stream, so it writes shared data: background-jobs instance only.
    if (LIVE_NOTIFY_ENABLED) require('./services/liveNotify').schedule();

    // Premiere reminders: a web push to each viewer who pressed "Notify me", once,
    // when the premiere starts. Marks shared rows: background-jobs instance only.
    require('./services/premiereNotify').schedule();

    // Ad inventory forecast. Reads only aggregate watch data and writes one cached
    // document; cheap enough to run on the main thread, unlike the retention worker.
    if (AD_INVENTORY_ENABLED) {
        const adIntervalMs = Math.max(1, AD_INVENTORY_INTERVAL_H) * 60 * 60 * 1000;
        setTimeout(() => {
            adInventory.runOnce();
            setInterval(() => adInventory.runOnce(), adIntervalMs);
        }, 2 * 60 * 1000);   // 2 min after boot, so it never competes with the first feed requests
        console.log(`Ad inventory forecast scheduled every ${AD_INVENTORY_INTERVAL_H}h (first run in 2 min)`);
    } else {
        console.log('Ad inventory forecast disabled (AD_INVENTORY_ENABLED=false)');
    }

    // Share & earn: funding scan, settlement after each bounty's window, payouts.
    // Moves money, so background-jobs instance only. Self-gated on SHARE_BOUNTIES_ENABLED.
    require('./services/shareBounties').schedule();

    // Ad payments: credit unpaid bookings whose transfer has landed, without waiting
    // for the advertiser to press "I have sent it". Main thread on purpose: claims
    // share a per-campaign lock with the claim route.
    if (adPaymentWatch.enabled()) {
        const payIntervalMs = adPaymentWatch.INTERVAL_MIN * 60 * 1000;
        setTimeout(() => {
            adPaymentWatch.runOnce();
            setInterval(() => adPaymentWatch.runOnce(), payIntervalMs);
        }, 60 * 1000);   // 1 min after boot
        console.log(`Ad payment watcher scheduled every ${adPaymentWatch.INTERVAL_MIN} min (first run in 1 min)`);
    } else {
        console.log('Ad payment watcher disabled');
    }

    // Spoken tickers: renders each ticker message to an MP3 for the audio player's
    // spots (utils/adTts.js). Idle when Piper or its voice is not on this box.
    if (adTts.enabled()) {
        setTimeout(() => {
            adTts.runOnce();
            setInterval(() => adTts.runOnce(), adTts.INTERVAL_MIN * 60 * 1000);
        }, 90 * 1000);
        console.log(`Spoken ticker renderer scheduled every ${adTts.INTERVAL_MIN} min (first run in 90 s)`);
    } else {
        console.log('Spoken ticker renderer idle (no Piper / voice, or Mongo writes off)');
    }

    // Suspicious views / ad impressions scanner: read-only aggregations, posts new
    // findings to SUS_ALERT_WEBHOOK_URL. Main thread, like the inventory forecast.
    if (String(process.env.SUS_SCAN_ENABLED || 'true').toLowerCase() !== 'false') {
        const susIntervalMs = Math.max(10, parseInt(process.env.SUS_SCAN_INTERVAL_MIN, 10) || 120) * 60 * 1000;
        setTimeout(() => {
            susScan.runOnce();
            setInterval(() => susScan.runOnce(), susIntervalMs);
        }, 10 * 60 * 1000);   // 10 min after boot, clear of the startup jobs
        console.log(`Suspicious activity scan scheduled every ${susIntervalMs / 60000} min (first run in 10 min)`);
    }


    // Lightning tips: @v4vapp credits whose memo links a 3Speak post become
    // supports. Main thread, see services/lightningSupports.js.
    if (lightningSupports.enabled()) {
        const lnIntervalMs = lightningSupports.INTERVAL_MIN * 60 * 1000;
        setTimeout(() => {
            lightningSupports.runOnce();
            setInterval(() => lightningSupports.runOnce(), lnIntervalMs);
        }, 90 * 1000);   // 1.5 min after boot
        console.log(`Lightning supports watcher scheduled every ${lightningSupports.INTERVAL_MIN} min (first run in 1.5 min)`);
    } else {
        console.log('Lightning supports watcher disabled');
    }

    if (podpingFeeds.enabled()) {
        const podpingIntervalMs = podpingFeeds.INTERVAL_MIN * 60 * 1000;
        setTimeout(() => {
            podpingFeeds.runOnce();
            setInterval(() => podpingFeeds.runOnce(), podpingIntervalMs);
        }, 3 * 60 * 1000);   // 3 min after boot, clear of the startup jobs
        console.log(`Podping scheduled every ${podpingFeeds.INTERVAL_MIN} min (first run in 3 min)`);
    } else {
        console.log('Podping disabled (PODPING_ENABLED=false)');
    }

    adPayouts.schedule();
    adCreativeSync.schedule();

    // Discover pool: union recent + a fresh random slice of the transcription-tagged
    // back catalogue + still-watched videos, precomputing each one's base score.
    scheduleDiscover();

    // Comment counts: fetch top-level comment counts (Hive) for recent videos and
    // stamp them into video-comment-counts, so the feeds can apply a comment boost
    // cheaply. In-process (network I/O, not CPU) — see services/commentCounts.js.
    scheduleCommentCounts();

    // Helper score: who helped OTHER creators (long comments, remixes, boosts, tags)
    // in the last 30 days, into creator-pushers for the feeds' helper lift.
    // In-process (Hive I/O), every HELPER_SYNC_INTERVAL_MIN. See services/helperScore.js.
    scheduleHelperScores();

    // Continue watching: copy opted-in viewers' player sessions into viewer_progress
    // before they expire. See services/viewerProgress.js.
    require('./services/viewerProgress').scheduleViewerProgress();

    // Sound pages: which Shorts use which sound (json_metadata.video.sound, remixes,
    // else the Short's own audio), backfilled and kept current. See services/soundIndex.js.
    if (require('./utils/config').SOUND_INDEX_ENABLED) require('./services/soundIndex').scheduleSoundIndex();

    listen();
}

function listen() {
    app.listen(PORT, () => {
        console.log(`Server is running on port ${PORT}`);
        console.log(`Health check: http://localhost:${PORT}`);
        console.log(`Check user: http://localhost:${PORT}/check/{username}`);
    });
}

// A promise rejected outside a request (a background job, a fire-and-forget
// write) is logged, not fatal: one failed side task must not stop every route.
process.on('unhandledRejection', (reason) => {
    console.error('[process] unhandled rejection:', reason && reason.stack ? reason.stack : reason);
});

// Handle graceful shutdown
process.on('SIGINT', () => {
    console.log('Shutting down gracefully...');
    process.exit(0);
});

startServer().catch(console.error);
