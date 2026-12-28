const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const parseBool = (v, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    return String(v).toLowerCase() === 'true';
};

// An integer setting with a floor: unset, non-numeric or below `min` falls back.
// Unlike `parseInt(v) || fallback`, a configured 0 is kept when min allows it.
const parseIntMin = (v, fallback, min) => {
    if (v === undefined || v === null || String(v).trim() === '') return fallback;
    const n = Number(v);
    return Number.isInteger(n) && n >= min ? n : fallback;
};

/* ─── the ad revenue split ────────────────────────────────────────────────
 * Resolved out here rather than inline in the object below, because the two
 * numbers are not independent: together they must leave the platform a share it
 * can actually pay them out of. Both are PERCENTAGE POINTS OF THE WHOLE, which is
 * the way everybody says them out loud — "50 / 40 / 10".
 */
const CREATOR_POOL_PCT = (() => {
    const n = parseFloat(process.env.AD_CREATOR_POOL_PCT);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 50;
})();

const VIEWER_POOL_PCT = (() => {
    const n = parseFloat(process.env.AD_VIEWER_POOL_PCT);
    const wanted = Number.isFinite(n) && n >= 0 && n <= 100 ? n : 10;
    // Clamped, not thrown. What is left after the creator side is what the platform
    // has to give, and a config that asks for more than that must not be able to
    // schedule a payout run that sends money we never took in. Clamping caps the
    // damage at "the platform keeps nothing"; refusing to boot would take the whole
    // checker down over one number, and it is loud either way.
    const room = 100 - CREATOR_POOL_PCT;
    if (wanted > room) {
        console.warn(`[ads] AD_VIEWER_POOL_PCT=${wanted} leaves the platform nothing to `
            + `pay it from (creator side is ${CREATOR_POOL_PCT}%). Clamped to ${room}%.`);
        return room;
    }
    return wanted;
})();

/* The listeners' cuts, in the same percentage points of the whole: what people
 * who agreed to be identified earn for listening on 3speak.tv, split by what they
 * listened to. 3Speak's own audio and outside podcast episodes are separate pools
 * (owner, 2026-10-30: 3.5 + 1.5 = 5), each shared by its own listening seconds.
 *
 * Out of what we keep, like the viewer share: creators must not notice it exists.
 * DEFAULT 0 on purpose: a pool set aside every period starts owing money the day it
 * is switched on, so it is switched on in .env when listener rewards go live.
 * Clamped against what is left after creators and viewers, the audio pool first.
 */
const clampedPct = (envName, fallback, room, label) => {
    const n = parseFloat(process.env[envName]);
    const wanted = Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
    if (wanted > room) {
        console.warn(`[ads] ${envName}=${wanted} is more than the platform's remaining ${room}% (${label}). Clamped to ${Math.max(0, room)}%.`);
        return Math.max(0, room);
    }
    return wanted;
};
const LISTENER_AUDIO_POOL_PCT = clampedPct('AD_LISTENER_AUDIO_POOL_PCT', 0,
    100 - CREATOR_POOL_PCT - VIEWER_POOL_PCT, `creator ${CREATOR_POOL_PCT}%, viewer ${VIEWER_POOL_PCT}%`);
const LISTENER_PODCAST_POOL_PCT = clampedPct('AD_LISTENER_PODCAST_POOL_PCT', 0,
    100 - CREATOR_POOL_PCT - VIEWER_POOL_PCT - LISTENER_AUDIO_POOL_PCT, `creator, viewer and listener audio`);
const LISTENER_POOL_PCT = LISTENER_AUDIO_POOL_PCT + LISTENER_PODCAST_POOL_PCT;

/* 🆕 ONE POOL FOR WATCHING AND LISTENING (owner, 2026-11-09). Listeners are no
 * longer paid from pools of their own: video viewers, stream viewers and listeners
 * (3Speak audio and outside podcasts alike) share the viewer pool at one rate per
 * qualifying second, and each payout row says which ('viewer', 'stream-viewer',
 * 'listener'). The listener points fold INTO the viewer pool, so the split stays
 * creator 50 / viewer 15 (was 10 + listener 5) and nobody's rate drops.
 *
 * The two AD_LISTENER_*_POOL_PCT keys are still read so a deploy needs no .env
 * change on either box. Tidying .env later (AD_VIEWER_POOL_PCT=15, both listener
 * keys removed) gives exactly the same split. */
const VIEWER_SHARE_PCT = VIEWER_POOL_PCT + LISTENER_POOL_PCT;

/* The referrer's cut, in the same percentage points of the whole.
 *
 * Paid when the ADVERTISER who booked the campaign was themselves referred to the
 * platform by somebody else. It comes out of what we keep, never out of the creator
 * or viewer pools -- they must not be able to notice this exists. With the defaults
 * that makes the split 50 creator / 10 viewer / 2 referrer / 38 platform.
 *
 * Clamped against what is actually left, for the same reason the viewer share is:
 * a config that asks for more than the platform holds must not be able to schedule
 * a payout run that sends money we never took in.
 */
const REFERRAL_POOL_PCT = (() => {
    const n = parseFloat(process.env.AD_REFERRAL_POOL_PCT);
    const wanted = Number.isFinite(n) && n >= 0 && n <= 100 ? n : 2;
    const room = 100 - CREATOR_POOL_PCT - VIEWER_POOL_PCT - LISTENER_POOL_PCT;
    if (wanted > room) {
        console.warn(`[ads] AD_REFERRAL_POOL_PCT=${wanted} is more than the platform's `
            + `remaining ${room}% (creator ${CREATOR_POOL_PCT}%, viewer ${VIEWER_POOL_PCT}%). `
            + `Clamped to ${room}%.`);
        return Math.max(0, room);
    }
    return wanted;
})();

/* The encoders' cut, in the same percentage points of the whole, paid every
 * period to AD_ENCODER_ACCOUNT.
 *
 * Out of what we keep, like the viewer and referrer shares: creators and viewers
 * must not be able to notice this exists. With the defaults the split becomes
 * 50 creator / 10 viewer / 2 referrer / 5 encoder / 33 platform.
 *
 * Clamped against what is left after all three, for the same reason they are.
 */
const ENCODER_POOL_PCT = (() => {
    const n = parseFloat(process.env.AD_ENCODER_POOL_PCT);
    const wanted = Number.isFinite(n) && n >= 0 && n <= 100 ? n : 5;
    const room = 100 - CREATOR_POOL_PCT - VIEWER_POOL_PCT - LISTENER_POOL_PCT - REFERRAL_POOL_PCT;
    if (wanted > room) {
        console.warn(`[ads] AD_ENCODER_POOL_PCT=${wanted} is more than the platform's `
            + `remaining ${room}% (creator ${CREATOR_POOL_PCT}%, viewer ${VIEWER_POOL_PCT}%, `
            + `referrer ${REFERRAL_POOL_PCT}%). Clamped to ${Math.max(0, room)}%.`);
        return Math.max(0, room);
    }
    return wanted;
})();

/* Earner referral bonus (owner, 2026-11-04): whoever referred a user gets
 * AD_EARNER_REFERRAL_PCT of that user's OWN creator, viewer and listener payouts
 * for their first AD_EARNER_REFERRAL_DAYS after signup.
 *
 * 🚨 A percentage of the EARNER'S PAYOUT, not of revenue, and paid ON TOP by the
 * platform: the referred user keeps 100%. Single level: bonuses are never a basis
 * for another bonus. Only link and invite referrals count (services/adReferrals.js).
 * 0 switches it off. Never more than the platform has left in a period (adPayouts.js).
 */
const EARNER_REFERRAL_PCT = (() => {
    const n = parseFloat(process.env.AD_EARNER_REFERRAL_PCT);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 10;
})();
const EARNER_REFERRAL_DAYS = (() => {
    const n = parseFloat(process.env.AD_EARNER_REFERRAL_DAYS);
    return Number.isFinite(n) && n >= 0 ? n : 90;
})();

module.exports = {
    // ─── Social-link verifier (merged from mantequilla-social-verifier) ───
    SOCIAL_LINKS_COLLECTION: process.env.SOCIAL_LINKS_COLLECTION || 'social_links',
    YOUTUBE_API_KEY: process.env.YOUTUBE_API_KEY || '',
    HIVE_AUTH_REQUIRED: parseBool(process.env.HIVE_AUTH_REQUIRED, true),
    SIGNATURE_TIMESTAMP_TOLERANCE_MS: parseInt(process.env.SIGNATURE_TIMESTAMP_TOLERANCE_MS) || 5 * 60 * 1000,
    MAX_LINKS_PER_USER: parseInt(process.env.MAX_LINKS_PER_USER) || 25,
    UNVERIFIED_TTL_DAYS: parseInt(process.env.UNVERIFIED_TTL_DAYS) || 3,
    RATE_LIMIT_WINDOW_MS: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    RATE_LIMIT_MAX: parseInt(process.env.RATE_LIMIT_MAX) || 10,

    PORT: process.env.PORT || 3000,
    // Several checker instances can share one Mongo (checker.3speak.tv,
    // checker-us.3speak.tv, ...). Exactly ONE of them runs the background jobs:
    // payouts, Hive broadcasts (scheduled posts, follows, collect_subscriptions),
    // syncs, scans and pool builders. Every other instance sets
    // BACKGROUND_JOBS=false and only serves requests, or payouts and broadcasts
    // would run once per instance. Default on, so a lone instance behaves as before.
    BACKGROUND_JOBS: process.env.BACKGROUND_JOBS !== 'false',
    // A short name for this instance in /health/latency (default: the hostname).
    CHECKER_INSTANCE: String(process.env.CHECKER_INSTANCE || '').trim(),
    MONGODB_URI: process.env.MONGODB_URI,
    DATABASE_NAME: process.env.DATABASE_NAME || 'threespeak',
    COLLECTION_NAME: process.env.COLLECTION_NAME || 'contentcreators',
    API_SECRET_KEY: process.env.API_SECRET_KEY,
    ENABLE_MONGO_WRITES: process.env.ENABLE_MONGO_WRITES !== 'false',
    SHORT_SORT_INTERVAL: parseInt(process.env.SHORT_SORT_INTERVAL) || 2,
    HIVE_RPC_ENDPOINTS: (process.env.HIVE_RPC_ENDPOINTS || process.env.HIVE_RPC_ENDPOINT || 'https://techcoderx.com,https://api.deathwing.me,https://api.hive.blog')
        .split(',').map(s => s.trim()).filter(Boolean),
    // Hive node failover (utils/hive.js, "Node health"). A healthy node answers a
    // normal call in well under 1s (0.43s worst seen under load), so 3s is a real
    // failure, and the node is then tried last for the cooldown. Heavy calls
    // (get_account_history) keep the old 10s and never mark a node down.
    HIVE_RPC_TIMEOUT_MS: parseInt(process.env.HIVE_RPC_TIMEOUT_MS ?? '') || 3000,
    HIVE_RPC_HEAVY_TIMEOUT_MS: parseInt(process.env.HIVE_RPC_HEAVY_TIMEOUT_MS ?? '') || 10000,
    HIVE_NODE_COOLDOWN_MS: parseInt(process.env.HIVE_NODE_COOLDOWN_MS ?? '') || 60 * 1000,
    REWARD_WEIGHT: parseFloat(process.env.REWARD_WEIGHT) || 0.7,
    RESHARE_WEIGHT: parseFloat(process.env.RESHARE_WEIGHT) || 0.15,
    TRENDING_VIEWS_WEIGHT: parseFloat(process.env.TRENDING_VIEWS_WEIGHT) || 1,
    TRENDING_VOTES_WEIGHT: parseFloat(process.env.TRENDING_VOTES_WEIGHT) || 2,
    TRENDING_COMMENTS_WEIGHT: parseFloat(process.env.TRENDING_COMMENTS_WEIGHT) || 3,
    TRENDING_REWARD_WEIGHT: parseFloat(process.env.TRENDING_REWARD_WEIGHT) || 10,
    TRENDING_RESHARE_WEIGHT: parseFloat(process.env.TRENDING_RESHARE_WEIGHT) || 5,
    TRENDING_CANDIDATE_LIMIT: parseInt(process.env.TRENDING_CANDIDATE_LIMIT) || 200,
    // Score multiplier applied to shorts/trending/recommended items whose tags
    // (transcription + hive) match the caller's ?interests=. 1.0 = no effect.
    INTEREST_MULTIPLIER: parseFloat(process.env.INTEREST_MULTIPLIER) || 2.0,
    HIDDEN_AUTHORS: (process.env.HIDDEN_AUTHORS || 'threespeak-fixer')
        .split(',').map(s => s.trim()).filter(Boolean),
    TRENDING_INTERVAL_MIN: parseInt(process.env.TRENDING_INTERVAL_MIN) || 15,

    // ─── Retention ranking (NEW, independent of the legacy trending flagger) ───
    // A separate cron aggregates the watch-duration data (view-durations /
    // view-heatmaps) into a per-video quality score, cached in RETENTION_COLLECTION.
    // Feeds that already use interests / watch-history then multiply their existing
    // score by a bounded retention factor. See services/retention.js + algo.md.
    RETENTION_ENABLED: parseBool(process.env.RETENTION_ENABLED, true),
    RETENTION_INTERVAL_MIN: parseInt(process.env.RETENTION_INTERVAL_MIN) || 5,   // was 15 for trending; retention runs every 5 min
    RETENTION_COLLECTION: process.env.RETENTION_COLLECTION || 'video-retention',
    // How much watch history the SCORING aggregates. Independent of the storage
    // window (WATCH_RETENTION_DAYS, 365) — we keep a year of raw rows but only
    // score on recent behaviour.
    RETENTION_WINDOW_DAYS: parseInt(process.env.RETENTION_WINDOW_DAYS) || 90,
    RETENTION_MIN_SESSION_SECONDS: parseFloat(process.env.RETENTION_MIN_SESSION_SECONDS) || 2, // drop junk/1-beat sessions
    RETENTION_COMPLETION_PCT: parseFloat(process.env.RETENTION_COMPLETION_PCT) || 70,          // watchedPct ≥ this = "finished"
    RETENTION_HOOK_FRAC: parseFloat(process.env.RETENTION_HOOK_FRAC) || 0.15,                  // got past the first 15% = "hooked"
    RETENTION_BAYES_M: parseFloat(process.env.RETENTION_BAYES_M) || 30,          // Bayesian prior strength (≈ viewers needed to trust the raw score)
    // "Watched a meaningful chunk" — a MUCH lower bar than finishing. With the data
    // we actually have, a video people watch a third of the way through is evidence
    // of value, and demanding RETENTION_COMPLETION_PCT (70) before crediting any of
    // it threw that evidence away. See algo.md ("Partial watch time is a signal").
    RETENTION_ENGAGED_PCT: parseFloat(process.env.RETENTION_ENGAGED_PCT ?? '30'),
    // rawQuality weights (renormalized): unique-coverage %, finish rate, engaged rate, hook rate, replay.
    RETENTION_W_PCT: parseFloat(process.env.RETENTION_W_PCT ?? '0.5'),
    RETENTION_W_COMPLETION: parseFloat(process.env.RETENTION_W_COMPLETION ?? '0.3'),
    RETENTION_W_ENGAGED: parseFloat(process.env.RETENTION_W_ENGAGED ?? '0.25'),
    RETENTION_W_HOOK: parseFloat(process.env.RETENTION_W_HOOK ?? '0.2'),
    RETENTION_W_REPLAY: parseFloat(process.env.RETENTION_W_REPLAY ?? '0.1'),
    // Feed multiplier: score *= clamp(1 + WEIGHT*(relQ-1), MIN_MULT, MAX_MULT).
    RETENTION_WEIGHT: parseFloat(process.env.RETENTION_WEIGHT ?? '0.6'),
    RETENTION_MIN_MULT: parseFloat(process.env.RETENTION_MIN_MULT ?? '0.5'),
    RETENTION_MAX_MULT: parseFloat(process.env.RETENTION_MAX_MULT ?? '2'),
    // ── The demotion side needs EVIDENCE (algo.md, "Why a demotion needs evidence")
    // relQ is normalized against the BAND MEAN, which a handful of high-retention
    // videos drag upward — so the typical video lands just under 1.0 and, at the old
    // symmetric multiplier, got demoted BELOW a video with no watch data at all
    // (which scores exactly ×1). Measured on live data: 650 of 1044 scored videos
    // (62%) sat below ×1, and 633 of those had ≤1 distinct viewer. Having a little
    // data was a net penalty — the exact opposite of what the signal is for.
    //
    // So the downside is now gated twice:
    //   confidence = clamp((viewers − MIN) / (FULL − MIN), 0, 1)
    //   shortfall  = max(0, (1 − relQ) − PENALTY_DEADBAND)   → noise near 1.0 is free
    //   mult       = 1 − WEIGHT · confidence · shortfall
    //
    // MIN is a HARD floor, not a soft ramp: at or below MIN distinct viewers we have
    // no evidence at all, so retention can only BOOST, never demote. One person
    // bouncing off a video is not a verdict, and under a smooth ramp it still cost a
    // bad-scoring video ~14% — which is the very inversion this is meant to remove.
    // 633 of the 1044 live scored videos have ≤1 viewer; all of them are now safe.
    // The UPSIDE is untouched and ungated: a good video is boosted from viewer one.
    RETENTION_PENALTY_MIN_VIEWERS: parseFloat(process.env.RETENTION_PENALTY_MIN_VIEWERS ?? '3'),
    RETENTION_PENALTY_FULL_VIEWERS: parseFloat(process.env.RETENTION_PENALTY_FULL_VIEWERS ?? '10'),
    RETENTION_PENALTY_DEADBAND: parseFloat(process.env.RETENTION_PENALTY_DEADBAND ?? '0.1'),
    // Follow feed is chronological — retention only nudges. A recency half-life
    // (hours) keeps "newest first" dominant so retention just reorders similar-age
    // videos. Long default (7 days) → the feed stays close to chronological.
    RETENTION_FOLLOW_HALFLIFE_H: parseFloat(process.env.RETENTION_FOLLOW_HALFLIFE_H ?? '168'),
    // The `/feed/:username` follow feed gets its OWN recency half-life (shorter → newer
    // ranks higher). Kept separate from RETENTION_FOLLOW_HALFLIFE_H, which the tag feed
    // and firstUploads also use — those should stay on the gentler 7-day decay.
    // 2026-07-22: 96h (4 days) so followed creators' newest uploads sit higher.
    FOLLOW_FEED_HALFLIFE_H: parseFloat(process.env.FOLLOW_FEED_HALFLIFE_H ?? '96'),
    // How far back /feeds/new-from-following looks for unwatched uploads by creators
    // you follow. A week: long enough that a couple of days away still shows you what
    // you missed, short enough that "new" still means new.
    NEW_FROM_FOLLOWING_DAYS: parseInt(process.env.NEW_FROM_FOLLOWING_DAYS ?? '7', 10),
    // Interests feed gets a mild extra recency tilt on top of `base`'s freshness:
    //   × (1 + TILT · max(0, 1 − ageDays/DAYS))
    // A brand-new video ×1.35, tapering linearly to ×1.0 at 21 days+. Gentle — the
    // topic match and quality still dominate, this just breaks ties toward newer.
    INTEREST_RECENCY_TILT: parseFloat(process.env.INTEREST_RECENCY_TILT ?? '0.35'),
    INTEREST_RECENCY_DAYS: parseFloat(process.env.INTEREST_RECENCY_DAYS ?? '21'),

    // ─── Pulse hot set (Mantequilla-Soft/3speakchecks#93) ───
    // Read-only list of OLD videos people are watching, for Video Pulse to restore to
    // a hotnode. GET /pulse/hot-set, its own key (not API_SECRET_KEY). Off by default:
    // with the flag off the build never runs and the route 404s. See
    // services/pulseHotSet.js.
    PULSE_HOTSET_ENABLED: parseBool(process.env.PULSE_HOTSET_ENABLED, false),
    PULSE_API_KEY: process.env.PULSE_API_KEY || '',
    // parseIntMin, not `parseInt() || n`: MIN_AGE_DAYS=0 ("any age") is a real
    // setting, and a negative LIMIT would slice the list from the wrong end.
    PULSE_HOTSET_WINDOW_HOURS: parseIntMin(process.env.PULSE_HOTSET_WINDOW_HOURS, 48, 1),
    PULSE_HOTSET_MIN_SESSIONS: parseIntMin(process.env.PULSE_HOTSET_MIN_SESSIONS, 5, 1),
    PULSE_HOTSET_MIN_AGE_DAYS: parseIntMin(process.env.PULSE_HOTSET_MIN_AGE_DAYS, 30, 0),
    PULSE_HOTSET_LIMIT: parseIntMin(process.env.PULSE_HOTSET_LIMIT, 500, 1),
    PULSE_HOTSET_INTERVAL_MIN: parseIntMin(process.env.PULSE_HOTSET_INTERVAL_MIN, 30, 1),

    // ─── Shorts candidate window (/shortssorted) ──────────────────────────────
    // The default 30-day window (was 14 until 2026-09-29, when heavy viewers were
    // getting close to watching the whole feed) is sized for the GLOBAL pool. A
    // follow feed (?followedby=) draws from one user's following list, so the same
    // window can leave a handful or none — the rails then can't fill a row and
    // silently don't render. Give the follow feed a much longer window so the pool
    // is a real feed rather than a remainder.
    SHORTS_WINDOW_DAYS: parseFloat(process.env.SHORTS_WINDOW_DAYS ?? '30'),
    SHORTS_FOLLOW_WINDOW_DAYS: parseFloat(process.env.SHORTS_FOLLOW_WINDOW_DAYS ?? '60'),
    // Continuous "newer ranks higher" multiplier on the shorts sort score, same curve
    // as DISCOVER_RECENCY_BOOST: × (1 + BOOST · 0.5^(hours / HALFLIFE_H)). The additive
    // 2-day recency bucket alone was swamped by the curation / interest / follow /
    // retention multipliers, so page 1 could be older than page 3. 0 = off.
    SHORTS_RECENCY_BOOST: parseFloat(process.env.SHORTS_RECENCY_BOOST ?? '2'),
    SHORTS_RECENCY_HALFLIFE_H: parseFloat(process.env.SHORTS_RECENCY_HALFLIFE_H ?? '24'),

    // ─── Discover feed (/feeds/discover) ──────────────────────────────────────
    // Deliberately BLIND to votes, views and rewards — it exists to surface what
    // those signals bury. A background worker (services/discover.js, hourly) builds
    // the candidate pool and precomputes
    //     base = freshness × newBoost × reshareBoost × retention
    // into DISCOVER_POOL_COLLECTION; the request path only adds interest × jitter,
    // then interleaves random picks. See algo.md ("Discover feed").
    DISCOVER_ENABLED: parseBool(process.env.DISCOVER_ENABLED, true),
    DISCOVER_INTERVAL_MIN: parseInt(process.env.DISCOVER_INTERVAL_MIN) || 60,        // pool rebuild cadence (hourly)
    DISCOVER_POOL_COLLECTION: process.env.DISCOVER_POOL_COLLECTION || 'discover-pool',
    DISCOVER_POOL_CACHE_MS: parseInt(process.env.DISCOVER_POOL_CACHE_MS) || 5 * 60 * 1000, // in-process pool cache TTL

    // Pool sources (unioned + deduped by the worker):
    DISCOVER_WINDOW_DAYS: parseInt(process.env.DISCOVER_WINDOW_DAYS) || 14,          // (a) recent window
    DISCOVER_CANDIDATE_LIMIT: parseInt(process.env.DISCOVER_CANDIDATE_LIMIT) || 400, // (a) per-collection cap, cut by RECENCY
    // (b) random all-time, transcription-tagged. OVERSAMPLED on purpose: roughly
    // half of `subtitles-tags` points at shorts / unlisted / deleted videos that no
    // longer resolve to a published doc, so 2000 sampled ≈ 1000 that actually land.
    DISCOVER_RANDOM_OLD_COUNT: parseInt(process.env.DISCOVER_RANDOM_OLD_COUNT) || 2000,
    DISCOVER_RETENTION_ACTIVE_DAYS: parseInt(process.env.DISCOVER_RETENTION_ACTIVE_DAYS) || 14, // (c) had watch data recently
    DISCOVER_POOL_LIMIT: parseInt(process.env.DISCOVER_POOL_LIMIT) || 4000,          // hard cap on the built pool

    // ── Interest pool (feeds the dedicated /feeds/interests endpoint) ──────────
    // The discover pool is a ~2.7k UNIFORM sample of a ~104k tagged catalogue, so
    // filtering it down to one topic starved the interests feed (science surfaced
    // 29 of its 785 videos - a single page). This second pool is STRATIFIED: it
    // samples up to INTEREST_POOL_PER_TAG videos for EACH topic, so every topic -
    // niche ones included - has real depth to page through.
    INTEREST_POOL_COLLECTION: process.env.INTEREST_POOL_COLLECTION || 'interest-pool',
    INTEREST_POOL_PER_TAG: parseInt(process.env.INTEREST_POOL_PER_TAG) || 800,   // per-topic sample size
    INTEREST_POOL_LIMIT: parseInt(process.env.INTEREST_POOL_LIMIT) || 20000,     // hard cap on the built pool

    // Freshness: fresh uploads matter but must NOT dominate — the whole point of
    // this feed is reviving older work. Still the WEAKEST driver, below retention
    // (~3.1x) and interest (2.5x). freshness = max(0.5^(hrs/HALFLIFE), FLOOR), so
    // the FLOOR *is* the fresh-vs-old spread: 1/FLOOR.
    //   0.65 → 1.54x   |   0.43 → 2.33x  (= 1.5x more recency-biased)
    // Raised the bias to 1.5x because the top of discover was carrying too many
    // years-old videos. Freshness bottoms out at ~3.7 days, after which a 4-day-old
    // and a 4-year-old are equal on age and separated only by quality/interest.
    DISCOVER_HALFLIFE_H: parseFloat(process.env.DISCOVER_HALFLIFE_H ?? '72'),        // freshness half-life (hours)
    DISCOVER_FRESH_FLOOR: parseFloat(process.env.DISCOVER_FRESH_FLOOR ?? '0.43'),    // old-but-great stays competitive
    // The long AGE TAIL below the fast floor. The fast decay bottoms out at ~3.7
    // days, which used to make a 5-month-old and a 4-year-old video IDENTICAL on
    // age — the only thing age ever did past that was the 6-year hard cutoff, and
    // >2y videos were all over the feed. The floor now decays slowly with age:
    //   freshness = max( 0.5^(hrs/HALFLIFE), FLOOR · max(0.5^(years/AGE_HALFLIFE_Y), AGE_FLOOR) )
    // At the defaults (1y half-life, 0.25 floor) the tail bottoms out exactly at
    // the 2-year mark: 5mo → 0.32, 1y → 0.22, ≥2y → 0.107 flat. A 5-month-old
    // outranks a 4-year-old ~3× on age; ancient still isn't zero, so a genuinely
    // great old video can be lifted back up by retention + curation.
    // AGE_HALFLIFE_Y=0 disables the tail (old flat-floor behaviour).
    DISCOVER_AGE_HALFLIFE_Y: parseFloat(process.env.DISCOVER_AGE_HALFLIFE_Y ?? '1'),
    DISCOVER_AGE_FLOOR: parseFloat(process.env.DISCOVER_AGE_FLOOR ?? '0.25'),
    DISCOVER_NEW_GRACE_H: parseFloat(process.env.DISCOVER_NEW_GRACE_H ?? '12'),      // "really fresh" window
    DISCOVER_NEW_BOOST: parseFloat(process.env.DISCOVER_NEW_BOOST ?? '1.15'),        // gentle first-traction nudge, tapers to 1

    // ── RECENCY BOOST: a continuous recency premium in the SCORE, decoupled from the
    // age bands ───────────────────────────────────────────────────────────────────
    // A smooth multiplier folded into `base`: strongest for a brand-new upload, halving
    // its extra lift every DISCOVER_RECENCY_HALFLIFE_H, back to ×1 after a few days.
    //   recencyBoost = 1 + DISCOVER_RECENCY_BOOST · 0.5^(ageHours / DISCOVER_RECENCY_HALFLIFE_H)
    //   defaults: 0h ×3.0, 10h ×2.4, 1d ×2.0, 2d ×1.5, 4d ×1.16, 7d ~×1.03.
    // Unlike the <10h age band (which sets HOW MANY fresh videos a discover page holds),
    // this sets HOW HIGH a recent video scores — so more-recent videos lead in the
    // interests feed (pure score, no bands), the follow feed, AND the within-band order
    // of discover, regardless of the other multipliers (curation ≤2.5, comment ≤1.8,
    // retention ≤2.5) that would otherwise let an engaged older video outrank a fresh one.
    // Continuous (not a <10h step), so "newer ranks higher" is a real gradient.
    DISCOVER_RECENCY_BOOST: parseFloat(process.env.DISCOVER_RECENCY_BOOST ?? '2'),           // extra lift at age 0 (0 = off)
    DISCOVER_RECENCY_HALFLIFE_H: parseFloat(process.env.DISCOVER_RECENCY_HALFLIFE_H ?? '18'), // how fast the premium fades
    // Boundary (hours) of the dedicated ultra-fresh age BAND at the front of the discover
    // distribution (its own guaranteed page share — see DISCOVER_AGE_WEIGHTS). Composition
    // only; the recency premium above is what boosts the SCORE.
    DISCOVER_ULTRAFRESH_HOURS: parseFloat(process.env.DISCOVER_ULTRAFRESH_HOURS ?? '10'),
    DISCOVER_INTEREST_MULTIPLIER: parseFloat(process.env.DISCOVER_INTEREST_MULTIPLIER ?? '2.5'), // > global 2.0
    // Tiered interest boost, so discover reads as "mostly what I asked for, with
    // adjacent things next" instead of one flat interest/not-interest split.
    // EXACT covers everything the viewer SELECTED, including every topic under a
    // picked category — choosing a category asks for all of it, so none of it is
    // demoted. SIBLING is only the neighbourhood implied by picking a lone topic.
    // EXACT > SIBLING > 1.0 must hold or the tiers stop meaning anything.
    DISCOVER_INTEREST_EXACT_MULT: parseFloat(process.env.DISCOVER_INTEREST_EXACT_MULT ?? '3.0'),
    DISCOVER_INTEREST_SIBLING_MULT: parseFloat(process.env.DISCOVER_INTEREST_SIBLING_MULT ?? '1.8'),
    // Share of EVERY prefix of the discover feed reserved for interest matches.
    // This is what actually delivers top-of-feed prominence: the multipliers above
    // fight a ~15x spread in `base`, so the few non-matching videos at the top of
    // that range take the first screen no matter how the boost is tuned. 0 or >=1
    // disables the pass. Only applies when the viewer HAS interests.
    DISCOVER_INTEREST_SHARE: parseFloat(process.env.DISCOVER_INTEREST_SHARE ?? '0.65'),
    // Retention is a PRIMARY driver here (trending only tilts it at 0.6). relQ is
    // deliberately compressed near 1.0 by the Bayesian prior (live range ≈
    // 0.63–1.24), so weight 1.0 would move a video only ~2x — a rounding error next
    // to the other factors. 1.5 AMPLIFIES the spread to ≈0.44–1.37 (~3.1x).
    DISCOVER_RETENTION_WEIGHT: parseFloat(process.env.DISCOVER_RETENTION_WEIGHT ?? '1.5'),
    DISCOVER_RETENTION_MIN_MULT: parseFloat(process.env.DISCOVER_RETENTION_MIN_MULT ?? '0.4'),
    DISCOVER_RETENTION_MAX_MULT: parseFloat(process.env.DISCOVER_RETENTION_MAX_MULT ?? '2.5'),
    DISCOVER_JITTER: parseFloat(process.env.DISCOVER_JITTER ?? '0.15'),              // ±15% seeded per-video jitter
    // Discover ORDER is a seeded weighted draw (weight = score^power), not a sort.
    // Jitter alone could not move a 4.35 below a 3.5, so every reload showed the same
    // ~26 videos on screen 1 (measured 2026-10-08: two reloads shared 7.7 of 12).
    // Simulated on the live pool (share of screen 1 two reloads have in common /
    // average quality vs the sort): 6 → 3.5 of 12 / 89%, 5 → ~3 / ~86%,
    // 4 → 2.5 / 83%, 3 → 1.9 / 79%, 2 → 1.1 / 69%. Owner wanted more variety than 5
    // (2026-10-08). Higher = closer to the old sort; 0 restores the plain sort.
    DISCOVER_SAMPLE_POWER: parseFloat(process.env.DISCOVER_SAMPLE_POWER ?? '3'),
    DISCOVER_EXPLORE_EVERY: parseInt(process.env.DISCOVER_EXPLORE_EVERY) || 4,       // every Nth slot = exploration pick (25%) — legacy interleave only

    // ── Target AGE DISTRIBUTION of the discover page (the primary age control) ──
    // The page is COMPOSED to these proportions directly (age-stratified interleave,
    // utils/discoverScore.js), rather than hoping a freshness curve + an explore
    // quota emergently produce them. That approach structurally COULDN'T hit an
    // arbitrary target: the head slots came straight off the top of the score order,
    // which is ~100% <30d, so >70% of the page was always <30d no matter the tuning.
    //
    // Bands are fixed at 7d / 30d / 6mo / 1y / 2y (see AGE_BAND_DAYS); the weights
    // are their share of every page and need not sum to 1 (they're normalized).
    // Within a band, videos are ordered by discover_score — quality still picks
    // WHICH videos surface, the weights only set HOW MANY of each age. A band with
    // too few videos hands its slots to the others (graceful backfill). The mix
    // holds at EVERY page depth, so pagination stays consistent.
    DISCOVER_AGE_STRATIFY: parseBool(process.env.DISCOVER_AGE_STRATIFY, true),
    //                       <10h   10h-7d  7-30d  30d-6mo 6mo-1y  1y-2y  >2y
    // 7 bands (2026-07-22): a dedicated ULTRA-FRESH <10h band was carved off the front
    // of the old <7d 0.56 share — <10h now gets a guaranteed 0.16 of every page (at the
    // TOP, since the scheduler front-loads high-weight bands), and 10h-7d keeps 0.40.
    // Fresh total (<7d) is still 0.56; it's just split so brand-new uploads lead.
    // A band that's short of videos (only ~15 exist <10h) backfills into the others.
    // ⚠️ MUST stay aligned 1:1 with AGE_BAND_DAYS in utils/discoverScore.js.
    DISCOVER_AGE_WEIGHTS: (process.env.DISCOVER_AGE_WEIGHTS || '0.16, 0.40, 0.22, 0.11, 0.06, 0.03, 0.02')
      .split(',').map((s) => parseFloat(s.trim())).filter((n) => Number.isFinite(n)),
    // Depth tilt: the weights above hold at EVERY page depth, so on their own page 1
    // is no fresher than page 20. This lifts the fresh bands near the TOP of the feed
    // and fades back to the plain weights further down:
    //   w'(band, slot) = w(band) × (1 + TILT × share(band) × 0.5^(slot / HALFLIFE_SLOTS))
    // share = 1 for the <10h and 10h-7d bands, 0.5 for 7-30d, 0 for older (see
    // AGE_BAND_TILT_SHARE). 0 = off (every page carries the same mix again).
    DISCOVER_FRONT_TILT: parseFloat(process.env.DISCOVER_FRONT_TILT ?? '4'),
    DISCOVER_FRONT_HALFLIFE_SLOTS: parseFloat(process.env.DISCOVER_FRONT_HALFLIFE_SLOTS ?? '90'),
    // Creator spread: at most CREATOR_MAX videos by one creator in any CREATOR_WINDOW
    // consecutive slots of discover / interests. Nothing is dropped, the extra videos
    // move down. Added 2026-11-14 after one creator posting 8 videos in 15 hours took
    // 2 to 3 of the first 5 slots on most seeds. 0 for either = off.
    DISCOVER_CREATOR_MAX: parseInt(process.env.DISCOVER_CREATOR_MAX ?? '2'),
    DISCOVER_CREATOR_WINDOW: parseInt(process.env.DISCOVER_CREATOR_WINDOW ?? '12'),

    // ─── Curation signals: the MANUAL votes (utils/curation.js) ───────────────
    // Three deliberate human acts, as opposed to the passive signals (views, watch
    // time) and the on-chain ones (votes, rewards):
    //   reshare — put the video on their own blog        (public endorsement)
    //   save    — added it to a playlist / Watch Later   (intent to come back)
    //   tag     — labelled its topic in the vote dialog  (a curation vote)
    // All three are sparse and high-precision, so the boost is log-damped and
    // hard-capped — one save must LIFT a video, never run away with the feed.
    //   curationBoost = min(CAP, 1 + Wr·ln(1+reshares) + Ws·ln(1+saves) + Wt·ln(1+tags))
    // At n=1 each: reshare +17%, save +21%, tag +14%; all three ≈ +52%.
    CURATION_ENABLED: parseBool(process.env.CURATION_ENABLED, true),
    // The counts are held in-process as one small map (226 curated videos live) and
    // refreshed on a TTL — the per-request $or lookup it replaces cost ~370ms.
    CURATION_CACHE_MS: parseInt(process.env.CURATION_CACHE_MS) || 5 * 60 * 1000,
    // Reshares kept their historic weight (was DISCOVER_RESHARE_WEIGHT) so the
    // discover feed's existing tuning is unchanged by the other two arriving.
    CURATION_RESHARE_WEIGHT: parseFloat(process.env.CURATION_RESHARE_WEIGHT ?? process.env.DISCOVER_RESHARE_WEIGHT ?? '0.25'),
    CURATION_SAVE_WEIGHT: parseFloat(process.env.CURATION_SAVE_WEIGHT ?? '0.3'),
    CURATION_TAG_WEIGHT: parseFloat(process.env.CURATION_TAG_WEIGHT ?? '0.2'),
    CURATION_MAX_BOOST: parseFloat(process.env.CURATION_MAX_BOOST ?? process.env.DISCOVER_RESHARE_MAX_BOOST ?? '2.5'),

    // ─── Follow boost (utils/followBoost.js) ─────────────────────────────────
    // Videos by creators the caller follows rank higher in EVERY feed, not just the
    // dedicated follow feed. Deliberately below the interest multiplier (2.0 global
    // / 2.5 discover): following someone says "show me more of them", not "show me
    // only them" — discover must not collapse into a follow feed.
    FOLLOW_BOOST: parseFloat(process.env.FOLLOW_BOOST ?? '1.6'),
    FOLLOW_BOOST_TTL_MS: parseInt(process.env.FOLLOW_BOOST_TTL_MS) || 10 * 60 * 1000,
    // Hard cap on the follow-set LRU. `?currentuser=` is unauthenticated and each miss
    // allocates a Set of up to several thousand usernames, so an uncapped map is an
    // unauthenticated memory leak. 5k concurrent logged-in browsers is far past real.
    FOLLOW_BOOST_MAX_USERS: parseInt(process.env.FOLLOW_BOOST_MAX_USERS) || 5000,

    // ─── Premium creator boost (utils/premiumBoost.js) ──────────────────────
    // Videos by current Pro subscribers rank higher in every discovery feed, incl.
    // shorts — a reach perk for paying for Pro (the creator, not the viewer). The
    // boosted account is the video's Hive author, matched against embed-users rows
    // flagged premium:true (kept in sync by services/premiumSubsSync.js). A plain
    // score multiplier on top of the existing signals; <= 1 disables it.
    PREMIUM_BOOST: parseFloat(process.env.PREMIUM_BOOST ?? '1'),                     // 1 = off; prod = 1.5
    PREMIUM_BOOST_TTL_MS: parseInt(process.env.PREMIUM_BOOST_TTL_MS) || 5 * 60 * 1000,
    PREMIUM_USERS_COLLECTION: process.env.PREMIUM_USERS_COLLECTION || 'embed-users',
    // Blacklist (comma-separated usernames): premium users to EXCLUDE from the boost
    // (the embed-users.premium flag is polluted with debug/testing accounts). Every other
    // premium user is boosted automatically. Empty = boost every premium user.
    PREMIUM_BOOST_BLACKLIST: (process.env.PREMIUM_BOOST_BLACKLIST || '')
        .split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean),

    // ─── Comment boost (utils/commentBoost.js + services/commentCounts.js) ─────
    // Comment counts live ONLY on Hive (Mongo's stats.num_comments is empty on every
    // doc). So a background sync (in-process, every COMMENT_SYNC_INTERVAL_MIN) fetches
    // top-level comment counts from Hive for videos younger than COMMENT_SYNC_MAX_AGE_DAYS
    // — bounding the fetch to a few thousand recent videos — and stamps them into the
    // `video-comment-counts` collection, which the feeds then read cheaply.
    //   commentBoost = min(CAP, 1 + W·ln(1 + effective))
    // Log-damped + capped. Applied to discover/interests (folded into pool `base`),
    // the follow feed and trendingSorted (the Discover page list). Raised 2026-12-03
    // from W 0.2 / CAP 1.8 (owner: comments should push ranking harder).
    COMMENT_BOOST_ENABLED: parseBool(process.env.COMMENT_BOOST_ENABLED, true),
    COMMENT_BOOST_WEIGHT: parseFloat(process.env.COMMENT_BOOST_WEIGHT ?? '0.4'),
    COMMENT_BOOST_MAX: parseFloat(process.env.COMMENT_BOOST_MAX ?? '2.5'),
    // Comments posted through the 3Speak frontend (json_metadata.app ~ /3speak/) are a
    // stronger signal than generic Hive comments, so they count NATIVE_MULT× toward the
    // "effective" comment total: effective = comments + (NATIVE_MULT − 1)·native.
    COMMENT_NATIVE_MULT: parseFloat(process.env.COMMENT_NATIVE_MULT ?? '1.5'),
    COMMENT_SYNC_ENABLED: parseBool(process.env.COMMENT_SYNC_ENABLED, true),
    COMMENT_SYNC_INTERVAL_MIN: parseInt(process.env.COMMENT_SYNC_INTERVAL_MIN) || 30,
    COMMENT_SYNC_MAX_AGE_DAYS: parseInt(process.env.COMMENT_SYNC_MAX_AGE_DAYS) || 30,   // only fetch comments for videos this fresh
    COMMENT_SYNC_MAX_VIDEOS: parseInt(process.env.COMMENT_SYNC_MAX_VIDEOS) || 8000,     // hard cap per run (safety)
    COMMENT_CACHE_MS: parseInt(process.env.COMMENT_CACHE_MS) || 5 * 60 * 1000,          // in-process count-map TTL (follow feed)

    // ─── Helper score (utils/helperScore.js + services/helperScore.js) ──────────
    // Creators who help OTHER creators rank a bit higher everywhere the feeds rank.
    // Counted over the last HELPER_WINDOW_DAYS, one point per DISTINCT creator helped
    // per kind of help (log-damped), never the helper's own posts:
    //   long comments written ON 3Speak under 3Speak videos, Shorts, audio  (HELPER_W_COMMENT)
    //   remixes, reactions and clips of someone's post     (HELPER_W_REMIX)
    //   boosts, tips and paid promotions                   (HELPER_W_BOOST)
    //   viewer tags                                         (HELPER_W_TAG)
    //   raw  = Σ W·ln(1 + distinct creators)
    //   lift = HELPER_MAX_LIFT · (1 − e^(−raw / HELPER_SCALE))   → feed score × (1 + lift)
    // Owner 2026-12-19: max lift +33%; a comment counts only when it was written on
    // 3Speak itself (json_metadata.app), under a 3Speak video, Short or audio post.
    HELPER_ENABLED: parseBool(process.env.HELPER_ENABLED, true),
    HELPER_SYNC_ENABLED: parseBool(process.env.HELPER_SYNC_ENABLED, true),
    HELPER_SYNC_INTERVAL_MIN: parseInt(process.env.HELPER_SYNC_INTERVAL_MIN) || 120,
    HELPER_WINDOW_DAYS: parseInt(process.env.HELPER_WINDOW_DAYS) || 30,
    HELPER_MAX_POSTS: parseInt(process.env.HELPER_MAX_POSTS) || 6000,                  // comment fetch safety cap per run
    HELPER_MAX_LIFT: parseFloat(process.env.HELPER_MAX_LIFT ?? '0.33'),
    HELPER_SCALE: parseFloat(process.env.HELPER_SCALE ?? '6'),
    HELPER_W_REMIX: parseFloat(process.env.HELPER_W_REMIX ?? '3'),
    HELPER_W_BOOST: parseFloat(process.env.HELPER_W_BOOST ?? '2.5'),
    HELPER_W_COMMENT: parseFloat(process.env.HELPER_W_COMMENT ?? '2'),
    HELPER_W_TAG: parseFloat(process.env.HELPER_W_TAG ?? '1'),
    // A comment is "long" from this many characters of real text (links, images,
    // mentions and markup stripped; Chinese, Japanese and Korean characters count 3).
    HELPER_LONG_COMMENT_CHARS: parseInt(process.env.HELPER_LONG_COMMENT_CHARS) || 150,
    HELPER_CACHE_MS: parseInt(process.env.HELPER_CACHE_MS) || 5 * 60 * 1000,             // in-process lift-map TTL (feeds)
    // Bot and service accounts that never earn a helper score (on top of the global
    // comment mutelist): badge, welcome, scrobble and contest bots seen in the 2026-12-19
    // dry run. Comma list; setting the variable replaces this default.
    HELPER_EXCLUDE: (process.env.HELPER_EXCLUDE ?? 'hivebuzz,askrafiki,hscr-isrc,pollenpatron')
        .split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean),

    // ─── Small-collection feed caches (utils/feedCache.js) ───────────────────
    // Mongo is not in this datacentre: the measured round trip to the replica-set
    // primary swings between 110ms and 389ms, so a route's cost is (round trips) ×
    // RTT and nothing else. /playlists-feed executes in 2ms server-side and returns
    // 1 document out of 59 public playlists, yet answered in 0.115s at 110ms ping
    // and 0.39s at 389ms. For a set this small the fix is to not make the trip.
    // The whole set is cached and all per-viewer work happens in memory.
    // 0 disables the cache (every request goes to Mongo again).
    PLAYLIST_FEED_CACHE_MS: parseInt(process.env.PLAYLIST_FEED_CACHE_MS ?? '') || 60 * 1000,
    // Leaderboard boards are a precomputed ROLLUP, not live data -- every row carries
    // its own `from`/`to`/`updated_at` -- so serving them a few minutes old changes
    // nothing a viewer could notice. 13,783 rows across 4 windows, ~4.8MB total, and
    // caching them turns /leaderboard, /leaderboard/summary and /leaderboard/user
    // from 2 round trips each into zero.
    LEADERBOARD_CACHE_MS: parseInt(process.env.LEADERBOARD_CACHE_MS ?? '') || 5 * 60 * 1000,
    // The snaps feed reads three collections that are, live, 22 / 3 / 11 documents.
    // All three are cached whole and every per-viewer decision happens in memory.
    // Writes invalidate their own cache immediately (routes/snaps.js), so hiding a
    // snap or interacting with one still takes effect on the very next request --
    // the TTL only bounds how stale a NEW snap from another process can be.
    SNAP_FEED_CACHE_MS: parseInt(process.env.SNAP_FEED_CACHE_MS ?? '') || 60 * 1000,
    // Viewer-independent candidate pools (utils/feedPools.js) for /feeds/trendingSorted,
    // /feeds/new and /shortssorted. Building one costs 0.75-1.1s of Mongo transfer plus
    // Hive reward lookups (3-8.6s cold), measured 2026-10-25, and it used to happen per
    // request. The TTL bounds how late a new upload, an unpublish or a reward change
    // shows up in that feed; a stale pool is served while the next one builds.
    TRENDING_POOL_CACHE_MS: parseInt(process.env.TRENDING_POOL_CACHE_MS ?? '') || 60 * 1000,
    NEW_POOL_CACHE_MS: parseInt(process.env.NEW_POOL_CACHE_MS ?? '') || 30 * 1000,
    // How many of each source (/feeds/new merges legacy + embed) the pool holds. Pages
    // deeper than this (page * limit > NEW_POOL_SIZE) go to Mongo as before.
    NEW_POOL_SIZE: parseInt(process.env.NEW_POOL_SIZE ?? '') || 200,
    SHORTS_POOL_CACHE_MS: parseInt(process.env.SHORTS_POOL_CACHE_MS ?? '') || 2 * 60 * 1000,
    // Spam filter for the home feed's scope=all (Discover + New): a snap only shows
    // there when its author has at least this many Hive followers. Profile and
    // community pages are NOT filtered. 0 turns the filter off, so it is parsed
    // explicitly rather than with `|| default`.
    SNAP_FEED_MIN_FOLLOWERS: (() => {
        const n = parseInt(process.env.SNAP_FEED_MIN_FOLLOWERS ?? '', 10);
        return Number.isFinite(n) && n >= 0 ? n : 300;
    })(),
    // Snaps from accounts the viewer follows skip the follower threshold.
    SNAP_FEED_ALWAYS_SHOW_FOLLOWED: process.env.SNAP_FEED_ALWAYS_SHOW_FOLLOWED !== 'false',

    // ─── Engagement affinity (utils/engagementBoost.js + services/engagementSync.js) ──
    // The mirror image of the curation boost: instead of "how many people cared about
    // this video", it asks "whose videos does THIS viewer care about", and boosts them
    // for that one person on discover + interests.
    //
    // Engaged = in the last ENGAGE_WINDOW_DAYS you commented on it (Hive), reshared it
    // (`reshares`) or saved it to a playlist (`playlists.items`). Two of those are ours
    // and free; comments are a 2-8 call paged Hive walk per viewer (0.2-1.1s measured),
    // far too slow for a ~0.12s discover request — so a background sync precomputes the
    // whole affinity into ENGAGE_COLLECTION and the request path does one `_id` read.
    //
    //   engagementBoost = min(CAP, 1 + Wa·ln(1 + authorWeight) + Wt·topicShare)
    //
    // CAP sits below the explicit interest multipliers (3.0 exact / 1.8 sibling): a
    // topic the viewer picked by hand must outrank one we inferred from behaviour.
    // <= 1 disables the boost without touching code.
    ENGAGE_BOOST_ENABLED: parseBool(process.env.ENGAGE_BOOST_ENABLED, true),
    ENGAGE_MAX_BOOST: parseFloat(process.env.ENGAGE_MAX_BOOST ?? '2.0'),
    // Author term. Log-damped because an active commenter engages with a LOT of
    // accounts (measured: 76 distinct authors over 155 comments in 90d) — the boost has
    // to separate "I reply to them constantly" from "I said nice video once".
    ENGAGE_AUTHOR_WEIGHT: parseFloat(process.env.ENGAGE_AUTHOR_WEIGHT ?? '0.35'),
    // Topic term. Multiplies a SHARE in [0,1], not a count, so it is self-bounding:
    // a topic that is 40% of everything you engage with earns 0.4·Wt. Measured live,
    // a viewer's dominant topic sits at 25-34% of their engagement, so Wt=1.0 puts a
    // topic-only match around ×1.25-1.34 — clearly felt, and still well under the
    // ×1.8 a merely ADJACENT hand-picked interest gets.
    ENGAGE_TOPIC_WEIGHT: parseFloat(process.env.ENGAGE_TOPIC_WEIGHT ?? '1.0'),
    // Evidence gate on the topic term, the same shape as the retention penalty ramp.
    // A share is a proportion, so two engaged videos in one topic reads as "100% of
    // what you like", which is not a preference, it is a coincidence. The term scales
    // in linearly and only reaches full strength at this many topic-resolved events.
    ENGAGE_TOPIC_FULL_EVENTS: parseInt(process.env.ENGAGE_TOPIC_FULL_EVENTS) || 10,
    // Below this share a topic is noise (one stray comment in 90 days) and is ignored,
    // so the boost focuses the feed instead of quietly widening it.
    ENGAGE_TOPIC_MIN_SHARE: parseFloat(process.env.ENGAGE_TOPIC_MIN_SHARE ?? '0.05'),
    // Per-event weights. A reshare/save is a deliberate keep; a comment is cheaper to
    // write but a bigger time investment. Kept close together on purpose.
    ENGAGE_W_COMMENT: parseFloat(process.env.ENGAGE_W_COMMENT ?? '1.0'),
    ENGAGE_W_RESHARE: parseFloat(process.env.ENGAGE_W_RESHARE ?? '1.0'),
    ENGAGE_W_SAVE: parseFloat(process.env.ENGAGE_W_SAVE ?? '1.2'),
    // The window, and how fast an event inside it fades. A half-life keeps the whole
    // 90 days meaningful (an event at the far edge is still worth 0.25) while letting
    // last week outweigh last quarter. 0 disables decay (every event weighs the same).
    ENGAGE_WINDOW_DAYS: parseInt(process.env.ENGAGE_WINDOW_DAYS) || 90,
    ENGAGE_HALFLIFE_DAYS: parseFloat(process.env.ENGAGE_HALFLIFE_DAYS ?? '45'),
    // 'max' = a creator you both follow AND engage with gets the LARGER of the two
    // multipliers, not their product (×1.6 × ×2.0 = ×3.2 would outrank a hand-picked
    // interest). 'multiply' restores stacking.
    ENGAGE_COMBINE_WITH_FOLLOW: (process.env.ENGAGE_COMBINE_WITH_FOLLOW || 'max').trim().toLowerCase(),
    // Container/aggregator accounts that collect other people's posts (snap and wave
    // containers). Replying under one of those is engagement with the THREAD, not with
    // the account, and they attract a lot of replies — left in, they would dominate.
    ENGAGE_AUTHOR_BLACKLIST: (process.env.ENGAGE_AUTHOR_BLACKLIST ?? 'peak.snaps,ecency.waves,leothreads,dbuzz')
        .split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean),
    // Count only comments left on 3Speak VIDEOS, rather than on any Hive post by that
    // author. Off by default: replying to a creator's text post is still a signal that
    // you want more of them, and a non-creator author simply never matches a candidate.
    ENGAGE_COMMENTS_VIDEOS_ONLY: parseBool(process.env.ENGAGE_COMMENTS_VIDEOS_ONLY, false),
    ENGAGE_COLLECTION: process.env.ENGAGE_COLLECTION || 'user-engagement',
    // In-process affinity cache: TTL, and a hard LRU cap for the same reason
    // FOLLOW_BOOST_MAX_USERS exists — `?currentuser=` is unauthenticated.
    ENGAGE_CACHE_TTL_MS: parseInt(process.env.ENGAGE_CACHE_TTL_MS) || 10 * 60 * 1000,
    ENGAGE_MAX_USERS: parseInt(process.env.ENGAGE_MAX_USERS) || 5000,
    // How old a stored row may get before the sync refreshes it. Comment history moves
    // slowly and the window is 90 days wide, so hours is the right unit, not minutes.
    ENGAGE_SYNC_TTL_MS: parseInt(process.env.ENGAGE_SYNC_TTL_MS) || 6 * 60 * 60 * 1000,
    // Background sync pacing. The queue is seeded by viewers who actually arrive, so
    // these bound Hive load against real traffic rather than against the user table.
    ENGAGE_SYNC_ENABLED: parseBool(process.env.ENGAGE_SYNC_ENABLED, true),
    ENGAGE_SYNC_INTERVAL_SEC: parseInt(process.env.ENGAGE_SYNC_INTERVAL_SEC) || 60,
    ENGAGE_SYNC_CONCURRENCY: parseInt(process.env.ENGAGE_SYNC_CONCURRENCY) || 2,
    ENGAGE_SYNC_PER_TICK: parseInt(process.env.ENGAGE_SYNC_PER_TICK) || 10,
    // Safety caps per user: pages of comment history to walk, and authors/topics kept.
    ENGAGE_MAX_COMMENT_PAGES: parseInt(process.env.ENGAGE_MAX_COMMENT_PAGES) || 30,
    ENGAGE_MAX_AUTHORS: parseInt(process.env.ENGAGE_MAX_AUTHORS) || 200,
    ENGAGE_MAX_TOPICS: parseInt(process.env.ENGAGE_MAX_TOPICS) || 30,

    // ─── Feed card stats (services/videoStats.js) ─────────────────────────────
    // The payout / vote / comment numbers on a feed card used to be fetched by EVERY
    // browser, one condenser_api.get_content per visible card — ~964KB and ~1.3s for a
    // 24-card page, of which ~85% was the active_votes array we only ever counted.
    // Instead the checker keeps them in `video-stats` (refreshed from Hive in the
    // background, shared by all users) and stamps them into stats.* on feed responses,
    // so the browser needs no Hive calls at all.
    //
    // OFF by default: with it off, responses are byte-identical to before and the
    // frontend keeps its own fetch, so deploying this is inert until switched on.
    VIDEO_STATS_ENABLED: parseBool(process.env.VIDEO_STATS_ENABLED, false),
    // How stale a stored row may be before it's queued for a background refresh.
    VIDEO_STATS_TTL_MIN: parseInt(process.env.VIDEO_STATS_TTL_MIN) || 20,
    // Background drain cadence + how many posts one drain may fetch from Hive.
    VIDEO_STATS_DRAIN_SEC: parseInt(process.env.VIDEO_STATS_DRAIN_SEC) || 20,
    VIDEO_STATS_DRAIN_BATCH: parseInt(process.env.VIDEO_STATS_DRAIN_BATCH) || 120,
    // Safety cap on the pending-refresh queue so a traffic spike can't grow it without bound.
    VIDEO_STATS_QUEUE_MAX: parseInt(process.env.VIDEO_STATS_QUEUE_MAX) || 5000,

    // Accounts excluded from the LEADERBOARDS only (and the leaderboard-derived
    // creator suggestions) — e.g. bots/spam gaming the boards. This is NARROWER than
    // the site-wide hidden-creators list: these accounts still appear in feeds/search/
    // their own profile; they're just kept off the boards. Comma-separated, lowercased.
    // Default: the platform's own account and the end-to-end test account.
    LEADERBOARD_EXCLUDED_USERS: (process.env.LEADERBOARD_EXCLUDED_USERS || 'badadib,e2etestobs')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // Accounts that never RECEIVE an ad payout, as creator or as viewer. badadib is
    // the platform's own ad account: crediting it is the platform paying itself, and
    // on the viewer side it would take a slice of a pool we told viewers was theirs.
    //
    // 🚨 The two sides treat the excluded account's activity DIFFERENTLY, on purpose:
    //   creator — its impressions STILL count in `impressions.length`, so the per
    //     impression rate every other creator is paid at does not move, and the
    //     forecast keeps matching what was actually served. Its own share is simply
    //     never credited and stays with the platform.
    //   viewer  — its watch seconds are dropped from the denominator entirely, so the
    //     remaining viewers split the WHOLE viewer pool. Leaving them in would quietly
    //     return part of an earmarked pool to us, which is the thing payViewers'
    //     no-date-filter comment exists to prevent.
    // Comma-separated, lowercased.
    // ⚠️ `??`, not `||`. An operator clearing this deliberately writes an EMPTY value,
    // and `||` treats that as unset and hands back the default — so switching the
    // exclusion off would silently leave it on, which is the worst way for a money
    // setting to fail. Unset still defaults; explicitly empty means empty.
    AD_EXCLUDED_ACCOUNTS: (process.env.AD_EXCLUDED_ACCOUNTS ?? 'badadib')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // Where the per-account `adRewardDisabled` flag lives. NOT the `users` collection:
    // that one is keyed by email/user_id and holds no Hive username, so an account
    // cannot be found in it. `contentcreators` is the per-Hive-account table and is
    // where every other per-account flag already sits (canUpload, livestreamEnabled,
    // hidden, banned), keyed by a lowercase `username`.
    AD_REWARD_FLAG_COLLECTION: process.env.AD_REWARD_FLAG_COLLECTION || 'contentcreators',

    // Accounts whose Hive reputation is BELOW this are not paid ad money, in any role
    // (creator, community, viewer, listener, referrer). Owner 2026-11-18. Read at
    // settlement time from hivemind (bridge.get_profile), as the human score (25 = new).
    // ⚠️ `??`, not `||`: an explicitly EMPTY value switches the check off; unset = 15.
    // A number, not "0 = off", because reputation can be negative.
    AD_PAYOUT_MIN_REPUTATION: (() => {
        const raw = (process.env.AD_PAYOUT_MIN_REPUTATION ?? '15').trim();
        if (raw === '') return null;
        const n = parseFloat(raw);
        return Number.isFinite(n) ? n : 15;
    })(),

    // ─── "Follow these" creator suggestions (/feeds/suggested-creators) ───────
    // A who-to-follow rail for the discover / interests feeds: creators who posted
    // interest-matching videos in the last SUGGEST_WINDOW_DAYS, ranked by the
    // engagement on their recent work (views + comments + reshares). Topic membership
    // comes from the pre-built `leaderboard-topics-v2` (robust — it doesn't depend on
    // a fresh video being transcribed yet); the engagement is aggregated from the
    // video docs + video-comment-counts + reshares. See utils/suggestedCreators.js.
    SUGGEST_CREATORS_ENABLED: parseBool(process.env.SUGGEST_CREATORS_ENABLED, true),
    SUGGEST_WINDOW_DAYS: parseInt(process.env.SUGGEST_WINDOW_DAYS) || 30,
    SUGGEST_CACHE_MS: parseInt(process.env.SUGGEST_CACHE_MS) || 15 * 60 * 1000,
    SUGGEST_MAX_LIMIT: parseInt(process.env.SUGGEST_MAX_LIMIT) || 30,
    // Engagement blend, on ln(1+x) so views (which dwarf the others) don't dominate.
    // Comments and reshares are the stronger "someone cared" signals, so weighted up.
    SUGGEST_W_VIEWS: parseFloat(process.env.SUGGEST_W_VIEWS ?? '1'),
    SUGGEST_W_COMMENTS: parseFloat(process.env.SUGGEST_W_COMMENTS ?? '2'),
    SUGGEST_W_RESHARES: parseFloat(process.env.SUGGEST_W_RESHARES ?? '3'),

    // ─── Related videos (/feeds/related/:author/:permlink) ────────────────────
    // Sidebar recommendations biased toward the CURRENT video's winning topic,
    // the user's interests, and the same creator. See routes/feeds.js.
    RELATED_TOPIC_MULT: parseFloat(process.env.RELATED_TOPIC_MULT ?? '3.0'),     // candidate shares current video's topic
    RELATED_INTEREST_MULT: parseFloat(process.env.RELATED_INTEREST_MULT ?? '2.0'), // candidate's topic ∈ user interests
    RELATED_CREATOR_MULT: parseFloat(process.env.RELATED_CREATOR_MULT ?? '2.5'), // same creator (recency already in base)
    RELATED_CREATOR_POOL: parseInt(process.env.RELATED_CREATOR_POOL) || 12,      // how many recent same-creator videos to consider
    RELATED_JITTER: parseFloat(process.env.RELATED_JITTER ?? '0.15'),
    // A Pro creator's watch page shows up to this many of their OTHER videos
    // first in "Up next" (0 = off). Nothing changes for creators who are not Pro.
    RELATED_PRO_OWN_MAX: (() => {
        const n = parseInt(process.env.RELATED_PRO_OWN_MAX, 10);
        return Number.isFinite(n) && n >= 0 ? n : 8;
    })(),

    COMMUNITY_SYNC_DELAY_H: parseInt(process.env.COMMUNITY_SYNC_DELAY_H) || 4,
    // Hourly, to match the badge index: a community's name, picture or
    // description can be edited from any Hive frontend and nothing tells us.
    COMMUNITY_SYNC_INTERVAL_H: parseInt(process.env.COMMUNITY_SYNC_INTERVAL_H) || 1,
    PROFILE_SYNC_DELAY_H: parseInt(process.env.PROFILE_SYNC_DELAY_H) || 3,
    PROFILE_SYNC_INTERVAL_H: parseInt(process.env.PROFILE_SYNC_INTERVAL_H) || 3,
    // Badge accounts can be renamed or re-pictured from any Hive frontend,
    // and nothing announces it. Hourly is cheap: a few hundred profile reads.
    BADGE_SYNC_INTERVAL_H: parseInt(process.env.BADGE_SYNC_INTERVAL_H) || 1,
    // Pay-per-listen beneficiary account — must match the frontend's
    // VITE_PPL_BENEFICIARY. A track is "pay-per-listen" when its Hive post
    // routes (near) all beneficiaries here; only those get listen-tracked.
    PPL_BENEFICIARY: process.env.PPL_BENEFICIARY || 'threespeak-audio',
    // --- Video promotion ---
    // Account that receives promotion payments (HBD or HIVE). Users transfer here
    // with memo `promote:<author>/<permlink>`; we verify on-chain before crediting.
    PROMOTION_ACCOUNT: process.env.PROMOTION_ACCOUNT || 'threespeakfund',
    // Cost (in HBD) that buys 24h of promoted position. HIVE payments are valued
    // at the on-chain median price. Keep in sync with the frontend's VITE_ var.
    COST_PER_24H_PROMOTION_HBD: parseFloat(process.env.COST_PER_24H_PROMOTION_HBD) || 0.5,
    // Hard cap on how far out promotedUntil can reach (days from now).
    MAX_PROMOTION_DAYS: parseInt(process.env.MAX_PROMOTION_DAYS) || 7,

    // --- Duration backfill (services/durationSync.js) ---
    // embed-video.duration is whatever the uploading client put in its tus metadata;
    // nothing on our side ever measures it, and the encoder does not fill it in even
    // though the manifest it just produced states the answer. Apps that omit it leave
    // the field null forever — ~22.7% of the published library as of 2026-08-25.
    // This worker recovers it from the manifest (sum of EXTINF). Stopgap until the encoder
    // writes the length it already knows.
    DURATION_SYNC_ENABLED: parseBool(process.env.DURATION_SYNC_ENABLED, true),
    DURATION_SYNC_INTERVAL_MIN: parseInt(process.env.DURATION_SYNC_INTERVAL_MIN) || 10,
    // Docs per run. The backlog drains over successive runs rather than in one long
    // burst. Deliberately smaller than the thumbnail batch: each doc costs one or two
    // IPFS gateway fetches, which are far slower than a Hive RPC.
    DURATION_SYNC_BATCH: parseInt(process.env.DURATION_SYNC_BATCH) || 30,
    // Parallel gateway fetches. Kept low on purpose — a wide fan-out at the gateway
    // is what turns a cold-cache miss into a run of 500s.
    DURATION_SYNC_CONCURRENCY: parseInt(process.env.DURATION_SYNC_CONCURRENCY) || 4,
    // A video whose manifest we cannot read is stamped and skipped for a while,
    // otherwise every run would re-fetch the same permanent misses. Recent uploads get
    // the short cadence (the manifest may be moments from reachable), older ones only
    // an occasional recheck.
    DURATION_SYNC_FRESH_DAYS: parseInt(process.env.DURATION_SYNC_FRESH_DAYS) || 2,
    DURATION_SYNC_FRESH_RECHECK_MIN: parseInt(process.env.DURATION_SYNC_FRESH_RECHECK_MIN) || 30,
    DURATION_SYNC_RECHECK_DAYS: parseInt(process.env.DURATION_SYNC_RECHECK_DAYS) || 7,

    // --- Thumbnail backfill (services/thumbnailSync.js) ---
    // Repairs embed-video docs whose thumbnail_url is null but whose Hive post
    // carries the image (livestream VODs, third-party embed-API uploads). Stopgap
    // until the upstream publisher copies the thumbnail onto the doc itself.
    THUMBNAIL_SYNC_ENABLED: parseBool(process.env.THUMBNAIL_SYNC_ENABLED, true),
    THUMBNAIL_SYNC_INTERVAL_MIN: parseInt(process.env.THUMBNAIL_SYNC_INTERVAL_MIN) || 10,
    // Docs per run. The backlog drains over successive runs rather than in one
    // long burst, so a run never holds the RPC pool for more than a few seconds.
    THUMBNAIL_SYNC_BATCH: parseInt(process.env.THUMBNAIL_SYNC_BATCH) || 60,
    // A post with no image in its metadata is stamped and skipped for a while,
    // otherwise every run would re-fetch the same permanent misses. Recent uploads
    // get the short cadence (the enricher may still be catching up), older ones
    // only an occasional recheck.
    THUMBNAIL_SYNC_FRESH_DAYS: parseInt(process.env.THUMBNAIL_SYNC_FRESH_DAYS) || 2,
    THUMBNAIL_SYNC_FRESH_RECHECK_MIN: parseInt(process.env.THUMBNAIL_SYNC_FRESH_RECHECK_MIN) || 30,
    THUMBNAIL_SYNC_RECHECK_DAYS: parseInt(process.env.THUMBNAIL_SYNC_RECHECK_DAYS) || 7,

    // --- Frame thumbnails (services/thumbnailFrame.js) ---
    // Last resort for a video with no thumbnail anywhere (not on the doc, not on
    // the Hive post): a frame of the video, uploaded to the 3Speak image host.
    // Off without IMAGE_UPLOAD_KEY (the image host's bearer key) or ffmpeg.
    THUMBNAIL_FRAME_ENABLED: parseBool(process.env.THUMBNAIL_FRAME_ENABLED, true),
    THUMBNAIL_FRAME_INTERVAL_MIN: parseInt(process.env.THUMBNAIL_FRAME_INTERVAL_MIN) || 10,
    // One ffmpeg at a time, so a run is a few seconds per video: keep it small.
    THUMBNAIL_FRAME_BATCH: parseInt(process.env.THUMBNAIL_FRAME_BATCH) || 10,
    // Gives the uploading app (and thumbnailSync) time to add a real thumbnail.
    THUMBNAIL_FRAME_MIN_AGE_MIN: parseInt(process.env.THUMBNAIL_FRAME_MIN_AGE_MIN) || 120,
    THUMBNAIL_FRAME_RETRY_H: parseInt(process.env.THUMBNAIL_FRAME_RETRY_H) || 6,
    THUMBNAIL_FRAME_MAX_ATTEMPTS: parseInt(process.env.THUMBNAIL_FRAME_MAX_ATTEMPTS) || 3,
    IMAGE_UPLOAD_URL: process.env.IMAGE_UPLOAD_URL || 'https://images.3speak.tv',
    IMAGE_UPLOAD_KEY: process.env.IMAGE_UPLOAD_KEY || '',

    // --- Video → Hive link backfill (services/videoHiveSync.js) ---
    // Fills hive_author/hive_permlink on embed-video docs the external indexer
    // never reached — 4,053 of 6,598 shorts as of 2026-09-20. Without that pair
    // the checker's own /video/thumbnail, /video/listing, /video/nsfw and
    // /videodetails cannot resolve the row, so editing a short's thumbnail
    // updates Hive and silently fails on Mongo.
    VIDEO_HIVE_SYNC_ENABLED: parseBool(process.env.VIDEO_HIVE_SYNC_ENABLED, true),
    VIDEO_HIVE_SYNC_INTERVAL_MIN: parseInt(process.env.VIDEO_HIVE_SYNC_INTERVAL_MIN) || 10,
    // Docs per run. The backlog drains over successive runs rather than in one
    // burst; measured ~12s per run at these defaults.
    VIDEO_HIVE_SYNC_BATCH: parseInt(process.env.VIDEO_HIVE_SYNC_BATCH) || 60,
    // Docs with no embed_url need one account_history call per owner, so the
    // owners touched per run are capped separately from the doc batch.
    VIDEO_HIVE_SYNC_OWNERS_PER_RUN: parseInt(process.env.VIDEO_HIVE_SYNC_OWNERS_PER_RUN) || 20,
    // An asset can be uploaded days before its post exists, so a miss is stamped
    // and retried rather than given up on: recent docs on the short cadence,
    // older ones occasionally.
    VIDEO_HIVE_SYNC_FRESH_DAYS: parseInt(process.env.VIDEO_HIVE_SYNC_FRESH_DAYS) || 7,
    VIDEO_HIVE_SYNC_FRESH_RECHECK_MIN: parseInt(process.env.VIDEO_HIVE_SYNC_FRESH_RECHECK_MIN) || 30,
    VIDEO_HIVE_SYNC_RECHECK_DAYS: parseInt(process.env.VIDEO_HIVE_SYNC_RECHECK_DAYS) || 7,
    // A link that was correct when it was written can still rot: a post gets
    // deleted, and the row keeps pointing at a permlink that is no longer on
    // chain. Measured 2026-09-23: 3 of a random 600 linked published docs (~0.5%,
    // so roughly 45 rows) point at a deleted post, and NONE of them were written
    // by this worker -- they all came from the upstream indexer. Each one is a
    // video or short that quietly takes no comments and no votes. This pass
    // re-checks linked docs on a slow cadence and repoints them when the real
    // post can still be found. 0 disables it.
    VIDEO_HIVE_SYNC_VERIFY_BATCH: parseInt(process.env.VIDEO_HIVE_SYNC_VERIFY_BATCH) || 40,
    // How long a verified link is trusted before it is checked again. At 40 docs
    // per 10min run the whole collection comes round in well under a day, so this
    // is what actually paces the pass.
    VIDEO_HIVE_SYNC_VERIFY_DAYS: parseInt(process.env.VIDEO_HIVE_SYNC_VERIFY_DAYS) || 14,

    /* --- Self-promotion: a creator runs their OWN video as a spot ---------
     * routes/adSelfPromo.js. The creative is a PUBLISHED video, which every other
     * path refuses, and the advertiser record is their own channel, created without
     * a human. What a person still approves is the creative itself.
     */
    AD_SELFPROMO_ENABLED: parseBool(process.env.AD_SELFPROMO_ENABLED, true),
    /* WHOSE CONTENT these ads may appear on. A beta limit, not a targeting feature:
     * while it is non-empty a self-promo flight only serves on videos and shorts
     * owned by these accounts. EMPTY MEANS NO RESTRICTION, the same way
     * ADS_ALLOWED_OWNERS and AD_GATE_ALLOWED_UPLOADERS read it — guard on `.length`
     * before using it, or an empty list flips to "nobody" and silently kills the
     * product while it is still on sale.
     */
    AD_SELFPROMO_ALLOWED_OWNERS: String(process.env.AD_SELFPROMO_ALLOWED_OWNERS ?? 'badadib')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    // Shown under the creator's name on the ad disclosure overlay.
    AD_SELFPROMO_SLOGAN: process.env.AD_SELFPROMO_SLOGAN || 'Content Creator on 3Speak',
    /* What a creator pays per second of spot, per day, to promote their OWN video.
     *
     * Deliberately NOT the platform rate card: this is a different product sold to a
     * different person (a creator spending their own post rewards, not a project with
     * a budget), and while it is being tested it is priced at nearly nothing so a
     * real end-to-end booking costs a fraction of a cent.
     *
     * 🚨 IT WINS OVER EVERYTHING, including an advertiser's stored `rates` copy, so
     * putting it back to normal pricing is one value rather than a migration of every
     * self-promo record. Set it to 0 to fall back to the ordinary rate card for that
     * format. Only self-promo flights read it (routes/adSelfPromo.js) — no other
     * booking path can see it.
     *
     * 🔔 TURN THIS OFF WHEN SELF-PROMOTION GOES LIVE. It moves together with
     * AD_SELFPROMO_ALLOWED_OWNERS: opening delivery to every creator while this is
     * still 0.001 sells a 7-day spot for under a tenth of an HBD, and the rate is
     * snapshotted onto each advertiser record at their first booking, so whoever
     * books during the window keeps it for good.
     */
    AD_SELFPROMO_RATE_HBD: (() => {
        const raw = process.env.AD_SELFPROMO_RATE_HBD;
        if (raw === undefined || raw === '') return 0.001;   // testing rate, 2026-09-24
        const n = Number(raw);
        return Number.isFinite(n) && n >= 0 ? n : 0.001;
    })(),

    // --- Ad platform: intake, approval gate, inventory forecast ---
    // Advertisers apply, a human approves, and only an approved record can hold a
    // campaign later. See routes/advertise.js + services/adInventory.js.
    ADVERTISERS_COLLECTION: process.env.ADVERTISERS_COLLECTION || 'ad_advertisers',
    AD_INVENTORY_COLLECTION: process.env.AD_INVENTORY_COLLECTION || 'ad_inventory_snapshot',
    // Ads run network-wide by default; a creator row with adsEnabled:false opts out
    // and is excluded from BOTH serving and the forecast, so we never sell what we
    // have promised not to use.
    AD_CREATOR_PREFS_COLLECTION: process.env.AD_CREATOR_PREFS_COLLECTION || 'ad_creator_prefs',
    // Per-video exceptions for a creator who otherwise carries ads, mirrored from the
    // post's own json_metadata. See utils/videoAdOptOut.js.
    AD_VIDEO_OPTOUTS_COLLECTION: process.env.AD_VIDEO_OPTOUTS_COLLECTION || 'ad_video_optouts',
    AD_INVENTORY_ENABLED: parseBool(process.env.AD_INVENTORY_ENABLED, true),
    AD_INVENTORY_INTERVAL_H: parseInt(process.env.AD_INVENTORY_INTERVAL_H) || 6,
    AD_INVENTORY_WINDOW_DAYS: parseInt(process.env.AD_INVENTORY_WINDOW_DAYS) || 30,
    // Engagement floor. Measured 2026-08-20: 18% of all sessions ended inside five
    // seconds. Those are not impressions and must not be counted as inventory.
    AD_MIN_ENGAGED_SECONDS: parseFloat(process.env.AD_MIN_ENGAGED_SECONDS) || 3,
    // Candidate slot positions as a PERCENTAGE of the video. 0 = pre-roll.
    //
    // Percentages rather than absolute seconds because 3Speak's catalogue is not one
    // length: "60 seconds in" is a third of the way through a three-minute video and
    // barely past the intro of a half-hour one, so an advertiser buying "60s" was
    // buying a different placement on every video it ran against. A percentage means
    // the same relative moment everywhere, and it makes short videos sellable at all
    // — a 90-second video has no 2-minute slot, but it does have a halfway point.
    //
    // Capped below 100: a break at the very end plays to a viewer who has already
    // finished, which is not a placement anybody should be sold.
    AD_SLOT_PERCENTS: (process.env.AD_SLOT_PERCENTS || '0,10,25,50,75')
        .split(',').map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 90),
    // How long an ad runs. A slot only exists on a video with room for the ad AND
    // content after it — nobody buys a mid-roll that runs into the credits.
    AD_LENGTH_SECONDS: parseInt(process.env.AD_LENGTH_SECONDS) || 15,
    // Bot/autoplay heuristic: this many sessions in the window with an average
    // session this short means the traffic is not people. Excluded from sellable
    // inventory and REPORTED in the admin snapshot rather than silently dropped.
    AD_SUSPECT_MIN_SESSIONS: parseInt(process.env.AD_SUSPECT_MIN_SESSIONS) || 50,
    AD_SUSPECT_MAX_AVG_SECONDS: parseFloat(process.env.AD_SUSPECT_MAX_AVG_SECONDS) || 5,
    AD_APPLY_MAX_PER_WINDOW: parseInt(process.env.AD_APPLY_MAX_PER_WINDOW) || 3,
    // One-time fee for us producing the spot, on top of the flight price. Charged
    // once per campaign, not per day, and folded into the same on-chain payment so
    // an advertiser sends one transfer rather than two.
    //
    // Not part of snapshotRates(), which covers per-format rates only, so this is
    // always the current figure — an advertiser holding an early-adopter rate card
    // still pays today's production fee.
    AD_PRODUCTION_FEE_HBD: parseFloat(process.env.AD_PRODUCTION_FEE_HBD) || 100,
    // Accounts allowed to sign a creator's ad preference ON THEIR BEHALF, via the
    // posting authority the creator granted them. HiveSigner and Butter Auth
    // sessions hold no client-side key, so without this the users least able to
    // sign would be the only ones unable to turn ads off on their own videos.
    // Kept to the account 3Speak actually signs with — creators have granted the
    // same authority to peakd.app, ecency.app and others, but we never sign as
    // those, so admitting them would only widen the blast radius.
    AD_SIGNING_DELEGATES: (process.env.AD_SIGNING_DELEGATES || 'threespeak')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // --- Beta gate ---
    // 'off'    every /advertise route except the operator admin surface 404s.
    // 'beta'   readable, but only ADS_BETA_USERS may APPLY or change an ad setting.
    // 'public' open to everyone.
    //
    // The frontend has a matching flag, but that one only hides the UI — anyone can
    // read a Vite bundle or flip a localStorage key. THIS is the gate that actually
    // holds, because both write paths carry a Hive signature, so the account is
    // proven rather than claimed. Note that 'beta' still leaves the audience figures
    // readable to anyone who knows the URL; use 'off' if that matters.
    ADS_STAGE: ['off', 'beta', 'public'].includes(String(process.env.ADS_STAGE || '').toLowerCase())
        ? String(process.env.ADS_STAGE).toLowerCase()
        : 'beta',
    // Share of ad revenue that goes to the creator side of the split. The creator
    // decides how much of it goes to the community the video was posted in; they
    // keep the rest. Both halves are optional — a creator who sets 0 keeps the lot.
    // Named rather than hardcoded because 50 otherwise ends up written into the
    // route, the signing endpoint, the UI and the message format independently.
    AD_CREATOR_POOL_PCT: CREATOR_POOL_PCT,
    AD_REFERRAL_POOL_PCT: REFERRAL_POOL_PCT,
    AD_ENCODER_POOL_PCT: ENCODER_POOL_PCT,
    AD_EARNER_REFERRAL_PCT: EARNER_REFERRAL_PCT,
    AD_EARNER_REFERRAL_DAYS: EARNER_REFERRAL_DAYS,
    // Who receives the encoders' cut. Empty switches it off (the platform keeps it).
    AD_ENCODER_ACCOUNT: (process.env.AD_ENCODER_ACCOUNT ?? 'encoder.pay').trim().toLowerCase().replace(/^@/, ''),
    /* Butter Auth, for asking who referred an advertiser. Credentials are a
     * confidential client's, so they belong on the server and nowhere else.
     * Unset means the lookup is skipped and the platform keeps the referral
     * share -- never a reason to fail a settlement. */
    BUTRAUTH_URL: process.env.BUTRAUTH_URL || 'https://butrauth.com',
    BUTRAUTH_CLIENT_ID: process.env.BUTRAUTH_CLIENT_ID || '',
    BUTRAUTH_CLIENT_SECRET: process.env.BUTRAUTH_CLIENT_SECRET || '',
    // What the community gets when a creator has never touched the setting: NOTHING.
    //
    // 🚨 This was an even split of the pool, and that was wrong. The argument for it
    // was that a creator who set neither number had opted into neither, so "I keep
    // everything" was no more neutral than any other choice. But the two are not
    // symmetric: the creator earned the share, and giving half of it away is a
    // decision only they can make. Defaulting to 25 meant every creator who never
    // opened the setting was donating half their ad income without being asked, and
    // would have found out from a payout rather than from us.
    //
    // Sharing with a community is opt IN. A creator who wants it sets it in
    // Settings → Content, and a stored 0 still means a deliberate 0 rather than
    // "unset" — the nullish checks that protect that are still required.
    AD_DEFAULT_COMMUNITY_PCT: (() => {
        const n = parseFloat(process.env.AD_DEFAULT_COMMUNITY_PCT);
        return Number.isInteger(n) && n >= 0 ? n : 0;
    })(),
    // Where a viewer's decision to be identified is stored. Deliberately a SEPARATE
    // collection from the watch log: `view-durations` is anonymous by design and
    // stays that way, so opting in adds a row here rather than changing the shape of
    // everything we already record about everyone.
    AD_VIEWER_PREFS_COLLECTION: process.env.AD_VIEWER_PREFS_COLLECTION || 'ad_viewer_prefs',

    // Watch records for viewers who opted in, and ONLY them. This is the seam the
    // reward metric will read: whatever we decide to pay on (completed ad views,
    // verified watch seconds, distinct days) gets derived from here.
    //
    // 🚨 Separate from `view-durations` on purpose. That log is anonymous for
    // everybody and must stay that way; identity belongs in a stream that exists
    // only because someone asked for it, so revoking consent is a delete of this
    // collection rather than a surgical edit of the log we keep on all viewers.
    AD_VIEWER_WATCH_COLLECTION: process.env.AD_VIEWER_WATCH_COLLECTION || 'ad_viewer_watch',

    // Continue watching (the home strip): where each opted-in viewer left a video,
    // copied from the player's short-lived `view-sessions` into `viewer_progress`
    // (services/viewerProgress.js). Same consent as the watch rows above, and
    // deleted with them on opt-out. Listed between MIN and MAX percent watched.
    VIEWER_PROGRESS_COLLECTION: process.env.VIEWER_PROGRESS_COLLECTION || 'viewer_progress',
    VIEWER_PROGRESS_SYNC_MIN: parseInt(process.env.VIEWER_PROGRESS_SYNC_MIN) || 2,

    // Premieres (routes/premieres.js, services/premieres.js): a scheduled post the
    // creator listed as a premiere. Its countdown page, "Notify me" reminders and a
    // live chat that runs from the start for the video's length plus a short grace,
    // then stays as timecoded "Premiere chat" messages.
    PREMIERE_CHAT_COLLECTION: process.env.PREMIERE_CHAT_COLLECTION || 'premiere_chat',
    PREMIERE_REMINDERS_COLLECTION: process.env.PREMIERE_REMINDERS_COLLECTION || 'premiere_reminders',
    // Minutes the chat stays open after the video's own end.
    PREMIERE_GRACE_MIN: parseInt(process.env.PREMIERE_GRACE_MIN) || 10,
    // A premiere whose video length is not known yet is treated as this long.
    PREMIERE_DEFAULT_DURATION_S: parseInt(process.env.PREMIERE_DEFAULT_DURATION_S) || 3600,
    // The scheduled-posts cron publishes a premiere this many minutes EARLY, so the
    // Hive post and its video are linked and ready when the countdown ends (the
    // watch page keeps showing the countdown until the start). One cron interval
    // plus a minute by default: the cron runs every SCHEDULED_POSTS_INTERVAL_MIN.
    PREMIERE_PUBLISH_LEAD_MIN: parseInt(process.env.PREMIERE_PUBLISH_LEAD_MIN)
        || ((parseInt(process.env.SCHEDULED_POSTS_INTERVAL_MIN, 10) || 5) + 1),
    PREMIERE_CHAT_MAX_CHARS: parseInt(process.env.PREMIERE_CHAT_MAX_CHARS) || 200,
    // Per viewer: messages per minute, and the least gap between two.
    PREMIERE_CHAT_PER_MIN: parseInt(process.env.PREMIERE_CHAT_PER_MIN) || 12,
    PREMIERE_CHAT_GAP_MS: parseInt(process.env.PREMIERE_CHAT_GAP_MS) || 1500,
    CONTINUE_WATCHING_MIN_PCT: parseFloat(process.env.CONTINUE_WATCHING_MIN_PCT ?? '10'),
    CONTINUE_WATCHING_MAX_PCT: parseFloat(process.env.CONTINUE_WATCHING_MAX_PCT ?? '75'),

    // Card reach (routes/cardReach.js): daily counters per video and surface of how
    // often its card was seen (sampled by the page, scaled back up here) and opened.
    // No viewer is stored. Rows older than CARD_REACH_TTL_DAYS expire on their own.
    CARD_REACH_COLLECTION: process.env.CARD_REACH_COLLECTION || 'card_reach_daily',
    CARD_REACH_TTL_DAYS: parseIntMin(process.env.CARD_REACH_TTL_DAYS, 400, 30),
    // The sample rates a page may report under; anything else is refused, so a
    // client cannot pick a tiny rate to multiply what it sends.
    CARD_REACH_RATES: (process.env.CARD_REACH_RATES || '1,0.5,0.25,0.1')
        .split(',').map(Number).filter((n) => n > 0 && n <= 1),
    // Most cards one address may report as seen per hour, and opens of one video
    // per address counted once per window.
    CARD_REACH_SEEN_PER_HOUR: parseIntMin(process.env.CARD_REACH_SEEN_PER_HOUR, 1500, 1),
    CARD_REACH_OPEN_WINDOW_MIN: parseIntMin(process.env.CARD_REACH_OPEN_WINDOW_MIN, 30, 1),

    // Ideas (routes/ideaShorts.js): idea shorts made by the 3speak-idea-shiller
    // pipeline, which seen marks belong to which account, and how long one read of
    // the live list is reused.
    IDEA_SHORTS_COLLECTION: process.env.IDEA_SHORTS_COLLECTION || 'idea-shorts',
    IDEA_SHORTS_SEEN_COLLECTION: process.env.IDEA_SHORTS_SEEN_COLLECTION || 'idea-short-seen',
    IDEA_SHORTS_CACHE_MS: parseIntMin(process.env.IDEA_SHORTS_CACHE_MS, 60 * 1000, 0),

    // Comment inbox (routes/commentInbox.js): what a creator marked done.
    COMMENT_INBOX_DONE_COLLECTION: process.env.COMMENT_INBOX_DONE_COLLECTION || 'comment_inbox_done',
    COMMENT_INBOX_DAYS: parseIntMin(process.env.COMMENT_INBOX_DAYS, 90, 7),

    // Shorts from this video (routes/clipIdeas.js, utils/clipIdeas.js): clip ranges
    // for a creator's own long video from replays, timestamped comments, chat and
    // the transcript. Watch sessions needed before replays count, suggestions
    // returned, how long one answer is kept, and the most watch rows read.
    CLIP_IDEAS_MIN_SESSIONS: parseIntMin(process.env.CLIP_IDEAS_MIN_SESSIONS, 5, 1),
    CLIP_IDEAS_MAX: parseIntMin(process.env.CLIP_IDEAS_MAX, 5, 1),
    CLIP_IDEAS_CACHE_MS: parseIntMin(process.env.CLIP_IDEAS_CACHE_MS, 10 * 60 * 1000, 0),
    CLIP_IDEAS_MAX_ROWS: parseIntMin(process.env.CLIP_IDEAS_MAX_ROWS, 20000, 100),

    // Global comment mutelist (utils/commentMutes.js): data/comment-mutelist.json
    // plus this collection, re-read every COMMENT_MUTES_TTL_MS.
    COMMENT_MUTES_COLLECTION: process.env.COMMENT_MUTES_COLLECTION || 'comment_mutes',
    COMMENT_MUTES_TTL_MS: parseIntMin(process.env.COMMENT_MUTES_TTL_MS, 5 * 60 * 1000, 1000),

    // @hiveio's Hive blacklist (utils/hiveBlacklist.js): those accounts are hidden
    // like hidden creators and their comments removed. Whose 'blacklisted' list is
    // read ('' turns it off), and how often it is read again: every 5 minutes, so
    // an account @hiveio adds is hidden within minutes (one small Hive call).
    HIVE_BLACKLIST_OBSERVER: String(process.env.HIVE_BLACKLIST_OBSERVER ?? 'hiveio').trim().replace(/^@/, '').toLowerCase(),
    HIVE_BLACKLIST_TTL_MS: parseIntMin(process.env.HIVE_BLACKLIST_TTL_MS, 5 * 60 * 1000, 60 * 1000),

    // Earnings over time (routes/creatorEarnings.js): one answer per account and
    // range is kept this many minutes.
    CREATOR_EARNINGS_CACHE_MIN: parseIntMin(process.env.CREATOR_EARNINGS_CACHE_MIN, 15, 0),
    // ─── Social: notification levels, "went live", polls, collab posts ───
    // Per followed creator All / Highlights / Off (utils/notifyLevels.js).
    NOTIFY_LEVELS_COLLECTION: process.env.NOTIFY_LEVELS_COLLECTION || 'notify_levels',
    // "Seen until" per bell section (utils/notifySeen.js): four dates per account, nothing more.
    NOTIFY_SEEN_COLLECTION: process.env.NOTIFY_SEEN_COLLECTION || 'notify-seen',
    // One row per stream that went live (services/liveNotify.js), read by the bell
    // feed (routes/notify.js) for the followers of its host. Kept LIVE_EVENTS_TTL_DAYS.
    LIVE_EVENTS_COLLECTION: process.env.LIVE_EVENTS_COLLECTION || 'live_events',
    LIVE_EVENTS_TTL_DAYS: parseInt(process.env.LIVE_EVENTS_TTL_DAYS) || 7,
    // The "went live" job (services/liveNotify.js): records streams for the bell
    // and web-pushes "@host is live" to followers. OFF unless set to true: the
    // push reaches every follower with notifications on, and production 3speak.tv
    // has no switch for it yet, so it goes on with the frontend that has one.
    LIVE_NOTIFY_ENABLED: parseBool(process.env.LIVE_NOTIFY_ENABLED, false),
    LIVE_NOTIFY_INTERVAL_SEC: Math.max(20, parseInt(process.env.LIVE_NOTIFY_INTERVAL_SEC) || 60),
    // The streaming servers whose public GET /streams is polled. Defaults to the
    // same list the ad gate asks about rooms (utils/liveRoom.js).
    LIVE_STREAMS_API_URLS: String(process.env.LIVE_STREAMS_API_URLS || process.env.LIVE_ROOM_API_URLS || 'https://live.3speak.tv')
        .split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean),
    // Hosts whose streams never reach the bell or a push (3speak.tv shows their
    // streams nowhere either: frontend VITE_FEED_EXCLUDED_HOSTS). Comma list.
    LIVE_EXCLUDED_HOSTS: String(process.env.LIVE_EXCLUDED_HOSTS ?? 'badadib,ashenadib')
        .split(',').map((u) => u.trim().toLowerCase()).filter(Boolean),
    // How long a "went live" stays in the bell after it started.
    LIVE_NOTIFY_FEED_HOURS: parseFloat(process.env.LIVE_NOTIFY_FEED_HOURS) || 24,
    // Polls on community snaps: one vote per account (routes/polls.js).
    POLL_VOTES_COLLECTION: process.env.POLL_VOTES_COLLECTION || 'poll_votes',
    // Collab posts: invites the co-creator accepts or declines (routes/collabs.js).
    COLLABS_COLLECTION: process.env.COLLABS_COLLECTION || 'collabs',
    // Sound pages (services/soundIndex.js, routes/sounds.js): which Shorts use which
    // sound. The index job runs every SOUND_INDEX_INTERVAL_MIN on the background-jobs
    // instance, SOUND_INDEX_BATCH Shorts per run (the backfill), and re-reads the
    // last SOUND_INDEX_RECHECK_H hours of Shorts each time. Library songs are named
    // from the editor's music list at SOUND_LIBRARY_URL (empty: no library names).
    SOUND_INDEX_ENABLED: parseBool(process.env.SOUND_INDEX_ENABLED, true),
    SOUND_INDEX_INTERVAL_MIN: parseIntMin(process.env.SOUND_INDEX_INTERVAL_MIN, 10, 1),
    SOUND_INDEX_BATCH: parseIntMin(process.env.SOUND_INDEX_BATCH, 200, 1),
    SOUND_INDEX_RECHECK_H: parseIntMin(process.env.SOUND_INDEX_RECHECK_H, 48, 1),
    SOUND_LIBRARY_URL: process.env.SOUND_LIBRARY_URL ?? 'https://3speak-editor.okinoko.io/music/library.json',
    SOUND_TRENDING_DAYS: parseIntMin(process.env.SOUND_TRENDING_DAYS, 7, 1),

    // Share of AD REVENUE that is paid out to viewers, in points of the whole.
    // At the defaults: creators+communities 50, viewers 10, platform 40.
    //
    // 🚨 This used to be a share of the PLATFORM's cut, so the 10 here paid viewers
    // 5 of every 100 and the 50/40/10 split everyone had agreed on was quietly a
    // 50/45/5. Changed 2026-09-04. If you are reading an older note, a period
    // settled before that date earmarked half of what this number now means.
    //
    // 🚨 Still funded from OUR side, which is the part that must not change: the
    // creator side receives its full AD_CREATOR_POOL_PCT either way, and what the
    // platform keeps is the remainder (100 - creator - viewer). Funding viewers out
    // of the creator pool would be paying them with creators' money, which is not
    // the deal creators agreed to.
    //
    // Since 2026-11-09 this is the share for watching AND listening: the old listener
    // points are folded in (see VIEWER_SHARE_PCT above).
    AD_VIEWER_POOL_PCT: VIEWER_SHARE_PCT,
    // Listening records of people who agreed to be identified for listening, and
    // only them: one row per (listener, kind, id), written by routes/audioListen.js.
    // Separate from the anonymous `listen-durations` for the same reason as viewers.
    AD_LISTENER_LISTEN_COLLECTION: process.env.AD_LISTENER_LISTEN_COLLECTION || 'ad_listener_listen',
    // When a listen counts: this share of the item really heard (unique coverage),
    // at most this many seconds per item, and per listener per UTC day (owner,
    // 2026-10-30: 50%, 60 min, 4 h; hour-long episodes are the norm in audio).
    AD_LISTENER_MIN_PCT: parseFloat(process.env.AD_LISTENER_MIN_PCT) || 50,
    AD_LISTENER_MAX_SECONDS: parseInt(process.env.AD_LISTENER_MAX_SECONDS, 10) || 3600,
    AD_LISTENER_DAILY_MAX_SECONDS: parseInt(process.env.AD_LISTENER_DAILY_MAX_SECONDS, 10) || 4 * 3600,

    // --- Booking, payment, serving, payout ---
    AD_CAMPAIGNS_COLLECTION: process.env.AD_CAMPAIGNS_COLLECTION || 'ad_campaigns',
    AD_CREATIVES_COLLECTION: process.env.AD_CREATIVES_COLLECTION || 'ad_creatives',
    AD_PAYMENTS_COLLECTION: process.env.AD_PAYMENTS_COLLECTION || 'ad_payments',
    AD_IMPRESSIONS_COLLECTION: process.env.AD_IMPRESSIONS_COLLECTION || 'ad_impressions',
    AD_PAYOUTS_COLLECTION: process.env.AD_PAYOUTS_COLLECTION || 'ad_payouts',
    // Operator-settable platform defaults (currently the per-format rate card),
    // one document keyed 'rates'. Config, not data: it survives an ad data purge,
    // and it is what lets a price change without a checker restart. Read through
    // utils/adSettings.js, never directly.
    AD_SETTINGS_COLLECTION: process.env.AD_SETTINGS_COLLECTION || 'ad_settings',
    // Where advertisers send HBD/HIVE. Defaults to the promotion account so this
    // works out of the box, but it is a SEPARATE setting on purpose: ad money and
    // promotion money are different books and will want to be told apart.
    AD_PAYMENT_ACCOUNT: process.env.AD_PAYMENT_ACCOUNT || process.env.PROMOTION_ACCOUNT || 'threespeakfund',
    // Flat tenancy, per day, per slot. Not a CPM: at ~271 deliverable plays a day a
    // per-impression price would quote numbers too small to mean anything, and it
    // rewards padding the count instead of finding the right audience.
    // HBD per SECOND of spot, per day of flight. A 15s spot for 7 days is
    // 0.5 * 15 * 7 = 52.5 HBD; a 5s spot the same length of time is 17.5.
    //
    // Per second because a 5-second spot and a 15-second one are not the same
    // product: the shorter one gives the viewer a third of the interruption, so it
    // should not cost the same. The old flat per-day rate charged both alike, which
    // quietly pushed every advertiser toward the longest spot allowed.
    // Launch rate card, set 2026-08-26. Dearest of the four on purpose: a mid-roll is
    // the most disruptive thing we do to a regular viewer, so it should cost the most.
    // 5s over 7 days = 52.5 HBD.
    /* 🚨 THESE MUST TRACK ad_settings. They are the fallback used when the settings
       document is missing, so a wipe of the ad_* collections falls back to whatever is
       written here. They were left at double the live rates, which meant clearing
       ad_settings would have silently doubled every price with nothing to show for it.
       Change one, change the other, and `advertisers.cjs rates` prints both side by side. */
    AD_PRICE_PER_SECOND_DAY_HBD: parseFloat(process.env.AD_PRICE_PER_SECOND_DAY_HBD) || 0.25,
    // --- Per-format rates. See utils/adFormats.js, which is the registry these feed.
    // Each format is a different product and prices on its own rate, on the SAME
    // per-second-per-day formula, so adding a format later is a rate plus a registry
    // entry rather than a second pricing path.
    //
    // A banner is a strip along the bottom of a frame the viewer keeps watching: it
    // interrupts nothing, so it is priced well under a roll. 0.15 * 15s * 7d = 15.75.
    // Cheapest: barely intrusive for viewers, and priced to pull in community ads.
    // 5s over 7 days = 8.75 HBD.
    AD_BANNER_PRICE_PER_SECOND_DAY_HBD: parseFloat(process.env.AD_BANNER_PRICE_PER_SECOND_DAY_HBD) || 0.12,
    // How long a banner may stay on screen. Longer than a roll's cap on purpose —
    // fifteen seconds of banner is a fraction of the imposition of fifteen seconds
    // of spot, and the price already scales with it.
    AD_BANNER_MAX_SECONDS: parseInt(process.env.AD_BANNER_MAX_SECONDS) || 20,
    /* THE TICKER: a line of text crawling along the bottom of the player, with the
     * advertiser's avatar, name and product. No creative file at all, which is the
     * point: anybody can book one without making an image or a video.
     *
     * Priced as a SHARE of the banner (owner, 2026-10-01: half), and of the banner's
     * LIVE platform rate, not its compiled one. So it follows the banner wherever it
     * moves, launch discount included, with no second number to keep in step. A
     * stored `set-rate video_ticker` still overrides it. */
    AD_TICKER_RATE_OF_BANNER: parseFloat(process.env.AD_TICKER_RATE_OF_BANNER) || 0.5,
    AD_TICKER_MAX_SECONDS: parseInt(process.env.AD_TICKER_MAX_SECONDS) || 20,
    // How soon the same viewer may see the same ticker again. Shorter than the banner's
    // window (owner, 2026-10-01): a line of text costs the viewer even less. Sent to the
    // page with each ticker so the browser's own seen-list uses the same number.
    AD_TICKER_FREQUENCY_CAP_MINUTES: parseInt(process.env.AD_TICKER_FREQUENCY_CAP_MINUTES) || 5,
    // The quiet period between two audio ads for one listener, whichever advertiser
    // (owner, 2026-11-04: 15 min). Without it only the 5-minute per-advertiser window
    // above spaced them out, so with few advertisers an ad came every 5 minutes.
    // 0 turns it off.
    AD_AUDIO_COOLDOWN_MINUTES: Number.isFinite(parseInt(process.env.AD_AUDIO_COOLDOWN_MINUTES))
        ? parseInt(process.env.AD_AUDIO_COOLDOWN_MINUTES) : 15,
    // Long enough for a sentence and a call to action, short enough to read while it moves.
    AD_TICKER_MAX_CHARS: parseInt(process.env.AD_TICKER_MAX_CHARS) || 140,
    /* How long a ticker must be on screen to be READABLE: base + per word, never under
     * the floor (community suggestion 2026-10-03, "a scale: 10 words, xx seconds").
     * 10 words -> 9s, 20 -> 14s, 25 -> 17s. The rate card publishes these so the page
     * shows the same scale, and attaching a message to a shorter booking is refused. */
    AD_TICKER_BASE_SECONDS: parseFloat(process.env.AD_TICKER_BASE_SECONDS) || 4,
    AD_TICKER_SECONDS_PER_WORD: parseFloat(process.env.AD_TICKER_SECONDS_PER_WORD) || 0.5,
    AD_TICKER_MIN_SECONDS: parseFloat(process.env.AD_TICKER_MIN_SECONDS) || 5,
    /* WHOSE CONTENT tickers may appear on. Same contract as AD_SELFPROMO_ALLOWED_OWNERS:
     * EMPTY MEANS NO RESTRICTION, so guard on `.length`. Public since 2026-10-01 (was
     * badadib during the beta); set a list here to narrow it again. */
    AD_TICKER_ALLOWED_OWNERS: String(process.env.AD_TICKER_ALLOWED_OWNERS ?? '')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    /* Who may BOOK a ticker. True = only ADS_BETA_USERS. Public (false) since
     * 2026-10-01; set true to put it back behind the beta. */
    AD_TICKER_BETA_ONLY: parseBool(process.env.AD_TICKER_BETA_ONLY, false),
    /* THE AUDIO SPOT (format audio_spot): the advertiser's OWN audio file, played in the
     * audio player, never on a video. (Only the ticker is spoken by us.) Priced a little
     * under the ticker (owner, 2026-11-01: "a bit cheaper"), as a share of the ticker's
     * LIVE rate, so it moves with it. A stored `set-rate audio_spot` overrides it.
     * Bookable only by ADS_BETA_USERS while true: audio spots play on the audio of
     * AD_AUDIO_TICKER_ALLOWED_OWNERS only (default badadib), too little to sell openly. */
    AD_AUDIO_SPOT_RATE_OF_TICKER: parseFloat(process.env.AD_AUDIO_SPOT_RATE_OF_TICKER) || 0.75,
    AD_AUDIO_SPOT_BETA_ONLY: parseBool(process.env.AD_AUDIO_SPOT_BETA_ONLY, true),
    // Longest clip, and largest upload before it is levelled and re-encoded.
    AD_AUDIO_SPOT_MAX_SECONDS: parseInt(process.env.AD_AUDIO_SPOT_MAX_SECONDS) || 30,
    AD_AUDIO_SPOT_MAX_MB: parseInt(process.env.AD_AUDIO_SPOT_MAX_MB) || 20,
    // The pre-upload spot. Priced ABOVE a roll: it is unskippable, it is the only
    // thing on screen, and the audience is creators rather than passers-by, which is
    // the most valuable audience on the platform to anyone selling to creators.
    // Every uploader sees this one, and we have more uploaders than viewers — so it
    // carries a premium even though viewers on other frontends never meet it.
    // 5s over 7 days = 35 HBD.
    AD_UPLOAD_GATE_PRICE_PER_SECOND_DAY_HBD: parseFloat(process.env.AD_UPLOAD_GATE_PRICE_PER_SECOND_DAY_HBD) || 0.35,
    // --- Banner burn-in (services/adBurner.js) ---
    // Burned segments are the ONE thing under /m whose bytes leave this box rather
    // than 302-ing to the CDN, so the cache is what keeps that affordable: a burned
    // segment is identical for every viewer of the same video and campaign.
    AD_BURN_CACHE_DIR: process.env.AD_BURN_CACHE_DIR || '/var/cache/3speak-ad-burn',

    /* Re-encode a spot's audio to match the video it is spliced into.
     *
     * Chrome refuses an audio sample-rate change inside one MSE SourceBuffer, and the
     * library is mixed — some videos are 44100, some 48000, every ad creative is
     * 44100 — so without this a spot silently fails to render on Chrome whenever the
     * two disagree. Off means the old behaviour: serve the creative untouched. */
    AD_AUDIO_NORMALISE: process.env.AD_AUDIO_NORMALISE !== 'false',
    /* How much quieter a spot plays than its creative, in dB (negative is quieter).
     * Spots are mixed louder than the videos they interrupt; 0 turns it off. Applied
     * in the same re-encode as the conform, so it only runs while that is on. */
    AD_GAIN_DB: Number.isFinite(parseFloat(process.env.AD_GAIN_DB)) ? parseFloat(process.env.AD_GAIN_DB) : -2,
    /* A landscape spot going into a PORTRAIT video is encoded landscape rather than
     * letterboxed into the portrait frame, so it fills the player's 16:9 box instead of
     * playing as a postage stamp inside the pillarbox. 'all', or a comma list of viewer
     * accounts while it is being tried out; empty is off. */
    AD_LANDSCAPE_ON_PORTRAIT: (process.env.AD_LANDSCAPE_ON_PORTRAIT || '').trim().toLowerCase(),
    AD_BURN_CACHE_MAX_MB: parseInt(process.env.AD_BURN_CACHE_MAX_MB) || 2048,
    AD_BURN_TIMEOUT_MS: parseInt(process.env.AD_BURN_TIMEOUT_MS) || 30000,
    // Banner geometry, as a percentage of the frame it is composited into — the same
    // content is encoded at several resolutions and the banner has to be the same
    // relative size on each of them.
    AD_BANNER_WIDTH_PCT: parseFloat(process.env.AD_BANNER_WIDTH_PCT) || 60,
    // Bounded on the other axis too, so a square creative lands as a small centred
    // mark along the bottom instead of a 60%-of-the-frame takeover.
    AD_BANNER_MAX_HEIGHT_PCT: parseFloat(process.env.AD_BANNER_MAX_HEIGHT_PCT) || 15,
    /* Hard ceiling on how tall a burned banner may be, in pixels of the rendition it
     * is burned into. Paired with AD_BANNER_MAX_HEIGHT_PCT, and the smaller wins.
     *
     * The percentage keeps a banner legible on a small rendition; this stops it
     * growing with the screen on a large one. 240 is the height the recommended
     * creative (1456x240) already is, so a well-made banner is unaffected and only an
     * oversized or squarer upload is scaled down to fit. */
    /* Skippable rolls: how long a viewer must watch before a Skip button appears, and
     * the shortest spot that gets one at all.
     *
     * A short spot is over before a skip would help, and offering one on a 6-second ad
     * mostly teaches people to look for the button instead of the ad. Below the
     * threshold the spot simply plays.
     *
     * ⚠️ Sent to the player rather than hardcoded there, so these can move without a
     * frontend deploy — and so what the page offers can never disagree with what the
     * server believes it sold.
     *
     * This does NOT change what an advertiser is billed. An impression still completes
     * only once enough of the spot has actually played, so a spot skipped at five
     * seconds was never billed for; skipping just stops us holding somebody hostage to
     * an ad nobody is being charged for anyway.
     */
    /* Accounts exempt from the never-an-ad-on-your-own-video rule.
     *
     * ⚠️ TESTING ONLY, and empty by default so the rule holds for everybody unless
     * somebody deliberately opts an account out. It exists because the trial has one
     * allowlisted owner and that owner is also the tester: every ad is on their own
     * content, so the self-view rule blocks every test they try to run.
     *
     * 🚨 REMOVE BEFORE LAUNCH. An account left in here earns from replaying its own
     * uploads, which is the exact behaviour the rule was added to stop.
     */
    AD_SELF_VIEW_ALLOWED_ACCOUNTS: (process.env.AD_SELF_VIEW_ALLOWED_ACCOUNTS || '')
      .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),

    /* How long a banner runs before its close button appears.
     *
     * Not from the first frame: an ad that can be dismissed instantly is an ad nobody
     * reads, and the advertiser bought seconds on screen rather than a button. Five is
     * long enough to see whose it is and short enough not to feel trapped, which is
     * the same bargain the skippable roll makes.
     *
     * Sent to every player, so the burned banner, the mobile overlay and the watch
     * page cannot drift apart on a number that is really one decision.
     */
    AD_BANNER_CLOSE_AFTER_SECONDS: parseFloat(process.env.AD_BANNER_CLOSE_AFTER_SECONDS) || 5,

    AD_SKIP_AFTER_SECONDS: parseFloat(process.env.AD_SKIP_AFTER_SECONDS) || 5,
    AD_SKIP_MIN_SPOT_SECONDS: parseFloat(process.env.AD_SKIP_MIN_SPOT_SECONDS) || 7,

    AD_BANNER_MAX_HEIGHT_PX: parseInt(process.env.AD_BANNER_MAX_HEIGHT_PX, 10) || 240,

    AD_BANNER_MARGIN_PCT: parseFloat(process.env.AD_BANNER_MARGIN_PCT) || 6,
    // Burned into the picture with the banner, never drawn in the page: disclosure
    // has to survive everything the ad itself survives.
    AD_BANNER_LABEL: process.env.AD_BANNER_LABEL || 'Ad',
    // --- What a banner creative has to BE ---
    // The burn fits the image inside a box that is 60% of the frame's width and 15%
    // of its height. On a 16:9 frame that box is about 7:1, so a creative near that
    // shape fills it and anything squarer lands small and centred with the video
    // showing either side — technically fine, visibly not what the advertiser
    // pictured. The range is generous around that ideal rather than pinned to it.
    AD_BANNER_MIN_ASPECT: parseFloat(process.env.AD_BANNER_MIN_ASPECT) || 3,
    AD_BANNER_MAX_ASPECT: parseFloat(process.env.AD_BANNER_MAX_ASPECT) || 12,
    // 728 is the long-standing leaderboard width and the point below which the image
    // is being upscaled on a 720p frame rather than fitted into it.
    AD_BANNER_MIN_WIDTH: parseInt(process.env.AD_BANNER_MIN_WIDTH) || 728,
    // Sanity bounds. A banner is a strip on a video, not a poster.
    AD_BANNER_MAX_WIDTH: parseInt(process.env.AD_BANNER_MAX_WIDTH) || 4000,
    AD_BANNER_MAX_HEIGHT: parseInt(process.env.AD_BANNER_MAX_HEIGHT) || 1000,
    // What we tell advertisers to make. Fills the box on a 16:9 frame at 1080p
    // without upscaling, and is a shape every design tool already has a preset for.
    AD_BANNER_RECOMMENDED: process.env.AD_BANNER_RECOMMENDED || '1456x240',
    // --- Upload-gate conversion credit (utils/adCredit.js) ---
    // The gate pays the creator who watched the spot, but only once they publish the
    // upload it gated. These four numbers are the whole anti-farm story.
    // How long they have to publish before the credit expires. Generous: someone can
    // reasonably start an upload, get interrupted, and come back tomorrow.
    AD_GATE_CONVERSION_DAYS: parseInt(process.env.AD_GATE_CONVERSION_DAYS) || 7,
    // Wait after publishing before the credit is money. A Hive post with no votes can
    // still be removed by its author, so "published" is not yet durable — paying on
    // the instant would buy a post that can be deleted a minute later, repeatedly.
    AD_GATE_SETTLE_HOLD_HOURS: parseInt(process.env.AD_GATE_SETTLE_HOLD_HOURS) || 48,
    // A two-second clip is not the upload we were paying for.
    AD_GATE_MIN_VIDEO_SECONDS: parseInt(process.env.AD_GATE_MIN_VIDEO_SECONDS) || 30,
    // Backstop the hold cannot provide: it stops publish-and-delete, not someone
    // posting thirty real-but-worthless videos a day. Deliberately far above what any
    // genuine creator will hit in one payout period.
    /* Who sees the PRE-UPLOAD spot, by the account doing the uploading.
     *
     * 🚨 OPPOSITE DEFAULT TO ADS_ALLOWED_OWNERS, deliberately. There, an explicit empty
     * value DISABLES the allowlist and opens ads to every creator. Here an empty value
     * means NOBODY sees the gate. This one stands between a creator and their own
     * upload, so the failure that costs least is showing it to too few people, not too
     * many — and a brand-new surface should not be able to open itself to everyone by
     * someone clearing a variable.
     */
    /* Accounts treated as NOT premium for ad purposes, whatever their subscription says.
     *
     * Testing only. A Pro subscriber never sees an ad, which makes the ad surfaces
     * impossible to exercise from a subscribed account — and the people testing them are
     * exactly the people who subscribed. This overrides the check for those accounts
     * without touching anybody's real subscription, so nothing has to be cancelled and
     * restored to run a test.
     *
     * 🚨 EMPTY THIS BEFORE LAUNCH. Every name in here is a paying subscriber who will be
     * shown advertising they have paid not to see.
     */
    AD_PREMIUM_OVERRIDE_ACCOUNTS: (process.env.AD_PREMIUM_OVERRIDE_ACCOUNTS || '')
      .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),

    AD_GATE_ALLOWED_UPLOADERS: (process.env.AD_GATE_ALLOWED_UPLOADERS === undefined
      ? 'ashenadib'
      : process.env.AD_GATE_ALLOWED_UPLOADERS)
      .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),

    AD_GATE_MAX_CREDITS_PER_PERIOD: parseInt(process.env.AD_GATE_MAX_CREDITS_PER_PERIOD) || 10,
    // A booked-but-unpaid campaign holds its slot this long. Without a hold, two
    // advertisers can book the same position and both then pay for it, and one of
    // them has to be refunded a flight they had every reason to think they owned.
    // With one, an abandoned booking cannot take a position off the market forever.
    AD_SLOT_HOLD_HOURS: parseInt(process.env.AD_SLOT_HOLD_HOURS) || 24,
    // Shortest flight an advertiser can book. Independent of AD_PAYOUT_PERIOD_DAYS:
    // revenue accrues by time overlap, so a one-day flight simply earns its whole
    // price inside whichever settlement period contains it. What it does change is
    // that a creator can now wait most of a week to be paid for a flight that ran for
    // a day, which is a property of the settlement cadence, not of this number.
    /* How steeply a longer flight gets cheaper per day.
     *
     * Price is rate x seconds x days^K. At K = 1 that is the old straight line, where
     * thirty days costs thirty times one day. Below 1 the curve bends: each extra day
     * costs a little less than the one before it, so a long booking is worth making.
     *
     * 0.85 leaves the ONE-DAY price untouched (1^K is 1, whatever K is) and discounts
     * from there — about 17% off three days, 26% off a week, 39% off a month. The entry
     * price is the one an advertiser judges us on, so the discount is funded by longer
     * flights rather than by the cheapest thing on the card.
     *
     * ⚠️ Delivery stays LINEAR. A thirty-day flight still gets thirty days of plays and
     * its forecast still says so; only the price bends. That is the whole trade: unsold
     * slot time earns nothing and cannot be stockpiled, so discounting duration to fill
     * it is worth more than holding the line.
     *
     * 🚨 Sent to the page as `dayCurveK` and used from there, never re-declared in the
     * frontend. The quote shown and the price written have to be the same arithmetic.
     */
    AD_DAY_CURVE_K: (() => {
      const k = parseFloat(process.env.AD_DAY_CURVE_K);
      // Outside (0, 1] this stops being a volume discount: above 1 it PENALISES long
      // flights, at or below 0 it inverts or divides by nothing.
      return Number.isFinite(k) && k > 0 && k <= 1 ? k : 0.85;
    })(),

    AD_MIN_CAMPAIGN_DAYS: parseInt(process.env.AD_MIN_CAMPAIGN_DAYS) || 1,
    AD_MAX_CAMPAIGN_DAYS: parseInt(process.env.AD_MAX_CAMPAIGN_DAYS) || 90,
    // A viewer sees at most one ad per this window, per campaign. Without it a
    // binge session would carry the same spot a dozen times and burn the audience.
    // --- Shorts spot (utils/adFormats.js `shorts_roll`) ---
    // A full-screen VERTICAL spot shown BETWEEN shorts, never inside one. Short.jsx
    // has said since ads existed: "If shorts ever carry ads it needs its own slot
    // type, not the mid-roll rules borrowed" — putting a 15s roll in front of a 12s
    // short delivers an impression to someone who never wanted the content.
    // Kept low while the shorts audience is small. 5s over 7 days = 4.18 HBD (with the
    // day curve, see AD_DAY_CURVE_K). 0.16 is the standard rate from 2026-11-01 (owner).
    AD_SHORTS_PRICE_PER_SECOND_DAY_HBD: parseFloat(process.env.AD_SHORTS_PRICE_PER_SECOND_DAY_HBD) || 0.16,
    // Shorter than a watch-page roll on purpose: the whole surface is built on quick
    // swipes and the tolerance for a spot is correspondingly lower.
    AD_SHORTS_MAX_SECONDS: parseInt(process.env.AD_SHORTS_MAX_SECONDS) || 10,
    // 🚨 The pacing for THIS surface is counted in SHORTS WATCHED, not minutes —
    // a viewer swiping through shorts covers ten of them in well under the
    // time-based cooldown, so minutes would let the feed carry an ad almost
    // continuously (or, tuned the other way, almost never).
    AD_SHORTS_EVERY_N: parseInt(process.env.AD_SHORTS_EVERY_N) || 5,
    /* LIVE STREAMS (surface 'live', routes/adServe.js). A stream has no length, and
     * every placement is a PERCENT of the content, so a stream is priced and placed
     * as if it were a video of this many seconds, counted from when the viewer
     * started watching. Ticker + page-drawn banner during the stream, and a video
     * roll only as a PRE-ROLL, played by the page before the stream starts (nothing
     * can be spliced into a WebRTC stream). AD_LIVE_ENABLED=false switches the
     * surface off without a deploy. */
    AD_LIVE_ENABLED: process.env.AD_LIVE_ENABLED !== 'false',
    AD_LIVE_ASSUMED_SECONDS: parseInt(process.env.AD_LIVE_ASSUMED_SECONDS, 10) || 300,
    /* Which booked roll slots may play as a stream's pre-roll, in percent. A stream has
     * no timeline, so any roll can only play before it: every bookable slot does by
     * default (owner, 2026-10-21; was 0 and 50), and when several qualify the EARLIEST
     * booked position wins (see the live pick in routes/adServe.js). A list here
     * narrows it; empty switches live pre-rolls off. */
    AD_LIVE_ROLL_SLOT_PERCENTS: (process.env.AD_LIVE_ROLL_SLOT_PERCENTS ?? process.env.AD_SLOT_PERCENTS ?? '0,10,25,50,75')
      .split(',').map((x) => x.trim()).filter(Boolean).map(Number).filter(Number.isFinite),
    // Let the SAME shorts spot come round again instead of waiting out the repeat cap.
    //
    // 🚨 A TESTING SWITCH. It must not be left on. The repeat cap is the thing that
    // stops one advertiser following a viewer down the feed, and with this true the
    // rotation collapses to whichever campaign sorts first — so with a single flight
    // booked, every AD_SHORTS_EVERY_N shorts carries that same spot, forever.
    //
    // It exists because the single-campaign case makes a working cap look exactly
    // like a broken feature: you watch one spot, and the surface goes silent for the
    // next AD_FREQUENCY_CAP_MINUTES. Verifying the playback hand-off needs the spot
    // to come back on demand, and booking a second flight to work around your own
    // frequency cap is a worse answer than a documented switch.
    //
    // Ignores BOTH exclusions the shorts branch applies: the session cap for a named
    // viewer, and the adKeys the client reports already having been shown. Nothing
    // else — the approval gate, the owner allowlist, the cadence and the premium
    // check all still hold. Server-side so it flips without a frontend rebuild.
    AD_SHORTS_IGNORE_REPEAT_CAP: String(process.env.AD_SHORTS_IGNORE_REPEAT_CAP || '').toLowerCase() === 'true',
    // Vertical means vertical: 9:16 is 0.5625, so anything at or above ~0.8 is a
    // square or a landscape video and would letterbox into black bars either side of
    // a full-screen portrait player.
    AD_SHORTS_MAX_ASPECT: parseFloat(process.env.AD_SHORTS_MAX_ASPECT) || 0.8,
    AD_SHORTS_MIN_WIDTH: parseInt(process.env.AD_SHORTS_MIN_WIDTH) || 480,
    AD_SHORTS_RECOMMENDED: process.env.AD_SHORTS_RECOMMENDED || '1080x1920',

    // --- Anti-fraud + viewer comfort (routes/adServe.js) ---
    // How long after ANY ad — whoever it was for — before this viewer is offered
    // another. 🚨 OFF by default (0), deliberately.
    //
    // The complaint it was built for was "five videos, five different advertisers in
    // a row", but the honest fix for that turned out to be per-AD, not per-viewer:
    // AD_FREQUENCY_CAP_MINUTES has always stopped the SAME advertiser repeating, it
    // just could not survive navigation for anyone not signed in, because capId is
    // per page load. Ads now carry an opaque adKey the client remembers, which closes
    // that without silencing the whole surface.
    //
    // A blanket cooldown on top of that costs real delivery, and adPayouts.js
    // measures under-delivery against the forecastImpressions written at BOOKING
    // time — so every flight sold before it was switched on refunds more. Leave it at
    // 0 unless someone deliberately wants fewer ads per viewer AND the inventory
    // forecast has been taught to expect it.
    AD_COOLDOWN_MINUTES: parseInt(process.env.AD_COOLDOWN_MINUTES) || 0,
    // Refuse a burned/ad segment that is being pulled faster than its own playlist
    // says it can be watched. A real player asks for segment N roughly N segment-
    // durations in; a script asks for all of them at once. Costs a genuine viewer
    // nothing and makes each forged impression take its full wall-clock time.
    AD_PACING_ENABLED: parseBool(process.env.AD_PACING_ENABLED, true),
    // The share of a spot's honest running time that must really have passed before
    // a segment counts. A FRACTION rather than a fixed grace on purpose: hls.js reads
    // ahead, so segment fetches run early by an amount that depends on the
    // connection, and "the full time minus 12 seconds" is unsatisfiable for a
    // ten-second banner — which is how the first version of this passed a bot
    // pulling every segment in one round trip. Erring generous: an uncounted real
    // impression costs a little revenue accuracy, a counted fake one costs trust.
    AD_PACING_MIN_FRACTION: parseFloat(process.env.AD_PACING_MIN_FRACTION) || 0.5,
    /* 🚨 HOW MUCH OF A SPOT HAS TO PLAY BEFORE IT IS BILLED AND PAID OUT.
     *
     * Three seconds of the ad ACTUALLY ON SCREEN. Not a share of the booking, not a
     * fetch of the closing segment: the seconds the viewer really saw.
     *
     * The old rule was "the player asked for the last segment, and did so at least
     * half the spot's length after the first one". Both halves were wrong. Segment
     * requests run ahead of playback by however much the player buffers, so a
     * five-segment 29s spot had its closing segment REQUESTED about eleven seconds in
     * while it does not PLAY until 24.6s — under the 14.5s the fraction demanded. The
     * threshold was unreachable and shorts spots could never complete, whoever
     * watched them. And a viewer who watched ten honest seconds and moved on never
     * caused that request at all, so they counted for nothing either.
     *
     * Delivery is now reported by the player as seconds of ad that really played, and
     * measured against this. The full watched figure is kept alongside it
     * (`watchedSeconds` on the impression) so "billed" and "watched to the end" stay
     * separate questions — this decides the first, not the second.
     */
    AD_COUNT_AFTER_SECONDS: parseFloat(process.env.AD_COUNT_AFTER_SECONDS) || 3,
    // Ad requests per minute from one address. Held IN MEMORY and never persisted —
    // the IP is used and dropped inside the request, exactly as watchTracking.js
    // already does for country lookup. Set high enough that shared connections
    // (offices, schools, mobile carriers) are never the ones who hit it.
    // Was 40 until 2026-09-29. The whole platform makes ~3k ad sessions a WEEK, so
    // 10 a minute from one address is still far above any real shared connection.
    AD_SESSION_RATE_PER_MIN: parseInt(process.env.AD_SESSION_RATE_PER_MIN) || 10,

    // How many advertisers may hold the SAME position over overlapping flights.
    //
    // Was effectively 1: the rate card said a booking "buys the slot across the
    // network for the whole flight", and it had to, because forecastPerDay() reads
    // the inventory for a percent and knew nothing about co-holders — so two
    // campaigns on the 10% slot were each quoted 2322 impressions, each delivered
    // ~1161, and both were automatically refunded half their money. We sold the same
    // thing twice.
    //
    // Sharing is safe now only because the quote is holder-aware: a flight joining a
    // position is forecast its SHARE of that position, so what it is promised is what
    // rotation actually delivers. Raising this without that division would bring the
    // double-selling straight back.
    AD_SLOT_MAX_SHARES: parseInt(process.env.AD_SLOT_MAX_SHARES) || 3,

    AD_FREQUENCY_CAP_MINUTES: parseInt(process.env.AD_FREQUENCY_CAP_MINUTES) || 15,
    // The same cap for BANNERS, which are cheaper to sit through than a roll: a banner
    // shares the picture for a few seconds and never takes the viewer's time away, so
    // the window that stops a roll burning an audience is longer than a banner needs.
    // Kept separate rather than derived, because the right number for one says nothing
    // about the right number for the other.
    AD_BANNER_FREQUENCY_CAP_MINUTES: parseInt(process.env.AD_BANNER_FREQUENCY_CAP_MINUTES) || 10,
    // An impression counts once the viewer has actually watched this much of the
    // spot. Measured server-side from segment fetches, never a client pixel.
    AD_IMPRESSION_MIN_SECONDS: parseFloat(process.env.AD_IMPRESSION_MIN_SECONDS) || 2,
    AD_SESSION_TTL_MINUTES: parseInt(process.env.AD_SESSION_TTL_MINUTES) || 240,
    // Payouts. OFF by default: a payout run that transfers real HBD must be turned
    // on deliberately, never by deploying a default.
    AD_PAYOUTS_ENABLED: parseBool(process.env.AD_PAYOUTS_ENABLED, false),
    AD_PAYOUTS_LIVE: parseBool(process.env.AD_PAYOUTS_LIVE, false),
    AD_PAYOUT_INTERVAL_H: parseInt(process.env.AD_PAYOUT_INTERVAL_H) || 24,
    // A transfer that fails (a Hive node answering garbage for a few seconds) goes back
    // to pending. Without a follow-up it waited a whole AD_PAYOUT_INTERVAL_H for the
    // next run: on 2026-11-27 that held the 12 biggest payouts back for ~19 hours. One
    // extra payPending pass this many minutes after a run that left failures behind.
    // 0 turns the follow-up off.
    AD_PAYOUT_RETRY_MIN: (() => {
        const n = parseInt(process.env.AD_PAYOUT_RETRY_MIN, 10);
        return Number.isFinite(n) && n >= 0 ? n : 15;
    })(),
    // The smallest payout worth sending, as an HBD-equivalent. 0.001 is Hive's own
    // precision for both HBD and HIVE, so this is the smallest amount that can exist
    // on chain rather than a policy choice. Anything under it cannot be transferred at
    // all; it is carried to the next period, never dropped.
    // ⚠️ parseFloat||default means 0 falls back to the default. That is deliberate —
    // a zero floor would queue transfers of 0.000 that every node rejects.
    AD_PAYOUT_MIN_HBD: parseFloat(process.env.AD_PAYOUT_MIN_HBD) || 0.001,

    // The smallest UNDER-DELIVERY SHORTFALL worth banking as advertiser credit. This is
    // deliberately NOT the send minimum above: that one is a chain constraint (0.001 is
    // the smallest amount Hive can represent), while this is a judgement about whether a
    // credit line is worth existing. A credit of a tenth of a cent clutters an
    // advertiser's ledger to no purpose, and it is never transferred, so precision does
    // not bind it. Dropping the send floor must not quietly start banking dust.
    AD_CREDIT_MIN_HBD: parseFloat(process.env.AD_CREDIT_MIN_HBD) || 0.01,
    // Payouts settle by PERIOD, not per campaign. Dividing a single campaign's fee
    // by its own impressions made a creator's rate depend on which campaign the
    // rotation happened to give them: 10 plays of a short expensive flight paid 20x
    // the same 10 plays of a long cheap one. Pooling every campaign's accrued
    // revenue over a fixed window gives one rate per period for everyone, and pays
    // on a predictable cadence instead of whenever some advertiser's flight ends.
    // How much time one settlement covers. Shorter pays people sooner, which matters
    // now that a flight can be a single day.
    //
    // NOT one day, deliberately. Three reasons, and they all point the same way:
    //   - the payout job runs every AD_PAYOUT_INTERVAL_H (24h), so a one-day period has
    //     no headroom at all: one deferred run, and settlement is a whole period behind.
    //     Deferral is normal, not exceptional — settlePeriod refuses to guess a
    //     community when Hive RPC is unreachable, and waits.
    //   - shorter windows mean smaller per-recipient amounts, so MORE people fall under
    //     the minimum sendable amount and carry. Past a point, shortening the period
    //     pays people less often rather than more.
    //   - every period is an on-chain transfer per recipient. Seven days is ~4 a month
    //     in someone's wallet, three is ~10, one is 30 of them too small to read.
    //
    // 🚨 Periods are epoch-anchored (floor(ts / PERIOD_MS)), so changing this re-derives
    // every boundary AND every key. Safe to change while no period has settled; after
    // that it orphans the carry chain, because a carryTo key written under the old
    // length matches no period under the new one.
    AD_PAYOUT_PERIOD_DAYS: parseInt(process.env.AD_PAYOUT_PERIOD_DAYS) || 3,

    /* Where a period BOUNDARY falls, as minutes past midnight UTC.
     *
     * Without this the anchor is the Unix epoch, so every boundary lands at 00:00 UTC —
     * 02:00 in Berlin. A settlement that fails then is noticed the next morning at the
     * earliest, and the run that moves real money is the one you least want to find out
     * about late. 420 is 07:00 UTC: 09:00 Berlin in summer, 08:00 in winter, a working
     * hour either way.
     *
     * 🚨 Changing this re-derives every boundary AND every key, exactly like changing the
     * period length, and it does more than orphan the carry chain: it BLOCKS SETTLEMENT.
     * A key is the start date, so moving a boundary within the same day gives the new
     * window a key an already-settled period is holding — settlePeriod finds a settled
     * doc under that key, returns immediately, and nothing after it ever settles. Seen
     * for real: shifting 00:00 to 14:07 left fourteen impressions unpaid with no error
     * anywhere, because a silent early return is what "already settled" looks like.
     *
     * So when this changes, the period documents have to go with it. Re-key them rather
     * than delete: they record settlements that really moved money.
     */
    AD_PAYOUT_PERIOD_OFFSET_MIN: parseInt(process.env.AD_PAYOUT_PERIOD_OFFSET_MIN, 10) || 420,
    AD_PAYOUT_PERIODS_COLLECTION: process.env.AD_PAYOUT_PERIODS_COLLECTION || 'ad_payout_periods',
    // How long an unpaid booking may hold credit before it is released back to the
    // advertiser's balance. Without this a booking that is created and abandoned
    // locks credit up forever — there is no cancel route and no other expiry.
    AD_BOOKING_EXPIRY_DAYS: parseInt(process.env.AD_BOOKING_EXPIRY_DAYS) || 30,

    // 🚨 SERVING ALLOWLIST. While this is non-empty, ads run ONLY on videos owned by
    // these accounts — every other creator's videos carry nothing, no matter what a
    // campaign booked or what the client asks for. Enforced in utils/adEligibility.js
    // (the single decision point) so no caller can route around it, and applied to
    // the inventory forecast too: we must never sell what we will not serve.
    // Empty = no restriction. Set to `badadib` for the first live trial.
    ADS_ALLOWED_OWNERS: (process.env.ADS_ALLOWED_OWNERS === undefined ? 'badadib' : process.env.ADS_ALLOWED_OWNERS)
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // Keep in step with ALWAYS_ON_TEST_USERS in the frontend's utils/config.js.
    ADS_BETA_USERS: (process.env.ADS_BETA_USERS || 'badadib,meno,tibfox,coolmole')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    AD_CATEGORIES: (process.env.AD_CATEGORIES
        || 'defi,dapp,exchange,gaming,nft,infrastructure,dao,media,education,event,tooling,other')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // Curator page (routes/curation.js): a voter's picks on 3Speak, their curation
    // rewards and "found it early" badges, read from Hive account history and kept
    // in memory per account for CURATION_CACHE_MIN. A vote is EARLY when the votes
    // before it carried at most CURATION_EARLY_SHARE of the post's vote weight and the
    // post went on to at least CURATION_EARLY_MIN_VOTES votes.
    CURATION_DAYS: Math.min(Math.max(parseInt(process.env.CURATION_DAYS, 10) || 30, 1), 90),
    CURATION_CACHE_MIN: Math.max(parseInt(process.env.CURATION_CACHE_MIN, 10) || 10, 1),
    CURATION_MAX_PICKS: Math.min(Math.max(parseInt(process.env.CURATION_MAX_PICKS, 10) || 60, 1), 200),
    CURATION_EARLY_SHARE: parseFloat(process.env.CURATION_EARLY_SHARE ?? '0.1'),
    CURATION_EARLY_MIN_VOTES: parseInt(process.env.CURATION_EARLY_MIN_VOTES, 10) || 10,
    // ── Podcast feeds (routes/rss.js), Podcasting 2.0 tags ──
    // Where the per-episode files the feeds link live: chapters JSON and the
    // transcripts. Served by this checker under /rss (3speak.tv only proxies the
    // .xml feeds and /img/c/ covers), so the default is this checker's public host.
    RSS_FILES_BASE_URL: (process.env.RSS_FILES_BASE_URL || 'https://checker.3speak.tv/rss').replace(/\/+$/, ''),
    // <podcast:liveItem> for a channel's streams, read from the live server
    // (LIVE_ROOM_API_URLS, first one) and cached per channel this long.
    RSS_LIVE_ITEMS_ENABLED: process.env.RSS_LIVE_ITEMS_ENABLED !== 'false',
    RSS_LIVE_CACHE_MS: parseInt(process.env.RSS_LIVE_CACHE_MS, 10) || 60 * 1000,
    // <podcast:soundbite>: Shorts made from an audiogram of an episode, looked
    // for this long after the episode came out.
    RSS_SOUNDBITE_WINDOW_DAYS: parseInt(process.env.RSS_SOUNDBITE_WINDOW_DAYS, 10) || 30,

    // ── Speaky AI (routes/askBot.js, services/askBot.js) ──
    // A chat bot for short questions about Hive, Magi and 3Speak, answered by
    // Claude through the public tools of the 3Speak MCP server. Off unless
    // ASK_BOT_ENABLED=true AND ANTHROPIC_API_KEY is set (read by the SDK itself).
    ASK_BOT_ENABLED: parseBool(process.env.ASK_BOT_ENABLED, false),
    ASK_BOT_MODEL: String(process.env.ASK_BOT_MODEL || 'claude-haiku-5-5').trim(),
    ASK_BOT_MCP_URL: String(process.env.ASK_BOT_MCP_URL || 'https://mcp.3speak.tv/mcp').trim(),
    // Questions are short: longer ones are refused, not cut.
    ASK_BOT_MAX_CHARS: Math.min(Math.max(parseInt(process.env.ASK_BOT_MAX_CHARS, 10) || 300, 20), 2000),
    // Answers are short: the model is told so, and the stream is cut past this many characters.
    ASK_BOT_MAX_ANSWER_CHARS: Math.max(parseInt(process.env.ASK_BOT_MAX_ANSWER_CHARS, 10) || 1200, 200),
    // Output tokens per answer, thinking and tool calls included.
    ASK_BOT_MAX_TOKENS: Math.max(parseInt(process.env.ASK_BOT_MAX_TOKENS, 10) || 3000, 500),
    // Earlier messages sent along for follow-up questions.
    ASK_BOT_HISTORY: Math.min(Math.max(parseInt(process.env.ASK_BOT_HISTORY, 10) || 6, 0), 20),
    // Questions per signed-in account per UTC day (3Speak Pro members get ASK_BOT_DAILY_PRO,
    // a Pro perk, owner 2026-12-06), and for everyone together (the cost ceiling).
    ASK_BOT_DAILY_PER_USER: Math.max(parseInt(process.env.ASK_BOT_DAILY_PER_USER, 10) || 10, 1),
    ASK_BOT_DAILY_PRO: Math.max(parseInt(process.env.ASK_BOT_DAILY_PRO, 10) || 50, 1),
    // Accounts with no daily limit of their own (owner 2026-12-06: tibfox). The total
    // for everyone and the per-IP limit still apply to them.
    ASK_BOT_UNLIMITED_USERS: (process.env.ASK_BOT_UNLIMITED_USERS ?? 'tibfox')
        .split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean),
    ASK_BOT_DAILY_TOTAL: Math.max(parseInt(process.env.ASK_BOT_DAILY_TOTAL, 10) || 2000, 1),
    // Questions a minute from one IP address.
    ASK_BOT_PER_MINUTE: Math.max(parseInt(process.env.ASK_BOT_PER_MINUTE, 10) || 6, 1),
    // The per-day counters only (never the questions), kept two days.
    ASK_BOT_USAGE_COLLECTION: process.env.ASK_BOT_USAGE_COLLECTION || 'ask_bot_usage',
};
