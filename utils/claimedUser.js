/**
 * Routes that act for an account named in the request (`username`, `user`,
 * `voter`, `account`...) and took that name as given. They now look for the
 * same proof the points routes take (utils/pointsAuth.js resolvePointsUser):
 *
 *   Site users   the day-long session vouch @threespeak signs for a signed-in
 *                account, in X-Points-User / X-Points-Signature /
 *                X-Points-Timestamp (any method), or the JSON body
 *                { user, signature, timestamp }. The site builds the headers
 *                with pointsAuthHeaders(user) (src/utils/pointsApi.js).
 *   Hangouts     POINTS_INTERNAL_SECRET in x-points-internal, naming the
 *                account in x-points-user.
 *   Warm-up      a `~handle` with the same session vouch (the points routes
 *                take Hive accounts only, so it is checked here).
 *
 * A proof for a different account than the one named counts as no proof.
 *
 * CLAIMED_USER_PROOF, read per request:
 *   'log' (default)  a request without proof goes on as before and logs
 *                    `[claimed-user] <METHOD> <route> as @<user> without proof (logged)`
 *                    (once per route and account per LOG_EVERY_MS)
 *   'enforce'        401 { message, code: 'proof_required' }
 * Some routes refuse without proof whatever the switch says (`always`).
 */
const { resolvePointsUser } = require('./pointsAuth');
const { proveProgressUser } = require('./progressVouch');

const LOG_EVERY_MS = 60 * 60 * 1000;
const LOG_KEYS_MAX = 5000;
const lastLogged = new Map(); // `${method} ${route} ${user}` -> ms

const claimedUserMode = () => (String(process.env.CLAIMED_USER_PROOF || '').trim().toLowerCase() === 'enforce' ? 'enforce' : 'log');

const cleanName = (u) => String(u || '').trim().toLowerCase().replace(/^@/, '');

const routeOf = (req) => `${req.baseUrl || ''}${req.route && req.route.path ? req.route.path : req.path}`;

function logOnce(req, user, outcome) {
    const route = routeOf(req);
    const key = `${req.method} ${route} ${user}`;
    const now = Date.now();
    const at = lastLogged.get(key);
    if (at && now - at < LOG_EVERY_MS) return;
    if (lastLogged.size >= LOG_KEYS_MAX) lastLogged.clear();
    lastLogged.set(key, now);
    console.warn(`[claimed-user] ${req.method} ${route} as @${user} without proof (${outcome})`);
}

const PROOF_MESSAGE = 'Please sign in again to do this.';

/** The 401 a refused request gets. */
function refuseUnproven(res) {
    return res.status(401).json({ success: false, message: PROOF_MESSAGE, error: PROOF_MESSAGE, code: 'proof_required' });
}

const header = (req, name) => {
    const v = req.get ? req.get(name) : req.headers?.[name];
    return typeof v === 'string' ? v : '';
};

/** The account the request proves, or null. Never throws. */
async function provenUser(req) {
    const user = await resolvePointsUser(req).catch(() => null);
    if (user || header(req, 'x-points-internal')) return user;
    // A warm-up account: its `~handle` vouch, in the headers or the body.
    const b = header(req, 'x-points-user') && header(req, 'x-points-signature')
        ? { user: header(req, 'x-points-user'), signature: header(req, 'x-points-signature'), timestamp: header(req, 'x-points-timestamp') }
        : (req.body && typeof req.body === 'object' && req.body.signature ? req.body : null);
    if (!b || !cleanName(b.user).startsWith('~')) return null;
    return proveProgressUser(b).catch(() => null);
}

/**
 * May this request act for `user`? True to go on (proven, or the switch says
 * log); false once the 401 has been sent. Sets req.claimedUserProven.
 * `always`: refuse without proof whatever CLAIMED_USER_PROOF says.
 */
async function claimedUserOk(req, res, user, { always = false } = {}) {
    const name = cleanName(user);
    const proven = await provenUser(req);
    req.claimedUserProven = !!proven && proven === name;
    if (req.claimedUserProven) return true;
    const enforce = always || claimedUserMode() === 'enforce';
    logOnce(req, name, enforce ? 'refused' : 'logged');
    if (enforce) {
        refuseUnproven(res);
        return false;
    }
    return true;
}

module.exports = {
    claimedUserOk, claimedUserMode, provenUser, refuseUnproven,
    /** Tests: forget which lines were logged. */
    resetClaimedUserLog: () => lastLogged.clear(),
};
