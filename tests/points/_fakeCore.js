/**
 * Stand-ins for the points core (agent A: services/points/points.js, ledger.js,
 * token.js, magi.js, http.js, timers.js, utils/pointsAuth.js) and the awards
 * (agent B: services/points/awards.js) for the commerce tests. Same exported
 * names and the semantics the commerce modules rely on; balances, the ledger
 * and the spends live in `state`. The commerce modules' own collections are
 * real (the test database).
 *
 *   jest.mock('../../services/points/points', () => require('./_fakeCore').points);
 *
 * Auth: `x-test-user: <account>` is a signed-in user; `x-points-internal:
 * <POINTS_INTERNAL_SECRET>` is hangouts.
 */
const state = {
    balances: new Map(),
    ledger: [],
    spends: new Map(),
    completers: new Map(),
    undoers: new Map(),
    timers: new Map(),
    accounts: new Set(['fan', 'alice', 'bob', 'carol']),
    banned: new Set(),
    logins: new Map(), // user -> Set('YYYY-MM-DD')
    freezeFn: null,
    tokenOn: false,
    pending: false,
    chainBalance: 0,
    chainDown: false,
    hiveDown: false,
    tokenConfigured: true,
    signerKey: 'signer-key',
    magiApi: null,
    n: 0,
};

function reset() {
    state.balances = new Map();
    state.ledger = [];
    state.spends = new Map();
    state.accounts = new Set(['fan', 'alice', 'bob', 'carol']);
    state.banned = new Set();
    state.logins = new Map();
    state.tokenOn = false;
    state.pending = false;
    state.chainBalance = 0;
    state.chainDown = false;
    state.hiveDown = false;
    state.tokenConfigured = true;
    state.signerKey = 'signer-key';
    state.magiApi = null;
}

const bal = (u) => state.balances.get(u) || 0;

// ── ledger.js ───────────────────────────────────────────────────────────────

function newRow(user, delta, kind, at, ref, mint) {
    state.n += 1;
    return { id: `l-${state.n}`, user, delta, kind, ...(ref ? { ref } : {}), at, tx: null, ...(mint ? { mint } : {}) };
}
const ledgerStore = () => ({ async insert(rows) { state.ledger.push(...rows); } });

// ── points.js ───────────────────────────────────────────────────────────────

const pointsStore = () => ({
    async get(u) { return bal(u); },
    async apply(deltas) { for (const [u, d] of deltas) state.balances.set(u, bal(u) + d); },
});

async function spendPoints(user, amount, ref) {
    if (bal(user) < amount) return null;
    state.balances.set(user, bal(user) - amount);
    state.ledger.push(newRow(user, -amount, 'spend', Date.now(), ref));
    return bal(user);
}

async function applyPointsNow(deltas, kind, ref) {
    for (const [u, d] of deltas) {
        state.balances.set(u, bal(u) + d);
        state.ledger.push(newRow(u, d, kind, Date.now(), ref));
    }
    return deltas;
}

const pointsBalance = async (u) => bal(u);

// ── token.js ────────────────────────────────────────────────────────────────

class PointsSpendError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

const registerSpendCompleter = (type, fn) => { state.completers.set(type, fn); };
const registerSpendUndo = (type, fn) => { state.undoers.set(type, fn); };

/** A fast spend whose burn failed on chain after all: the points come back, the type's undo runs. */
async function reverseSpend(id, why = 'Insufficient balance') {
    const spend = state.spends.get(id);
    spend.status = 'reversed';
    state.balances.set(spend.user, bal(spend.user) + spend.amount);
    const undo = state.undoers.get(spend.purpose.type);
    if (undo) await undo({ ...spend }, why);
}

/** A burn is confirmed: the balance and ledger follow, then the completer (a throw refunds). */
async function confirmSpend(id) {
    const spend = state.spends.get(id);
    spend.status = 'ok';
    state.balances.set(spend.user, bal(spend.user) - spend.amount);
    state.ledger.push(newRow(spend.user, -spend.amount, 'spend', Date.now(), spend.purpose.room, 'burn'));
    const complete = state.completers.get(spend.purpose.type);
    try {
        spend.result = complete ? await complete(spend) : null;
        return 'ok';
    } catch (err) {
        spend.status = 'refunded';
        spend.error = err.message;
        await applyPointsNow(new Map([[spend.user, spend.amount]]), 'refund', spend.purpose.room);
        return 'refunded';
    }
}

async function spendOnChain(user, amount, purpose, opts = {}) {
    if (state.chainBalance < amount) throw new PointsSpendError(400, 'insufficient', 'You do not have that many points.', { onChain: state.chainBalance });
    state.n += 1;
    const spend = { id: `sp-${state.n}`, user, amount, purpose, tx: opts.burnTx || `tx${state.n}`, status: 'sent', createdAt: Date.now(), ...(opts.fast ? { fast: true } : {}) };
    state.spends.set(spend.id, spend);
    if (state.pending) return { state: 'pending', spend };
    const s = await confirmSpend(spend.id);
    if (s === 'refunded') throw new PointsSpendError(409, 'failed', `${spend.error} Your points are back.`);
    return { state: 'done', spend, result: spend.result, balance: bal(user) };
}

const tokenLive = async () => state.tokenOn;
const tokenConfigured = () => state.tokenConfigured;
const spendSignerKey = () => state.signerKey;
async function chainBalance() {
    if (state.chainDown) throw new Error('magi down');
    return state.chainBalance;
}
async function insufficient(_user, _amount, onChain) {
    return new PointsSpendError(400, 'insufficient', 'You do not have that many points.', { onChain, unminted: 0 });
}
async function existingAccounts(users) {
    if (state.hiveDown) throw new Error('hive down');
    return new Set(users.filter((u) => state.accounts.has(u)));
}

// ── magi.js ─────────────────────────────────────────────────────────────────

const MISSING_AUTHORITY_RE = /missing required posting authority/i;
const tokenContract = () => process.env.POINTS_TOKEN_CONTRACT || '';
const hiveAddress = (u) => `hive:${u}`;
function contractCallOp(user, action, payload, rcLimit, contractId = tokenContract()) {
    return {
        id: 'vsc.call', required_auths: [], required_posting_auths: [user],
        json: JSON.stringify({
            net_id: 'vsc-mainnet', caller: hiveAddress(user), contract_id: contractId, action,
            payload: typeof payload === 'string' ? payload : JSON.stringify(payload), rc_limit: rcLimit, intents: [],
        }),
    };
}
const magi = () => state.magiApi;

// ── http.js ─────────────────────────────────────────────────────────────────

const sendSpendError = (res, err) => res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
const sendSpendPending = (res, spendId) => res.status(202).json({
    pending: true, spendId, message: 'Your points are being spent. It goes through as soon as that is confirmed.',
});

// ── timers.js ───────────────────────────────────────────────────────────────

const registerPointsTimer = (name, fn, intervalMs) => { state.timers.set(name, { fn, intervalMs }); };

// ── awards.js (agent B) ─────────────────────────────────────────────────────

const DAY_MS = 86400000;
const utcDay = (now) => new Date(now).toISOString().slice(0, 10);
const utcMidnight = (now) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
function isoWeekStart(now) {
    const midnight = utcMidnight(now);
    return midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * DAY_MS;
}
function isoWeek(now) {
    const thursday = isoWeekStart(now) + 3 * DAY_MS;
    const year = new Date(thursday).getUTCFullYear();
    const week = 1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY_MS));
    return `${year}-W${String(week).padStart(2, '0')}`;
}
async function loginDays(user, since) {
    return new Set([...(state.logins.get(user) || [])].filter((d) => Date.parse(`${d}T00:00:00Z`) >= utcMidnight(since)));
}
const setStreakFreezes = (fn) => { state.freezeFn = fn; };

// ── utils/pointsAuth.js ─────────────────────────────────────────────────────

const pointsGate = (_req, res, next) => (process.env.POINTS_ENABLED === 'true' ? next() : res.status(404).json({ message: 'Not found' }));
const internalOk = (req) => !!process.env.POINTS_INTERNAL_SECRET && req.get('x-points-internal') === process.env.POINTS_INTERNAL_SECRET;
function userOf(req) {
    if (req.get('x-points-internal')) return internalOk(req) ? (req.get('x-points-user') || null) : null;
    return req.get('x-test-user') || null;
}
const requirePointsUser = (req, res, next) => {
    const u = userOf(req);
    if (!u) return res.status(401).json({ message: 'Unauthorized' });
    req.pointsUser = u;
    return next();
};
const optionalPointsUser = (req, _res, next) => { req.pointsUser = userOf(req); next(); };
const requirePointsInternal = (req, res, next) => {
    if (!process.env.POINTS_INTERNAL_SECRET) return res.status(404).json({ message: 'Not found' });
    if (!internalOk(req)) return res.status(401).json({ message: 'Unauthorized' });
    return next();
};
const checkPointsBan = (req, res, next) => (state.banned.has(req.pointsUser) ? res.status(403).json({ message: 'Your account has been suspended.' }) : next());
const pointsLimiter = () => (_req, _res, next) => next();

module.exports = {
    state, reset, bal, confirmSpend, reverseSpend,
    points: { pointsStore, spendPoints, applyPointsNow, pointsBalance },
    ledger: { newRow, ledgerStore },
    token: {
        PointsSpendError, registerSpendCompleter, registerSpendUndo, spendOnChain, tokenLive, tokenConfigured, spendSignerKey,
        chainBalance, insufficient, existingAccounts, SPEND_WAIT_MS: 0,
    },
    magi: { MISSING_AUTHORITY_RE, tokenContract, hiveAddress, contractCallOp, magi },
    http: { sendSpendError, sendSpendPending },
    timers: { registerPointsTimer },
    awards: { utcDay, utcMidnight, isoWeekStart, isoWeek, loginDays, setStreakFreezes },
    auth: { pointsGate, requirePointsUser, requirePointsSpender: requirePointsUser, optionalPointsUser, requirePointsInternal, checkPointsBan, pointsLimiter, internalOk },
};
