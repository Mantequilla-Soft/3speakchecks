/**
 * 3Speak Points: the awards and the ways to keep earning (moved here from the
 * hangouts server, same paths and answers; services/points/awards.js, events.js,
 * quests.js, notify.js).
 *
 *   POST /points/daily           session    10/min
 *        -> { awarded, points, balance }   the day's sign-in point, and on the first
 *           sign-in of a day the streak, week5 and anniv awards
 *   POST /points/pwa             session     5/min
 *        200 { awarded: true, points: 50, balance }; 409 claimed already; 403 not paid
 *        (reason); 503 could not be paid. Once ever, claimed by the installed app.
 *   GET  /points/streak          session
 *        -> { run, today, missed: ['YYYY-MM-DD'], freezesLeft, perMonth }
 *   GET  /points/notifications   session    60/min   ?limit= (1..50, default 30)
 *        -> { items: [{ id, kind, points, count, kinds?, from?, ref?, at }] }, the
 *           last 30 days of earnings for the bell (what was seen: /notify/seen)
 *   GET  /points/quests?user=    public     60/min
 *        -> { week, quests: [{ id, kind, target, progress, done, points, title_key }] };
 *           a done quest not paid yet pays on this read
 *   GET  /points/events          public, cached 60 s   -> { double: { active, until?, next? } }
 *   GET  /points/awards/config   public, cached 300 s
 *        -> { login, rank, remix, remixPerDay, kinds, double: { factor },
 *             quests: { points, perWeek }, transfer: { min, max }, memberships }
 *           `transfer`: points can be sent between accounts here; `memberships`:
 *           true when channel memberships are on (MEMBERSHIPS_ENABLED and SUBS_CONTRACT_ID)
 *   POST /points/awards          x-points-internal   30/min
 *        { awards: [{ id, user, kind, ref?, units? }] } (max 200; kind one of
 *        EXTERNAL_KINDS; units an integer >= 0)
 *        -> { results: [{ id, awarded: true, points } | { id, awarded: false, reason }] }
 *        Kept for compatibility: the checker's own finders pay in process now.
 *        404 without POINTS_INTERNAL_SECRET, 401 a wrong one.
 *
 * "session" is the 3Speak session vouch (utils/pointsAuth.js), or the hangouts
 * server's x-points-internal + x-points-user pair. Every route answers 404 while
 * POINTS_ENABLED is not 'true'. The writes answer 503 while Mongo writes are off
 * (a read replica). Mounted at '/' before the streamStats gate (see server.js).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { clientIp } = require('../utils/clientIp');
const { ENABLE_MONGO_WRITES } = require('../utils/config');
const { pointsSecretOk } = require('../utils/pointsSecret');
const { membershipsEnabled } = require('../utils/memberships');
const awards = require('../services/points/awards');
const { DOUBLE_FACTOR, doubleState } = require('../services/points/events');
const quests = require('../services/points/quests');
const { NOTIFY_LIMIT_DEFAULT, NOTIFY_LIMIT_MAX, pointsNotifications } = require('../services/points/notify');

const { ipKeyGenerator } = rateLimit;
const router = express.Router();

// Loaded per request: the core store and the shop are their own modules (and
// load this one's neighbours).
const core = () => require('../services/points/points');
const pointsAuth = () => require('../utils/pointsAuth');

const pointsEnabled = () => String(process.env.POINTS_ENABLED || '').trim().toLowerCase() === 'true';
const internalSecret = () => (process.env.POINTS_INTERNAL_SECRET || '').trim();

/** Every route: 404 while points are off. */
function enabled(_req, res, next) {
    if (!pointsEnabled()) return res.status(404).json({ message: 'Not found' });
    return next();
}

/** The signed-in account (req.pointsUser), from utils/pointsAuth.js. */
function session(req, res, next) {
    return pointsAuth().requirePointsUser(req, res, next);
}

function writes(_req, res, next) {
    if (!ENABLE_MONGO_WRITES) return res.status(503).json({ message: 'Writes disabled' });
    return next();
}

const limiter = (max, byUser = false) => rateLimit({
    windowMs: 60 * 1000, max, standardHeaders: false, legacyHeaders: false,
    keyGenerator: (req) => (byUser && req.pointsUser ? `u:${req.pointsUser}` : ipKeyGenerator(clientIp(req) || '')),
    validate: { xForwardedForHeader: false, ip: false },
    message: { message: 'Too many requests' },
});

const noStore = (res) => res.set('Cache-Control', 'no-store');

// The day's login point (once per UTC day). 3Speak calls it once a day for a
// signed-in account.
router.post('/points/daily', enabled, session, limiter(10, true), writes, async (req, res) => {
    const user = req.pointsUser;
    const awarded = await awards.awardDailyLogin(user).catch(() => false);
    noStore(res);
    return res.json({ awarded, points: awarded ? awards.LOGIN_POINTS : 0, balance: await core().pointsBalance(user) });
});

// 50 points, once ever, for installing the app. CLIENT-CLAIMED: the installed
// app calls this when it runs standalone, and nothing here can prove that it is
// installed. The once-ever id keeps it to 50 per account. 200 paid, 409 claimed
// already (both final for the app).
router.post('/points/pwa', enabled, session, limiter(5, true), writes, async (req, res) => {
    const user = core().pointsAccount(req.pointsUser);
    if (!user) return res.status(400).json({ message: 'Not a Hive account.' });
    const [r] = await awards.awardPoints([{ id: `pwa:${user}`, user, kind: 'pwa' }]);
    noStore(res);
    const balance = await core().pointsBalance(user);
    if (r.awarded) return res.json({ awarded: true, points: r.points, balance });
    if (r.reason === 'already') return res.status(409).json({ awarded: false, points: 0, balance, message: 'Already claimed.' });
    return res.status(r.reason === 'error' ? 503 : 403).json({ awarded: false, points: 0, balance, message: 'Not paid.', reason: r.reason });
});

// The sign-in streak with the missed days a streak freeze (the shop) could still cover.
router.get('/points/streak', enabled, session, async (req, res) => {
    const user = String(req.pointsUser).toLowerCase();
    const shop = require('../services/points/shopAccount');
    const [streak, missed, used] = await Promise.all([awards.loginStreak(user), shop.missedDays(user), shop.freezesThisMonth(user)]);
    noStore(res);
    return res.json({ ...streak, missed, freezesLeft: Math.max(0, shop.FREEZES_PER_MONTH - used), perMonth: shop.FREEZES_PER_MONTH });
});

// Points in 3Speak's notification bell: the last 30 days of earnings, grouped.
router.get('/points/notifications', enabled, session, limiter(60, true), async (req, res) => {
    let limit = NOTIFY_LIMIT_DEFAULT;
    if (req.query.limit !== undefined) {
        const raw = String(req.query.limit);
        limit = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(limit) || limit < 1 || limit > NOTIFY_LIMIT_MAX) {
            return res.status(400).json({ message: `limit must be a whole number from 1 to ${NOTIFY_LIMIT_MAX}.` });
        }
    }
    const user = core().pointsAccount(req.pointsUser);
    if (!user) return res.status(400).json({ message: 'Not a Hive account.' });
    noStore(res);
    return res.json(await pointsNotifications(user, limit));
});

// This week's quests of an account with their progress (public, like the
// balance). A done quest that was not paid yet (a failed try) pays now.
router.get('/points/quests', enabled, limiter(60), async (req, res) => {
    const raw = typeof req.query.user === 'string' && req.query.user.length <= 16 ? req.query.user : '';
    const user = core().pointsAccount(raw);
    if (!user) return res.status(400).json({ message: 'Not a Hive account.' });
    let view = await quests.questProgress(user);
    if (ENABLE_MONGO_WRITES && view.quests.some((q) => q.done) && await quests.checkQuests(user).catch(() => 0) > 0) {
        view = await quests.questProgress(user);
    }
    noStore(res);
    return res.json(view);
});

// Double points: on now, until when, and when next.
router.get('/points/events', enabled, (_req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ double: doubleState() });
});

// What the awards are worth (the wallet explains them): every kind's amount and
// limits, plus the older flat fields and the capability flags.
router.get('/points/awards/config', enabled, (_req, res) => {
    const { TRANSFER_MAX } = require('../services/points/transfer');
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
        login: awards.LOGIN_POINTS, rank: awards.RANK_POINTS, remix: awards.REMIX_POINTS, remixPerDay: awards.REMIX_PER_DAY,
        kinds: awards.awardsConfig(),
        double: { factor: DOUBLE_FACTOR },
        quests: { points: quests.QUEST_POINTS, perWeek: quests.QUESTS_PER_WEEK },
        // Points can be sent to other accounts (POST /points/transfer).
        transfer: { min: 1, max: TRANSFER_MAX },
        // Channel memberships are on (joining, paid playlists and posts with
        // points; creators earn from their members).
        memberships: membershipsEnabled() && !!(process.env.SUBS_CONTRACT_ID || '').trim(),
    });
});

const MAX_AWARDS = 200;
const isStr = (v, max) => typeof v === 'string' && v.length <= max;

/** The awards of a POST /points/awards body, or null when it is malformed. */
function readAwards(body) {
    const list = body && body.awards;
    if (!Array.isArray(list) || list.length > MAX_AWARDS) return null;
    const out = [];
    for (const a of list) {
        if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
        if (!isStr(a.id, 300) || !isStr(a.user, 16) || !awards.EXTERNAL_KINDS.includes(a.kind)) return null;
        if (a.ref !== undefined && !isStr(a.ref, 300)) return null;
        if (a.units !== undefined && !(Number.isInteger(a.units) && a.units >= 0 && a.units <= 100_000_000)) return null;
        out.push({
            id: a.id, user: a.user, kind: a.kind,
            ...(a.ref !== undefined ? { ref: a.ref } : {}), ...(a.units !== undefined ? { units: a.units } : {}),
        });
    }
    return out;
}

// Awards from outside (the finders' kinds: leaderboards, remixes, watching,
// listening, posts, tips, followers...). Each id pays once, the amounts and
// limits are ours. `units` scales vodtime and listen (minutes) and tip (milli-HBD).
router.post('/points/awards', enabled, limiter(30), async (req, res) => {
    const secret = internalSecret();
    if (!secret) return res.status(404).json({ message: 'Not found' });
    if (!pointsSecretOk(req.get('x-points-internal'), secret)) return res.status(401).json({ message: 'Unauthorized' });
    const items = readAwards(req.body);
    if (!items) return res.status(400).json({ message: `awards: up to ${MAX_AWARDS} of { id, user, kind, ref?, units? } with kind one of ${awards.EXTERNAL_KINDS.join(', ')}` });
    if (!ENABLE_MONGO_WRITES) return res.status(503).json({ message: 'Writes disabled' });
    return res.json({ results: await awards.awardPoints(items, Date.now(), { external: true }) });
});

module.exports = router;
module.exports.readAwards = readAwards;
