/**
 * Reads of one account's own data that nobody else should see: its drafts and
 * queued posts, its listening progress and watch history, its unlisted uploads
 * and its creator stats (watch sessions, reach, earnings). Who may read them:
 *
 *   - that account, by the session vouch the site hands a signed-in page
 *     (utils/progressVouch.js, the day-long `progress` one), in the headers
 *     X-Points-User, X-Points-Signature, X-Points-Timestamp, naming exactly the
 *     account the read is for (any case, a leading @ ignored);
 *   - the hangouts server, by POINTS_INTERNAL_SECRET in x-points-internal with
 *     the account in x-points-user (utils/pointsAuth.js resolvePointsUser);
 *   - for creator stats only (`admins: true`), the accounts listed in
 *     PRIVATE_READS_ADMINS (comma separated, none by default) with their own vouch.
 *
 * The app key (Authorization: Bearer API_SECRET_KEY) is not taken here: the
 * site's public bundle carries it.
 *
 * PRIVATE_READS_PROOF, read on every request:
 *   'log' (the default)  a read without proof is answered as before and logged as
 *                        `[private-read] GET <route> for @<user> without proof (logged)`,
 *                        once per route and account every 10 minutes
 *   'enforce'            it is refused: 401 { message, code: 'proof_required' }. A route
 *                        whose answer has a public part answers with that part instead.
 */
const { resolvePointsUser } = require('./pointsAuth');
const { proveProgressUser, PROGRESS_VOUCH_MAX_AGE_MS } = require('./progressVouch');

const LOG_EVERY_MS = 10 * 60 * 1000;
const MAX_REMEMBERED = 5000;

const proofMode = () => (String(process.env.PRIVATE_READS_PROOF || '').trim().toLowerCase() === 'enforce' ? 'enforce' : 'log');

const accountOf = (v) => String(v || '').trim().toLowerCase().replace(/^@/, '');

const adminList = () => String(process.env.PRIVATE_READS_ADMINS || '')
    .split(',').map(accountOf).filter(Boolean);

const header = (req, name) => {
    const v = req.get ? req.get(name) : req.headers?.[name.toLowerCase()];
    return typeof v === 'string' ? v : '';
};

// A checked vouch is remembered until it runs out: a page sends the same one
// with every read (progress bars, the studio lists).
const proven = new Map(); // `user|ts|sig` -> valid until (ms)

/** The account this request proves it speaks for, or null. */
async function provenAccount(req) {
    if (header(req, 'x-points-internal')) return resolvePointsUser(req).catch(() => null);
    const user = accountOf(header(req, 'x-points-user'));
    const signature = header(req, 'x-points-signature').slice(0, 200);
    const timestamp = header(req, 'x-points-timestamp').slice(0, 20);
    if (!user || !signature || !timestamp) return null;
    const key = `${user}|${timestamp}|${signature}`;
    const until = proven.get(key);
    if (until && until > Date.now()) return user;
    const ok = await proveProgressUser({ user, signature, timestamp }).catch(() => null);
    if (!ok) return null;
    proven.set(key, parseInt(timestamp, 10) + PROGRESS_VOUCH_MAX_AGE_MS);
    if (proven.size > 2000) proven.delete(proven.keys().next().value);
    return ok;
}

/** The route as written (`/scheduled-posts/:username`), else the path without its query. */
function routeOf(req) {
    const path = req.route && typeof req.route.path === 'string' ? req.route.path : req.path;
    return `${req.baseUrl || ''}${path}`;
}

const lastLogged = new Map(); // `mode|route|user` -> ms
function note(req, user, mode) {
    const route = routeOf(req);
    const key = `${mode}|${route}|${user}`;
    const now = Date.now();
    if (now - (lastLogged.get(key) || 0) < LOG_EVERY_MS) return;
    if (lastLogged.size >= MAX_REMEMBERED) lastLogged.clear();
    lastLogged.set(key, now);
    console.warn(`[private-read] ${req.method} ${route} for @${user} without proof (${mode === 'enforce' ? 'refused' : 'logged'})`);
}

/**
 * May this request read `user`'s private data? 'ok' (proven), 'logged' (no proof,
 * answered anyway while PRIVATE_READS_PROOF is not 'enforce') or 'refused'.
 * `admins: true` also lets the PRIVATE_READS_ADMINS accounts through.
 */
async function checkPrivateRead(req, user, { admins = false } = {}) {
    const owner = accountOf(user);
    const asker = await provenAccount(req);
    if (asker && (asker === owner || (admins && adminList().includes(asker)))) return 'ok';
    const mode = proofMode();
    note(req, owner, mode);
    return mode === 'enforce' ? 'refused' : 'logged';
}

const REFUSAL = { message: 'Sign in as this account to see this.', code: 'proof_required' };

/** The 401 a refused private read answers with. */
const refuse = (res) => res.status(401).json(REFUSAL);

// A Hive account name, or a warm-up handle (`~name`) as utils/progressVouch.js takes them.
const ACCOUNT_RE = /^(?:[a-z][a-z0-9.-]{2,15}|~[a-z0-9][a-z0-9.-]{1,31})$/;

/**
 * Middleware: `userOf(req)` names the account whose data the route reads. A
 * request without proof goes on (logged) or gets the 401, by PRIVATE_READS_PROOF.
 * When `userOf` gives no account name, the route itself answers (its own 400).
 */
function requirePrivateRead(userOf, opts = {}) {
    return async (req, res, next) => {
        const user = accountOf(userOf(req));
        if (!ACCOUNT_RE.test(user)) return next();
        if ((await checkPrivateRead(req, user, opts)) === 'refused') return refuse(res);
        return next();
    };
}

module.exports = {
    checkPrivateRead, requirePrivateRead, refuse, proofMode,
    _test: { reset: () => { proven.clear(); lastLogged.clear(); } },
};
