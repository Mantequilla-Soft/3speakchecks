/**
 * A stand-in for the core points store (services/points/points.js and
 * ledger.js, ported from the hangouts lib/points.ts and lib/pointsLedger.ts),
 * so the awards tests do not depend on it: balances and ledger rows in memory,
 * applyPointsNow doubling earnings with the REAL services/points/events.js, and
 * the ledger's earned() grouping.
 *
 *   jest.mock('../../services/points/points', () => require('./fakeCore').points, { virtual: true });
 *   jest.mock('../../services/points/ledger', () => require('./fakeCore').ledger, { virtual: true });
 *
 * and for the routes the switches (config) and the session check (auth).
 */
const { pointsMultiplier } = require('../../services/points/events');

const POINTS_START = 1000;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

const state = { balances: new Map(), rows: [], failApply: false, failLedger: false, seq: 0 };

function reset() {
    state.balances = new Map();
    state.rows = [];
    state.failApply = false;
    state.failLedger = false;
}

const utcDay = (at) => new Date(at).toISOString().slice(0, 10);

function newRow(user, delta, kind, at, ref) {
    state.seq += 1;
    return { id: `${at.toString(36)}-${state.seq}`, user, delta, kind, ...(ref ? { ref } : {}), at, tx: null };
}

const points = {
    POINTS_START,
    pointsAccount(identity) {
        const id = String(identity || '').toLowerCase().replace(/~watch$/, '');
        if (id.startsWith('guest-') || id.startsWith('obs-')) return null;
        return ACCOUNT_RE.test(id) ? id : null;
    },
    boostReward(hbd) {
        if (!Number.isFinite(hbd) || hbd <= 0) return 0;
        return Math.min(2000, Math.round(100 + 100 * hbd));
    },
    async pointsBalance(user) {
        const u = user.toLowerCase();
        return state.balances.has(u) ? state.balances.get(u) : POINTS_START;
    },
    async applyPointsNow(deltas, kind, ref, at = Date.now()) {
        if (state.failApply) throw new Error('store down');
        const x = pointsMultiplier(kind, at);
        const applied = x === 1 ? deltas : new Map([...deltas].map(([u, d]) => [u, d > 0 ? d * x : d]));
        for (const [u, d] of applied) {
            state.balances.set(u, (state.balances.has(u) ? state.balances.get(u) : POINTS_START) + d);
            state.rows.push(newRow(u, d, kind, at, ref));
        }
        return applied;
    },
};

const ledger = {
    newRow,
    ledgerStore() {
        return {
            async insert(rows) { state.rows.push(...rows); },
            async earliest(user, kind) {
                if (state.failLedger) throw new Error('ledger down');
                const ats = state.rows.filter((r) => r.user === user && r.kind === kind).map((r) => r.at);
                return ats.length ? Math.min(...ats) : null;
            },
            async earned(user, since, limit) {
                const groups = new Map();
                const mine = state.rows.filter((r) => r.user === user && r.at >= since && r.delta > 0 && r.kind !== 'expire')
                    .sort((a, b) => b.at - a.at);
                for (const r of mine) {
                    const day = utcDay(r.at);
                    const k = `${day}|${r.kind}|${r.kind === 'transfer' ? r.id : ''}`;
                    const g = groups.get(k);
                    if (g) { g.points += r.delta; g.count += 1; continue; }
                    groups.set(k, {
                        day, kind: r.kind, points: r.delta, count: 1, at: r.at,
                        ...(r.ref ? { ref: r.ref } : {}), ...(r.kind === 'transfer' ? { id: r.id } : {}),
                    });
                }
                return [...groups.values()].slice(0, limit);
            },
        };
    },
};

// services/points/config.js: the switches, as agent A's module reads them.
const flag = (name) => String(process.env[name] || '').trim().toLowerCase() === 'true';
const config = {
    pointsEnabled: () => flag('POINTS_ENABLED'),
    pointsWriter: () => flag('POINTS_ENABLED') && flag('POINTS_WRITER') && String(process.env.ENABLE_MONGO_WRITES || '').trim().toLowerCase() !== 'false',
};

// utils/pointsAuth.js: `x-test-user` stands for a good session vouch (that module has its own tests).
const auth = {
    pointsGate: (_req, res, next) => (config.pointsEnabled() ? next() : res.status(404).json({ message: 'Not found' })),
    requirePointsUser: (req, res, next) => {
        const u = req.get('x-test-user');
        if (!u) return res.status(401).json({ message: 'Unauthorized' });
        req.pointsUser = u;
        return next();
    },
    requirePointsInternal: (req, res, next) => {
        const secret = (process.env.POINTS_INTERNAL_SECRET || '').trim();
        if (!secret) return res.status(404).json({ message: 'Not found' });
        if (req.get('x-points-internal') !== secret) return res.status(401).json({ message: 'Unauthorized' });
        req.pointsInternal = true;
        return next();
    },
};

module.exports = { state, reset, points, ledger, config, auth, POINTS_START, newRow };
