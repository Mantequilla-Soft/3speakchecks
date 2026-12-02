/**
 * Stand-ins for the points tests: a fake Magi (balances, grants, caps, and
 * what each broadcast did), a fake Hive account lookup, and fresh memory
 * stores for every points module.
 */
const { setMagiApi } = require('../../services/points/magi');
const { setHiveClient } = require('../../services/points/hive');
const { memoryPointsStore, setPointsStore, resetPointsEarning, setPointsMultiplier } = require('../../services/points/points');
const { memoryLedgerStore, setLedgerStore, setPointsLogWriter } = require('../../services/points/ledger');
const { memoryTokenStore, setTokenStore, setTokenEnabled, resetPointsToken, setStakeLiveCheck } = require('../../services/points/token');
const { setRecordSupport } = require('../../services/points/support');

function fakeMagi(contract = 'vsc1test') {
    const balances = new Map();
    const grants = new Set();
    const txs = new Map();
    const calls = [];
    const state = { mintedToday: 0, perBatch: 50_000, perDay: 250_000, auto: true, missingAuthority: false, down: false, n: 0 };
    function apply(tx, user, action, payload) {
        const base = { caller: `hive:${user}`, contract, action, payload: JSON.stringify(payload) };
        if (action === 'burn' || action === 'transfer') {
            const amt = Number(payload.amount);
            const have = balances.get(`hive:${user}`) ?? 0;
            if (have < amt) { txs.set(tx, { ...base, status: 'failed', error: 'Insufficient balance' }); return; }
            balances.set(`hive:${user}`, have - amt);
            if (action === 'transfer') balances.set(payload.to, (balances.get(payload.to) ?? 0) + amt);
        }
        if (action === 'mintBatch') {
            const rows = payload.to;
            for (const [a, , k] of rows) {
                if ((k === 'g' || k === 'a') && grants.has(a)) { txs.set(tx, { ...base, status: 'failed', error: `Welcome grant already given to ${a}` }); return; }
            }
            for (const [a, amt, k] of rows) {
                balances.set(a, (balances.get(a) ?? 0) + Number(amt));
                if (k === 'g' || k === 'a') grants.add(a);
                state.mintedToday += Number(amt);
            }
        }
        txs.set(tx, { ...base, status: 'ok' });
    }
    const api = {
        async read(reads) {
            if (state.down) throw new Error('magi down');
            return reads.map((r) => {
                const acct = String(r.payload.account ?? '');
                if (r.action === 'balanceOf') return { ok: true, ret: { balance: String(balances.get(acct) ?? 0) } };
                if (r.action === 'hasGrant') return { ok: true, ret: { granted: grants.has(acct) } };
                if (r.action === 'getMintCaps') return { ok: true, ret: { perBatch: String(state.perBatch), perDay: String(state.perDay), mintedToday: String(state.mintedToday) } };
                return { ok: false, ret: null, err: 'unknown' };
            });
        },
        async tx(id) { return txs.get(id) ?? null; },
        async rc(account) {
            if (state.down) throw new Error('magi down');
            state.rcAsked = account;
            return state.rc ?? null;
        },
        async call(user, _key, action, payload) {
            if (state.missingAuthority && action !== 'mintBatch') throw new Error('missing required posting authority: Missing Posting Authority');
            if (state.down) throw new Error('node down');
            state.n += 1;
            const tx = state.n.toString(16).padStart(40, '0');
            calls.push({ user, action, payload, tx });
            if (state.auto) apply(tx, user, action, payload);
            else txs.set(tx, { status: 'pending' });
            return tx;
        },
    };
    return { api, balances, grants, txs, calls, state, apply };
}

/** Hive accounts that exist (get_accounts), or `down` to fail; `txs`: the
 *  transactions account_history_api.get_transaction finds (by id). */
function fakeAccounts(names) {
    const hive = { accounts: new Set(names), down: false, txs: new Map(), txAsks: 0 };
    setHiveClient({
        database: {
            getAccounts: async (list) => {
                if (hive.down) throw new Error('node down');
                return list.filter((n) => hive.accounts.has(n)).map((name) => ({ name }));
            },
        },
        async call(api, method, params) {
            if (hive.down) throw new Error('node down');
            if (api === 'account_history_api' && method === 'get_transaction') {
                hive.txAsks += 1;
                const t = hive.txs.get(params.id);
                if (!t) throw new Error('Unknown Transaction');
                return t;
            }
            throw new Error(`fake hive: ${api}.${method}`);
        },
    });
    return hive;
}

/** Fresh memory stores everywhere, the token on (airdrop done) unless `token: false`. */
function freshPoints({ token = true, accounts = ['alice', 'bob', 'carol', 'dave', 'fan'] } = {}) {
    const magi = fakeMagi();
    setMagiApi(magi.api);
    const points = memoryPointsStore();
    setPointsStore(points);
    const ledger = memoryLedgerStore();
    setLedgerStore(ledger);
    const tokenStore = memoryTokenStore();
    tokenStore.airdrop = true;
    setTokenStore(tokenStore);
    setTokenEnabled(token);
    resetPointsToken();
    resetPointsEarning();
    setPointsMultiplier(null);
    setPointsLogWriter(null);
    setStakeLiveCheck(null);
    const support = [];
    setRecordSupport(async (user, channel, amount) => { support.push([user, channel, amount]); });
    const hive = fakeAccounts(accounts);
    return { magi, points, ledger, token: tokenStore, hive, support };
}

function resetAll() {
    setMagiApi(null); setPointsStore(null); setLedgerStore(null); setTokenStore(null); setTokenEnabled(null);
    setHiveClient(null); setRecordSupport(null); setStakeLiveCheck(null); setPointsMultiplier(null);
}

module.exports = { fakeMagi, fakeAccounts, freshPoints, resetAll };
