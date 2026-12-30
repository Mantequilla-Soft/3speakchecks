/**
 * One-off rewards, the ways to earn 3Speak Points on top of the live earnings
 * (watching, chat, streaming) the hangouts server samples and sends to
 * POST /points/internal/earn. Each one is paid under an id that pays ONCE (the
 * `points-awards` collection), so a sender may resend freely. Ported 1:1 from
 * the hangouts server (lib/pointsAwards.ts): the same kinds, ids, amounts,
 * limits and documents.
 *
 * Who sees the action sends it: the checker's own finders
 * (services/pointsAwards.js, in process) for what happens on 3Speak (watching,
 * listening, posts, tips, followers...), the routes here for signing in and the
 * app install, and the hangouts server for what happens in a live room
 * (streams, polls, raids, clips, scheduled events, quests). The amounts and
 * limits are decided HERE, never by the sender: it says who, what kind, which id
 * and, where the amount scales, how many `units`. Every kind is in KINDS below
 * with its id, ref, amount and limits; GET /points/awards/config shows them to
 * the wallet.
 *
 * Nothing for your own content (checked where the id or ref says whose it is),
 * nothing for banned accounts (embed-users or contentcreators). Each award is a ledger
 * row with the kind and a ref, so the wallet history can say what it was for,
 * and it mints like any other earning (and pays x2 in a double-points window).
 */

const { getDb } = require('../../utils/db');
const { hiveAccountCheck } = require('./accounts');

// The core points store (agent A's port of lib/points.ts). Loaded when first
// needed: it loads this module's neighbours too.
const core = () => require('./points');
const ledger = () => require('./ledger');

/**
 * A first stream (`first:<host>:stream`, from the live room) pays only when the
 * host has no stream earnings from before POINTS_FIRSTS_SINCE (default
 * 2026-11-26, as on hangouts; the ledger keeps about a year of them). Hangouts
 * checked this against its ledger before sending; the ledger is here now.
 */
const FIRSTS_SINCE_DEFAULT = '2026-11-26';
const firstsSince = () => Date.parse((process.env.POINTS_FIRSTS_SINCE || '').trim() || FIRSTS_SINCE_DEFAULT);
async function streamedBefore(user) {
    const earliest = await ledger().ledgerStore().earliest(user, 'stream');
    return earliest !== null && earliest !== undefined && earliest < firstsSince();
}

const LOGIN_POINTS = 1;
const RANK_POINTS = 100;
const REMIX_POINTS = 100;
const REMIX_PER_DAY = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

const U = '[a-z][a-z0-9.-]{2,15}';
const DAY = '\\d{4}-\\d{2}-\\d{2}';
const WEEK = '\\d{4}-W\\d{2}';
const PERMLINK = '[a-z0-9-]{1,255}';
const ROOM = '[a-z0-9][a-z0-9._-]{0,127}';
const re = (s) => new RegExp(`^${s}$`);
const ACCOUNT_RE = re(U);
const POST_RE = re(`${U}/${PERMLINK}`);
const ROOM_RE = re(ROOM);
const author = (post) => post.split('/')[0];

// A kind's check(c) gets { user, m (the id matched against its pattern), ref
// (lowercased), units } and returns { ref?, amount? } to pay, or a reason
// ('invalid', 'own').
const mine = (c, who) => who === c.user;
/** The sender's ref as an account, or null. */
const refAccount = (c) => (c.ref && ACCOUNT_RE.test(c.ref) ? c.ref : null);

function perMinute(c, per, max) {
    if (!mine(c, c.m[1]) || !c.units || c.units < 1) return 'invalid';
    return { amount: Math.min(max, per * c.units) };
}

/**
 * Every kind. The id formats are fixed with the finders, the hangouts server
 * and the frontend. `from` says who sends it ('hangouts' = a live room or a
 * route here, 'checker' = the finders, 'both').
 *   points     what one award pays (before double points)
 *   perMinute  scaled: points per unit (minute), `max` the most one award pays
 *   perHbd     scaled: points per HBD of value, `max` the most one award pays
 *   perDay     awards of the kind per account per UTC day
 *   perRefPerDay  awards of the kind per account and ref per UTC day (a tip:
 *              one a day per giver and receiver)
 *   ever       awards of the kind per account, ever
 *   oncePerRef once per ref per account (a remix: once per source post)
 *   tiers      amounts by milestone (the ref), instead of `points`
 */
const UPLOAD_POINTS = { video: 50, short: 25 };
const KINDS = {
    // 1 point, the first sign-in of a UTC day (POST /points/daily).
    login: { from: 'hangouts', id: re(`login:(${U}):(${DAY})`), points: LOGIN_POINTS, check: (c) => (mine(c, c.m[1]) ? {} : 'invalid') },
    // #1 of a main leaderboard board for a calendar month.
    rank: { from: 'checker', id: re('rank:(\\d{4}-(?:0[1-9]|1[0-2]):[a-z_]{2,32})'), points: RANK_POINTS, check: (c) => ({ ref: c.m[1] }) },
    // The maker of a remix or reaction of someone else's post; ref = the source.
    remix: {
        from: 'checker', id: re(`remix:(${U})/${PERMLINK}`), points: REMIX_POINTS, perDay: REMIX_PER_DAY, oncePerRef: true,
        check: (c) => {
            if (!c.ref || !POST_RE.test(c.ref) || !mine(c, c.m[1])) return 'invalid';
            return mine(c, author(c.ref)) ? 'own' : { ref: c.ref };
        },
    },
    // Day 7 and day 30 of a run of consecutive UTC sign-in days. The date is
    // the run's first day, so each milestone pays once per run.
    streak: {
        from: 'hangouts', id: re(`streak:(${U}):(${DAY}):(7|30)`), points: 20, tiers: { 7: 20, 30: 100 },
        check: (c) => (mine(c, c.m[1]) ? { ref: c.m[3] } : 'invalid'),
    },
    // Signed in on 5 of the 7 days of an ISO week.
    week5: { from: 'hangouts', id: re(`week5:(${U}):(${WEEK})`), points: 25, check: (c) => (mine(c, c.m[1]) ? {} : 'invalid') },
    // The Hive account's anniversary, once a year; ref = years.
    anniv: {
        from: 'hangouts', id: re(`anniv:(${U}):(\\d{4})`), points: 100,
        check: (c) => (mine(c, c.m[1]) && c.ref && /^[1-9]\d{0,2}$/.test(c.ref) ? { ref: c.ref } : 'invalid'),
    },
    // 5+ minutes of other people's videos watched that UTC day.
    first5: { from: 'checker', id: re(`first5:(${U}):(${DAY})`), points: 10, check: (c) => (mine(c, c.m[1]) ? {} : 'invalid') },
    // Minutes of other people's videos (not live) on a finished UTC day.
    vodtime: { from: 'checker', id: re(`vodtime:(${U}):(${DAY})`), points: 0, perMinute: 2, max: 120, check: (c) => perMinute(c, 2, 120) },
    // A video watched to 90%+; ref = the post.
    finish: {
        from: 'checker', id: re(`finish:(${U}):(${U}/${PERMLINK})`), points: 5, perDay: 10,
        check: (c) => (!mine(c, c.m[1]) ? 'invalid' : mine(c, author(c.m[2])) ? 'own' : { ref: c.m[2] }),
    },
    // Minutes of other people's audio on a finished UTC day.
    listen: { from: 'checker', id: re(`listen:(${U}):(${DAY})`), points: 0, perMinute: 2, max: 120, check: (c) => perMinute(c, 2, 120) },
    // Watching within the first 10 minutes of a premiere.
    premiere: {
        from: 'checker', id: re(`premiere:(${U}):(${U}/${PERMLINK})`), points: 25,
        check: (c) => (!mine(c, c.m[1]) ? 'invalid' : mine(c, author(c.m[2])) ? 'own' : { ref: c.m[2] }),
    },
    // A playlist finished (the finder knows whose it is and checks not own).
    playlist: {
        from: 'checker', id: re(`playlist:(${U}):([A-Za-z0-9_-]{1,64})`), points: 20, perDay: 3,
        check: (c) => (mine(c, c.m[1]) ? { ref: c.m[2] } : 'invalid'),
    },
    // A first video, short, story, podcast (checker) or stream (hangouts; only
    // with no stream earnings before POINTS_FIRSTS_SINCE, see streamedBefore).
    first: {
        from: 'both', id: re(`first:(${U}):(video|short|story|podcast|stream)`), points: 500,
        check: (c) => (mine(c, c.m[1]) ? { ref: c.m[2] } : 'invalid'),
    },
    // A published upload, to its author (owner 2026-12-01): 50 for a video, 25
    // for a Short (stories are not uploads here). The type is in the id, so the
    // amount never comes from the sender; ref = the post. The daily publish
    // limit already bounds it; perDay is a second fence.
    upload: {
        from: 'checker', id: re(`upload:(video|short):((${U})/${PERMLINK})`), points: 50, perDay: 10, tiers: UPLOAD_POINTS,
        check: (c) => (mine(c, c.m[3]) ? { ref: c.m[2], amount: UPLOAD_POINTS[c.m[1]] } : 'invalid'),
    },
    // A video with REACH_MIN_VIEWERS unique signed-in watchers in 7 days; to its author.
    reach: { from: 'checker', id: re(`reach:((${U})/${PERMLINK})`), points: 100, check: (c) => (mine(c, c.m[2]) ? { ref: c.m[1] } : 'invalid') },
    // A completed 7-day story run (the date of its 7th day).
    storystreak: { from: 'checker', id: re(`storystreak:(${U}):(${DAY})`), points: 50, check: (c) => (mine(c, c.m[1]) ? {} : 'invalid') },
    // An approved Shorts challenge entry; to its author.
    challenge: {
        from: 'checker', id: re(`challenge:(${WEEK}):((${U})/${PERMLINK})`), points: 200,
        check: (c) => (mine(c, c.m[3]) ? { ref: c.m[2] } : 'invalid'),
    },
    // The week's Shorts challenge winner (the approved entry with the most
    // unique watch time, the team left out by the finder); to its author.
    // `challengewin:<week>` pays one winner a week (the post in `ref`); ties use
    // `challengewin:<week>:<author>/<permlink>`.
    challengewin: {
        from: 'checker', id: re(`challengewin:(${WEEK})(?::((${U})/${PERMLINK}))?`), points: 100,
        check: (c) => {
            const post = c.m[2] !== undefined ? c.m[2] : c.ref;
            if (!post || !POST_RE.test(post) || !mine(c, author(post))) return 'invalid';
            return { ref: post };
        },
    },
    // A collab of 10+ minutes, to each host, once per pair per day:
    // collab:<day>:<a>+<b>:<user> with a < b; ref = the other host.
    collab: {
        from: 'hangouts', id: re(`collab:(${DAY}):(${U})\\+(${U}):(${U})`), points: 100,
        check: (c) => {
            const [, , a, b, who] = c.m;
            if (a >= b || !mine(c, who) || (who !== a && who !== b)) return 'invalid';
            return { ref: who === a ? b : a };
        },
    },
    // A scheduled event (hangouts) or premiere (checker) that started on time.
    premheld: { from: 'both', id: re('premheld:([A-Za-z0-9_-]{6,64})'), points: 50, perDay: 2, check: () => ({}) },
    // Clipping someone else's stream; ref = the streamer.
    clip: {
        from: 'hangouts', id: re('clip:([a-f0-9]{6,64})'), points: 10, perDay: 5,
        check: (c) => { const s = refAccount(c); return !s ? 'invalid' : mine(c, s) ? 'own' : { ref: s }; },
    },
    // A tag given to someone else's video; ref = the post.
    tag: {
        from: 'checker', id: re(`tag:(${U}):((${U})/${PERMLINK}):([a-z0-9-]{1,32})`), points: 1, perDay: 20,
        check: (c) => (!mine(c, c.m[1]) ? 'invalid' : mine(c, c.m[3]) ? 'own' : { ref: c.m[2] }),
    },
    // A vote in a stream poll (not in your own room: the poll code checks the
    // host); ref = the room.
    pollvote: {
        from: 'hangouts', id: re(`pollvote:(${ROOM}):(${U})`), points: 5, perDay: 5,
        check: (c) => (mine(c, c.m[2]) && c.ref && ROOM_RE.test(c.ref) ? { ref: c.ref } : 'invalid'),
    },
    // The creator replied to the user's comment on their video; ref = the creator.
    reply: {
        from: 'checker', id: re(`reply:(${U})/${PERMLINK}`), points: 5, perDay: 10,
        check: (c) => { const s = refAccount(c); return !s || !mine(c, c.m[1]) ? 'invalid' : mine(c, s) ? 'own' : { ref: s }; },
    },
    // Joining a Hive community (at most 5 ever).
    community: {
        from: 'checker', id: re(`community:(${U}):(hive-\\d{1,10})`), points: 10, ever: 5,
        check: (c) => (mine(c, c.m[1]) ? { ref: c.m[2] } : 'invalid'),
    },
    // A tip (Lightning or HBD) to a creator; units = its value in milli-HBD;
    // ref = the creator. At most one a day for each creator tipped.
    tip: {
        from: 'checker', id: re('tip:([A-Za-z0-9_.-]{6,128})'), points: 100, perHbd: 100, max: 2000, perDay: 10, perRefPerDay: 1,
        check: (c) => {
            const s = refAccount(c);
            if (!s || !c.units || c.units < 1) return 'invalid';
            return mine(c, s) ? 'own' : { ref: s, amount: core().boostReward(c.units / 1000) };
        },
    },
    // Someone else remixed the user's post: to the ORIGINAL creator, once per
    // derived post; ref = the source post. The finder counts only remixes that
    // are published 3Speak uploads of their maker.
    remixed: {
        from: 'checker', id: re(`remixed:((${U})/${PERMLINK})`), points: 50, perDay: 5,
        check: (c) => {
            if (!c.ref || !POST_RE.test(c.ref) || !mine(c, author(c.ref))) return 'invalid';
            return mine(c, c.m[2]) ? 'own' : { ref: c.ref };
        },
    },
    // Being raided (when the raid paid the raider); ref = the raider.
    raided: {
        from: 'hangouts', id: re('raided:([a-z0-9]{6,32})'), points: 100,
        check: (c) => { const s = refAccount(c); return !s ? 'invalid' : mine(c, s) ? 'own' : { ref: s }; },
    },
    // Follower milestones crossed from the launch on.
    followers: {
        from: 'checker', id: re(`followers:(${U}):(10|100|1000)`), points: 100, tiers: { 10: 100, 100: 500, 1000: 2000 },
        check: (c) => (mine(c, c.m[1]) ? { ref: c.m[2] } : 'invalid'),
    },
    // The first stream with 10+ signed-in viewers at once (not the host).
    peak10: { from: 'hangouts', id: re(`peak10:(${U})`), points: 200, check: (c) => (mine(c, c.m[1]) ? {} : 'invalid') },
    // An invitee published their first video: referral:<invitee> pays the
    // referrer 1,000 (ref the invitee), invited:<invitee> the invitee 250 (ref
    // the referrer). Both arrive as kind `referral`; the invitee's ledger row
    // is kind `invited`.
    referral: {
        from: 'checker', id: re(`(referral|invited):(${U})`), points: 1000, tiers: { referral: 1000, invited: 250 },
        check: (c) => {
            const [, side, invitee] = c.m;
            if (side === 'referral') return mine(c, invitee) ? 'own' : { ref: invitee, amount: 1000 };
            const referrer = refAccount(c);
            if (!mine(c, invitee) || !referrer) return 'invalid';
            return mine(c, referrer) ? 'own' : { ref: referrer, amount: 250 };
        },
    },
    // Installing the app. CLIENT-CLAIMED (the one exception): the installed app
    // calls POST /points/pwa, which cannot prove it is installed. Once ever, 50.
    pwa: { from: 'hangouts', id: re(`pwa:(${U})`), points: 50, check: (c) => (mine(c, c.m[1]) ? {} : 'invalid') },
    // A watch party: 5+ signed-in viewers each stayed 30+ minutes; to the host.
    party: { from: 'hangouts', id: re(`party:(${ROOM}):(${DAY})`), points: 200, check: (c) => ({ ref: c.m[1] }) },
    // A weekly quest done (services/points/quests.js); ref = the quest.
    quest: {
        from: 'hangouts', id: re(`quest:([a-z0-9]{2,32}):(${WEEK}):(${U})`), points: 300,
        check: (c) => (mine(c, c.m[3]) ? { ref: c.m[1] } : 'invalid'),
    },
};

/** Kinds a sender from outside may send to POST /points/awards (the finders' kinds). */
const EXTERNAL_KINDS = Object.keys(KINDS).filter((k) => KINDS[k].from !== 'hangouts');

/** Kinds paid here for the site itself (POST /points/daily, /points/pwa, the quests). */
const SITE_KINDS = new Set(['login', 'streak', 'week5', 'anniv', 'pwa', 'quest']);
/** Award kinds the hangouts server sends for a live room (POST /points/internal/earn
 *  hands them to awardPoints): collab, premheld, clip, pollvote, raided, peak10,
 *  party and first (a first stream). */
const LIVE_AWARD_KINDS = Object.keys(KINDS).filter((k) => KINDS[k].from !== 'checker' && !SITE_KINDS.has(k));

/** The finders' threshold for `reach` (their REACH_MIN_VIEWERS default), shown
 *  in the wallet only: the finder decides it. */
const REACH_MIN_VIEWERS_SHOWN = 20;

/** What each kind is worth, for GET /points/awards/config: a number when it is
 *  just an amount, else its amounts and limits (the shape the wallet reads). */
function awardsConfig() {
    const out = {};
    for (const [kind, s] of Object.entries(KINDS)) {
        const c = {};
        if (s.tiers) c.amounts = { ...s.tiers };
        else if (s.perMinute !== undefined) Object.assign(c, { perUnit: s.perMinute, maxPerDay: s.max });
        else c.amount = s.points;
        if (s.perHbd !== undefined) Object.assign(c, { perHbd: s.perHbd, max: s.max });
        if (s.perDay !== undefined) c.perDay = s.perDay;
        if (s.perRefPerDay !== undefined) c.perRefPerDay = s.perRefPerDay;
        if (s.ever !== undefined) c.maxEver = s.ever;
        if (kind === 'reach') c.minViewers = REACH_MIN_VIEWERS_SHOWN;
        const keys = Object.keys(c);
        out[kind] = keys.length === 1 && keys[0] === 'amount' ? c.amount : c;
    }
    return out;
}

// ── store ─────────────────────────────────────────────────────────────────
//
// An award document: { id, user, kind, ref?, units?, amount, at } (`at` ms here,
// a Date in Mongo). A query: { user, kind, since?, until?, ref?, idPrefix? }
// (idPrefix: only ids that start with it, e.g. `upload:short:`).
// A store: insert(a) -> false when that id was paid already; has(id);
// count(q); sumUnits(q) the total of their `units`; list(q, limit) newest
// first; remove(id).

const matches = (a, q) => a.user === q.user && a.kind === q.kind
    && (q.since === undefined || a.at >= q.since) && (q.until === undefined || a.at < q.until)
    && (q.ref === undefined || a.ref === q.ref)
    && (q.idPrefix === undefined || String(a.id).startsWith(q.idPrefix));

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function memoryAwardStore() {
    const awards = new Map();
    const of = (q) => [...awards.values()].filter((a) => matches(a, q));
    return {
        awards,
        async insert(a) { if (awards.has(a.id)) return false; awards.set(a.id, { ...a }); return true; },
        async has(id) { return awards.has(id); },
        async count(q) { return of(q).length; },
        async sumUnits(q) { return of(q).reduce((n, a) => n + (a.units || 0), 0); },
        async list(q, limit) { return of(q).sort((a, b) => b.at - a.at).slice(0, limit); },
        async remove(id) { awards.delete(id); },
    };
}

const COLLECTION = 'points-awards';
let indexedDb = null;
/** The collection, or null without a database (then the memory fallback). */
async function collection() {
    const db = getDb();
    if (!db) return null;
    const c = db.collection(COLLECTION);
    if (indexedDb !== db) {
        indexedDb = db;
        await c.createIndex({ id: 1 }, { unique: true }).catch(() => undefined);
        await c.createIndex({ user: 1, kind: 1, at: -1 }).catch(() => undefined);
    }
    return c;
}

const filterOf = (q) => ({
    user: q.user, kind: q.kind,
    ...(q.since !== undefined || q.until !== undefined ? {
        at: { ...(q.since !== undefined ? { $gte: new Date(q.since) } : {}), ...(q.until !== undefined ? { $lt: new Date(q.until) } : {}) },
    } : {}),
    ...(q.ref !== undefined ? { ref: q.ref } : {}),
    ...(q.idPrefix !== undefined ? { id: { $regex: `^${escapeRegex(q.idPrefix)}` } } : {}),
});

const fallback = memoryAwardStore();

const mongoAwards = {
    async insert(a) {
        const c = await collection();
        if (!c) return fallback.insert(a);
        try { await c.insertOne({ ...a, at: new Date(a.at) }); return true; } catch (err) {
            if (err && err.code === 11000) return false;
            throw err;
        }
    },
    async has(id) {
        const c = await collection();
        if (!c) return fallback.has(id);
        return (await c.countDocuments({ id }, { limit: 1 })) > 0;
    },
    async count(q) {
        const c = await collection();
        if (!c) return fallback.count(q);
        return c.countDocuments(filterOf(q));
    },
    async sumUnits(q) {
        const c = await collection();
        if (!c) return fallback.sumUnits(q);
        const [r] = await c.aggregate([{ $match: filterOf(q) }, { $group: { _id: null, n: { $sum: '$units' } } }]).toArray();
        return (r && r.n) || 0;
    },
    async list(q, limit) {
        const c = await collection();
        if (!c) return fallback.list(q, limit);
        const docs = await c.find(filterOf(q), { projection: { _id: 0 } }).sort({ at: -1 }).limit(limit).toArray();
        return docs.map((d) => ({ ...d, at: d.at.getTime() }));
    },
    async remove(id) {
        const c = await collection();
        if (!c) return fallback.remove(id);
        await c.deleteOne({ id });
    },
};

let store = mongoAwards;
/** Swap the store (tests); null goes back to Mongo. */
function setAwardStore(next) { store = next || mongoAwards; }
function awardStore() { return store; }

/** Banned accounts earn nothing: embed-users.banned (as on hangouts) or
 *  contentcreators.banned (as the finders filter). Tests swap it. */
const defaultBanCheck = async (user) => {
    const db = getDb();
    if (!db) return false;
    const q = { username: user, banned: true };
    const [a, b] = await Promise.all([
        db.collection('embed-users').countDocuments(q, { limit: 1 }),
        db.collection('contentcreators').countDocuments(q, { limit: 1 }),
    ]);
    return a + b > 0;
};
let isBanned = defaultBanCheck;
function setAwardBanCheck(fn) { isBanned = fn || defaultBanCheck; }

const utcDay = (now) => new Date(now).toISOString().slice(0, 10);
const utcMidnight = (now) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());

/** Monday 00:00 UTC of the ISO week of `now`. */
function isoWeekStart(now) {
    const midnight = utcMidnight(now);
    return midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * DAY_MS;
}

/** The ISO week of `now`, as `YYYY-Www`. */
function isoWeek(now) {
    // The week's Thursday decides its year.
    const thursday = isoWeekStart(now) + 3 * DAY_MS;
    const year = new Date(thursday).getUTCFullYear();
    const week = 1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY_MS));
    return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Kinds a weekly quest counts (services/points/quests.js): a paid one may finish a quest. */
const QUEST_KINDS = new Set(['finish', 'listen', 'pollvote', 'tag', 'upload', 'remix']);

/**
 * Pay the awards that are new and within their limits. Items:
 * { id, user, kind, ref?, units? }. Outcomes, in order:
 * { id, awarded: true, points } or { id, awarded: false, reason } with reason
 * invalid, account, own, banned, already, limit or error. `external`: they came
 * from outside (POST /points/awards), which may not send the live room's kinds.
 */
async function awardPoints(items, now = Date.now(), { external = false } = {}) {
    const out = [];
    // Warm-up users (no Hive account yet) never get points.
    const onHive = await hiveAccountCheck(items.map((i) => core().pointsAccount(i && i.user)).filter(Boolean));
    for (const item of items) {
        const kind = item && item.kind;
        const spec = typeof kind === 'string' && Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
        const user = core().pointsAccount(item && item.user);
        const id = String((item && item.id) || '');
        const m = spec ? spec.id.exec(id) : null;
        const fromOk = spec && (!external || spec.from !== 'hangouts')
            // A first stream is the live room's to see.
            && !(external && kind === 'first' && m && m[2] === 'stream');
        if (!spec || !m || !fromOk) { out.push({ id, awarded: false, reason: 'invalid' }); continue; }
        if (!user) { out.push({ id, awarded: false, reason: 'account' }); continue; }
        if (onHive(user) !== 'yes') { out.push({ id, awarded: false, reason: onHive(user) === 'no' ? 'account' : 'error' }); continue; }
        const units = Number.isInteger(item.units) && item.units >= 0 ? item.units : undefined;
        const checked = spec.check({ user, m, ref: typeof item.ref === 'string' ? item.ref.toLowerCase() : undefined, units });
        if (typeof checked === 'string') { out.push({ id, awarded: false, reason: checked }); continue; }
        const { ref } = checked;
        const tier = spec.tiers && ref !== undefined ? spec.tiers[ref] : undefined;
        const amount = checked.amount !== undefined ? checked.amount : tier !== undefined ? tier : spec.points;
        if (!(amount > 0)) { out.push({ id, awarded: false, reason: 'invalid' }); continue; }
        if (await isBanned(user).catch(() => false)) { out.push({ id, awarded: false, reason: 'banned' }); continue; }
        // Paid already: say so before any limit, which counts that award too.
        if (await store.has(id)) { out.push({ id, awarded: false, reason: 'already' }); continue; }
        if (kind === 'first' && m[2] === 'stream') {
            let before;
            try { before = await streamedBefore(user); } catch (_) { out.push({ id, awarded: false, reason: 'error' }); continue; }
            // Streamed before the firsts started counting: not a first.
            if (before) { out.push({ id, awarded: false, reason: 'invalid' }); continue; }
        }
        if (spec.oncePerRef && ref !== undefined && await store.count({ user, kind, ref }) > 0) { out.push({ id, awarded: false, reason: 'already' }); continue; }
        if (spec.perDay !== undefined && await store.count({ user, kind, since: utcMidnight(now) }) >= spec.perDay) { out.push({ id, awarded: false, reason: 'limit' }); continue; }
        if (spec.perRefPerDay !== undefined && ref !== undefined
            && await store.count({ user, kind, ref, since: utcMidnight(now) }) >= spec.perRefPerDay) { out.push({ id, awarded: false, reason: 'limit' }); continue; }
        if (spec.ever !== undefined && await store.count({ user, kind }) >= spec.ever) { out.push({ id, awarded: false, reason: 'limit' }); continue; }
        if (!(await store.insert({ id, user, kind, ...(ref ? { ref } : {}), ...(units !== undefined ? { units } : {}), amount, at: now }))) {
            out.push({ id, awarded: false, reason: 'already' });
            continue;
        }
        let paid;
        try {
            // Refs that would tell the public chain what someone watched stay in
            // the wallet history only (the log's PRIVATE_REF_KINDS).
            // The invitee's side of a referral is its own ledger kind, so the wallet
            // can tell "you invited @x" from "@x invited you".
            const ledgerKind = kind === 'referral' && id.startsWith('invited:') ? 'invited' : kind;
            const applied = await core().applyPointsNow(new Map([[user, amount]]), ledgerKind, ref, now);
            paid = (applied && applied.get(user)) ?? amount;
        } catch (_) {
            // Not paid: free the id so the next send tries again.
            await store.remove(id).catch(() => undefined);
            out.push({ id, awarded: false, reason: 'error' });
            continue;
        }
        out.push({ id, awarded: true, points: paid });
        if (QUEST_KINDS.has(kind)) {
            // Loaded here, not at the top: services/points/quests.js pays through this file.
            await Promise.resolve().then(() => require('./quests').checkQuests(user, now, { kind })).catch(() => undefined);
        }
    }
    return out;
}

// ── signing in ────────────────────────────────────────────────────────────

/** When a Hive account was created (ms), or null. Tests swap it. */
const defaultAccountCreated = async (user) => {
    // Loaded when first needed: utils/hive.js reads the node list.
    const { hiveRpcCall } = require('../../utils/hive');
    // POST /points/daily waits for it: a slow node only skips it until tomorrow.
    let timer;
    const accounts = await Promise.race([
        hiveRpcCall('condenser_api.get_accounts', [[user]]),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 5000); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    const acct = Array.isArray(accounts) ? accounts[0] : null;
    // Hive's times are UTC without the zone.
    const at = acct ? Date.parse(String(acct.created).replace(/Z?$/, 'Z')) : NaN;
    return Number.isFinite(at) ? at : null;
};
let accountCreated = defaultAccountCreated;
function setAccountCreatedLookup(fn) { accountCreated = fn || defaultAccountCreated; }

/** How far back sign-in days are read for a streak (a run longer than this
 *  has had both its milestones). */
const STREAK_LOOKBACK_DAYS = 40;

/** The day's sign-in point for a signed-in account (once per UTC day), and on
 *  the first sign-in of a day the streak, week and anniversary awards. */
async function awardDailyLogin(username, now = Date.now()) {
    const user = core().pointsAccount(username);
    if (!user) return false;
    const [r] = await awardPoints([{ id: `login:${user}:${utcDay(now)}`, user, kind: 'login' }], now);
    if (r.awarded) await loginMilestones(user, now).catch(() => undefined);
    return r.awarded;
}

/** The UTC days ('YYYY-MM-DD') `user` signed in on, from `since`. */
async function loginDays(user, since) {
    const rows = await store.list({ user, kind: 'login', since }, STREAK_LOOKBACK_DAYS + 5);
    // The days from the ids (the day signed in, whenever the row was written).
    return new Set(rows.map((a) => a.id.slice(a.id.lastIndexOf(':') + 1)));
}

/** Days a streak freeze covers (services/points/shopAccount.js sets it when it
 *  loads): they keep the sign-in streak going. */
let frozenDays = async () => [];
let frozenSet = false;
function setStreakFreezes(fn) { frozenDays = fn || (async () => []); frozenSet = !!fn; }

/** Load the shop's streak freezes once, whoever asks first (a login may come
 *  before anything else loaded the shop). Without the shop: no freezes. */
let shopTried = false;
function loadFreezes() {
    if (frozenSet || shopTried) return;
    shopTried = true;
    try {
        require('./shopAccount');
    } catch (err) {
        if (!(err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'./shopAccount'"))) throw err;
    }
}

/** The sign-in streak: { run, today }, consecutive days up to today (or up to
 *  yesterday when today has no sign-in yet), frozen days included. */
async function loginStreak(user, now = Date.now()) {
    loadFreezes();
    const today = utcMidnight(now);
    const since = today - (STREAK_LOOKBACK_DAYS - 1) * DAY_MS;
    const days = await loginDays(user, since);
    const signedToday = days.has(utcDay(today));
    for (const d of await frozenDays(user, since).catch(() => [])) days.add(d);
    let run = 0;
    const from = signedToday ? today : today - DAY_MS;
    while (run < STREAK_LOOKBACK_DAYS && days.has(utcDay(from - run * DAY_MS))) run += 1;
    return { run, today: signedToday };
}

async function loginMilestones(user, now) {
    loadFreezes();
    const today = utcMidnight(now);
    const since = today - (STREAK_LOOKBACK_DAYS - 1) * DAY_MS;
    const days = await loginDays(user, since);
    // Frozen days count for the streak only, not for the 5-of-7 week.
    const streakDays = new Set(days);
    for (const d of await frozenDays(user, since).catch(() => [])) streakDays.add(d);
    const awards = [];

    // The run of consecutive days up to today. Only when its first day is in
    // view, or a long run would look like a new one at the edge.
    let run = 0;
    while (run < STREAK_LOOKBACK_DAYS && streakDays.has(utcDay(today - run * DAY_MS))) run += 1;
    if (run < STREAK_LOOKBACK_DAYS) {
        const start = utcDay(today - (run - 1) * DAY_MS);
        for (const n of [7, 30]) if (run >= n) awards.push({ id: `streak:${user}:${start}:${n}`, user, kind: 'streak' });
    }

    // 5 of the 7 days of this ISO week.
    const monday = isoWeekStart(now);
    let inWeek = 0;
    for (let d = 0; d < 7; d += 1) if (days.has(utcDay(monday + d * DAY_MS))) inWeek += 1;
    if (inWeek >= 5) awards.push({ id: `week5:${user}:${isoWeek(now)}`, user, kind: 'week5' });

    if (awards.length) await awardPoints(awards, now);
    await anniversary(user, now);
}

/** On or after the Hive account's anniversary day, once a year (years >= 1). */
async function anniversary(user, now) {
    const year = new Date(now).getUTCFullYear();
    // Paid this year already: no need to ask Hive.
    if (await store.count({ user, kind: 'anniv', since: Date.UTC(year, 0, 1) }) > 0) return;
    const created = await accountCreated(user);
    if (created === null) return;
    const c = new Date(created);
    const years = year - c.getUTCFullYear();
    if (years < 1 || now < Date.UTC(year, c.getUTCMonth(), c.getUTCDate())) return;
    await awardPoints([{ id: `anniv:${user}:${year}`, user, kind: 'anniv', ref: String(years) }], now);
}

// ── scheduled events ──────────────────────────────────────────────────────

/** A scheduled event pays its host when it starts within this of its time... */
const PREMHELD_WINDOW_MS = 15 * 60 * 1000;
/** ...and was scheduled at least this far ahead (not "schedule now, start now"). */
const PREMHELD_LEAD_MS = 60 * 60 * 1000;

/** The host started a scheduled event: { id, hostUsername, scheduledAt, createdAt } (ISO). */
async function awardScheduledStart(ev, now = Date.now()) {
    const at = Date.parse(ev.scheduledAt);
    const created = Date.parse(ev.createdAt);
    if (!Number.isFinite(at) || !Number.isFinite(created)) return false;
    if (Math.abs(now - at) > PREMHELD_WINDOW_MS || at - created < PREMHELD_LEAD_MS) return false;
    const [r] = await awardPoints([{ id: `premheld:${ev.id}`, user: ev.hostUsername, kind: 'premheld' }], now);
    return r.awarded;
}

module.exports = {
    LOGIN_POINTS, RANK_POINTS, REMIX_POINTS, REMIX_PER_DAY, REACH_MIN_VIEWERS_SHOWN, COLLECTION,
    KINDS, EXTERNAL_KINDS, LIVE_AWARD_KINDS, awardsConfig,
    memoryAwardStore, setAwardStore, awardStore, setAwardBanCheck,
    utcDay, utcMidnight, isoWeekStart, isoWeek,
    awardPoints,
    setAccountCreatedLookup, awardDailyLogin, loginDays, setStreakFreezes, loginStreak,
    PREMHELD_WINDOW_MS, PREMHELD_LEAD_MS, awardScheduledStart, FIRSTS_SINCE_DEFAULT,
};
