/**
 * Who is asking, for the 3Speak Points routes (services/points/*).
 *
 *   Site users     the session vouch the site already sends the checker
 *                  (utils/progressVouch.js: "@threespeak verified a session for
 *                  <user>", good for a day), from the headers X-Points-User,
 *                  X-Points-Signature, X-Points-Timestamp (any method) or the
 *                  JSON body { user, signature, timestamp }.
 *   Hangouts       the live server, with the shared secret POINTS_INTERNAL_SECRET
 *                  in `x-points-internal`. On a user route it names the user in
 *                  `x-points-user` (the account of its own signed-in session):
 *                  hangouts proxies the SDK's points calls that way.
 *
 * Every points router mounts `pointsGate` first: while POINTS_ENABLED is off the
 * routes are not there (404).
 */
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { proveProgressUser, proveSpendUser } = require('./progressVouch');
const { clientIp } = require('./clientIp');
const { getDb } = require('./db');
const { pointsEnabled } = require('../services/points/config');

const { ipKeyGenerator } = rateLimit;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

const internalSecret = () => String(process.env.POINTS_INTERNAL_SECRET || '').trim();

/** Compared as digests, so the check is timing safe at any length. */
function secretEq(provided, secret) {
    const a = crypto.createHash('sha256').update(String(provided || '')).digest();
    const b = crypto.createHash('sha256').update(secret).digest();
    return crypto.timingSafeEqual(a, b);
}

const header = (req, name) => {
    const v = req.get ? req.get(name) : req.headers?.[name.toLowerCase()];
    return typeof v === 'string' ? v : '';
};

/** The request carries the right internal secret (and one is set). */
function internalOk(req) {
    const secret = internalSecret();
    return !!secret && !!header(req, 'x-points-internal') && secretEq(header(req, 'x-points-internal'), secret);
}

/**
 * The account a request speaks for, or null. A request that sends
 * `x-points-internal` is judged on that alone: a wrong secret is null, never
 * a fallback to the vouch.
 */
async function resolvePointsUser(req) {
    if (header(req, 'x-points-internal')) {
        if (!internalOk(req)) return null;
        const user = header(req, 'x-points-user').trim().toLowerCase().replace(/^@/, '');
        if (!ACCOUNT_RE.test(user)) return null;
        req.pointsInternal = true;
        return user;
    }
    const b = vouchFrom(req);
    if (!b) return null;
    const user = await proveProgressUser(b);
    return user && ACCOUNT_RE.test(user) ? user : null;
}

/** The vouch a site request carries: the X-Points-* headers, else the JSON body. */
function vouchFrom(req) {
    const fromHeaders = header(req, 'x-points-user') && header(req, 'x-points-signature');
    const b = fromHeaders
        ? { user: header(req, 'x-points-user'), signature: header(req, 'x-points-signature'), timestamp: header(req, 'x-points-timestamp') }
        : (req.body && typeof req.body === 'object' ? req.body : null);
    return b && b.user && b.signature ? b : null;
}

/** A signed-in account, or 401. Sets req.pointsUser. */
async function requirePointsUser(req, res, next) {
    const user = await resolvePointsUser(req);
    if (!user) return res.status(401).json({ message: 'Unauthorized' });
    req.pointsUser = user;
    return next();
}

/**
 * 'enforce' or 'log' (the default): POINTS_SPEND_PROOF. Read per request, so a
 * change needs no restart of anything but the env.
 */
const spendProofMode = () => (String(process.env.POINTS_SPEND_PROOF || '').trim().toLowerCase() === 'enforce' ? 'enforce' : 'log');

/**
 * For routes that spend or send points: as requirePointsUser, but a site user
 * brings the short spend vouch the site asks for right before the spend
 * (utils/progressVouch.js proveSpendUser, minutes old). The day-long session
 * vouch rides along with every progress save, so it should not move points.
 * Until every page sends the spend vouch (POINTS_SPEND_PROOF unset = 'log'), the
 * day-long one is still taken and logged as `[points-spend]`; with 'enforce' it
 * gets 401 with code 'spend_proof'. Hangouts (internal secret) is judged as before.
 */
async function requirePointsSpender(req, res, next) {
    if (header(req, 'x-points-internal')) return requirePointsUser(req, res, next);
    const b = vouchFrom(req);
    const spender = b ? await proveSpendUser(b) : null;
    if (spender && ACCOUNT_RE.test(spender)) {
        req.pointsUser = spender;
        return next();
    }
    const user = await resolvePointsUser(req);
    if (!user) return res.status(401).json({ message: 'Unauthorized' });
    const mode = spendProofMode();
    console.warn(`[points-spend] ${req.method} ${req.route?.path || req.path} by @${user} with the day-long session vouch (${mode === 'enforce' ? 'refused' : 'logged'})`);
    if (mode === 'enforce') return res.status(401).json({ message: 'Please confirm it is you again.', code: 'spend_proof' });
    req.pointsUser = user;
    return next();
}

/** As requirePointsUser, but a request without one goes on with req.pointsUser = null. */
async function optionalPointsUser(req, _res, next) {
    req.pointsUser = await resolvePointsUser(req).catch(() => null);
    return next();
}

/** Hangouts only: 404 while POINTS_INTERNAL_SECRET is unset, 401 on a wrong one. */
function requirePointsInternal(req, res, next) {
    if (!internalSecret()) return res.status(404).json({ message: 'Not found' });
    if (!internalOk(req)) return res.status(401).json({ message: 'Unauthorized' });
    req.pointsInternal = true;
    return next();
}

/** After requirePointsUser: a suspended account (embed-users banned) may not spend or send. */
async function checkPointsBan(req, res, next) {
    const db = getDb();
    if (!db || !req.pointsUser) return next();
    const u = await db.collection('embed-users').findOne({ username: req.pointsUser, banned: true }, { projection: { _id: 1 } });
    if (u) return res.status(403).json({ message: 'Your account has been suspended.' });
    return next();
}

/** The points routes exist only while POINTS_ENABLED is on. */
function pointsGate(_req, res, next) {
    if (!pointsEnabled()) return res.status(404).json({ message: 'Not found' });
    return next();
}

/**
 * A per-minute limit like the hangouts routes had: per IP, or per user for
 * hangouts' proxied calls (they all come from one address). Hangouts' own
 * calls without a user are not limited.
 */
function pointsLimiter(max, windowMs = 60 * 1000) {
    return rateLimit({
        windowMs, max, standardHeaders: false, legacyHeaders: false,
        skip: (req) => internalOk(req) && !header(req, 'x-points-user'),
        keyGenerator: (req) => (internalOk(req) ? `u:${header(req, 'x-points-user').toLowerCase()}` : ipKeyGenerator(clientIp(req) || '')),
        validate: { xForwardedForHeader: false, ip: false },
        message: { message: 'Too many requests' },
    });
}

module.exports = {
    requirePointsUser, requirePointsSpender, optionalPointsUser, requirePointsInternal, checkPointsBan, pointsGate, pointsLimiter,
    resolvePointsUser, internalOk,
};
