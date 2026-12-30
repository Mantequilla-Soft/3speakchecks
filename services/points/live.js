/**
 * What hangouts earned in its live rooms, paid here (POST /points/internal/earn).
 *
 * Hangouts samples the rooms (watching and streaming minutes, chat words,
 * raids, battles, boosts, the stream awards) and sends the result in batches,
 * each row under an id of its own. This side keeps the rules that need the
 * ledger or must hold whatever a client sends, the same as the hangouts server
 * had them (lib/points.ts):
 *
 *   watch, stream   base points (`amount`, or `units` minutes x 10 / x 100) up
 *                   to the daily cap (POINTS_WATCH_PER_DAY, POINTS_STREAM_PER_DAY;
 *                   the day so far read back from the ledger after a restart),
 *                   paid x2 inside a double-points window. No stream on the
 *                   record: viewing history stays private.
 *   every live kind  a Pro member gets the Pro bonus on top (services/points/pro.js,
 *                   POINTS_PRO_BONUS); the caps still count the base points.
 *   chat            words, already capped per message and minute by hangouts;
 *                   at most CHAT_POINTS_PER_MIN_MAX x 10 in one row, no stream.
 *   raid, battle    RAID_POINTS / BATTLE_POINTS, `ref` the other streamer, once
 *                   per pair (and receiver) per PAIR_REWARD_GAP_MS.
 *   boost           `units` milli-HBD (boostReward) or `amount` (<= BOOST_POINTS_MAX),
 *                   `ref` the stream.
 *   anything else   an award (agent B's services/points/awards.js awardPoints):
 *                   collab, party, peak10, first, quest and the rest.
 *
 * Only Hive accounts earn: a row of somebody warming up (no Hive account yet) is
 * 'invalid', and 'error' (sent again) while Hive cannot be read.
 *
 * Idempotent: a row's ledger id is `lv:<id>`, claimed before the balance moves,
 * so a retried batch pays nothing twice ('already').
 */
const {
    BATTLE_POINTS, BOOST_POINTS_MAX, CHAT_POINTS_PER_MIN_MAX, RAID_POINTS, STREAM_POINTS_PER_MIN, WATCH_POINTS_PER_MIN,
    boostReward, liveAllowance, pairDue, pairForget, pointsAccount, pointsMultiplier, pointsStore, proBonusOf, returnLiveAllowance,
} = require('./points');
const { withProBonus } = require('./pro');
const { POINTS_KINDS, ledgerStore, newRow } = require('./ledger');
// Static requires (agent B's modules): a dynamic require(`./${name}`) let a
// test file's mock and the real module disagree inside one Jest worker.
const awards = require('./awards');
const quests = require('./quests');
const { hiveAccountCheck } = require('./accounts');

const LIVE_KINDS = new Set(['watch', 'stream', 'chat', 'raid', 'battle', 'boost']);
const ID_RE = /^[A-Za-z0-9_:.@|/~+=-]{1,200}$/;
const REF_MAX = 300;
const EARN_ROWS_MAX = 500;
/** How far back (or ahead) a row's `at` may be: later it counts as now. */
const AT_BACK_MS = 2 * 24 * 60 * 60 * 1000;
const AT_AHEAD_MS = 60 * 1000;

let hook = null;
/** Called after every paid live row: ({ user, kind, base, paid, units, ref, at }). */
function setLiveEarnHook(fn) { hook = fn || null; }

const intOf = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

/** The base points of a live row before the caps, or null when it is not valid. */
function basePoints(kind, row) {
    const amount = intOf(row.amount);
    const units = intOf(row.units);
    switch (kind) {
        case 'watch': return amount ?? (units !== null ? units * WATCH_POINTS_PER_MIN : null);
        case 'stream': return amount ?? (units !== null ? units * STREAM_POINTS_PER_MIN : null);
        case 'chat': return amount === null ? null : Math.min(amount, CHAT_POINTS_PER_MIN_MAX * 10);
        case 'raid': return RAID_POINTS;
        case 'battle': return BATTLE_POINTS;
        case 'boost': return units !== null ? boostReward(units / 1000) : (amount === null ? null : Math.min(amount, BOOST_POINTS_MAX));
        default: return null;
    }
}

/** Most live-watching minutes one row may add to the weekly quest. */
const QUEST_MINUTES_MAX = 120;

/**
 * The live-watching quest (B's services/points/quests.js noteLiveWatch with
 * the row's minutes): every watch row that was not a repeat, past the daily cap
 * too. In memory there, never in Mongo (viewing time needs consent).
 */
async function noteQuestMinutes(live, results) {
    for (const e of live) {
        if (e.kind !== 'watch') continue;
        const outcome = results[e.i].outcome;
        if (outcome !== 'paid' && outcome !== 'limit') continue;
        const minutes = Math.min(QUEST_MINUTES_MAX, intOf(e.row.units) ?? 0);
        if (minutes <= 0) continue;
        try {
            await quests.noteLiveWatch([e.user], e.at, minutes);
        } catch { /* points never fail on a quest */ }
    }
}

const AWARD_OUTCOME = { already: 'already', limit: 'limit', error: 'error' };

/** Pay a batch of live earnings. One result per row, in order. */
async function earnLive(rows, now = Date.now()) {
    const list = Array.isArray(rows) ? rows.slice(0, EARN_ROWS_MAX) : [];
    const results = list.map((r) => ({ id: typeof r?.id === 'string' ? r.id : '', outcome: 'invalid', amount: 0 }));
    let live = [];
    const awards = [];
    list.forEach((r, i) => {
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !ID_RE.test(r.id)) return;
        const user = pointsAccount(r.user);
        const kind = typeof r.kind === 'string' ? r.kind : '';
        if (!user || !POINTS_KINDS.includes(kind)) return;
        const ref = typeof r.ref === 'string' && r.ref.length <= REF_MAX ? r.ref : undefined;
        const atRaw = Number(r.at);
        const at = Number.isFinite(atRaw) && atRaw >= now - AT_BACK_MS && atRaw <= now + AT_AHEAD_MS ? Math.floor(atRaw) : now;
        if (LIVE_KINDS.has(kind)) live.push({ i, row: r, user, kind, ref, at });
        else awards.push({ i, item: { id: r.id, user, kind, ...(ref ? { ref } : {}), ...(intOf(r.units) !== null ? { units: r.units } : {}) } });
    });

    if (live.length) {
        const onHive = await hiveAccountCheck(live.map((e) => e.user));
        live = live.filter((e) => {
            const is = onHive(e.user);
            if (is === 'unknown') results[e.i].outcome = 'error';
            return is === 'yes';
        });
    }
    if (live.length) {
        await payLive(live, results);
        await noteQuestMinutes(live, results);
    }
    if (awards.length) await payAwards(awards, results, now);
    return results;
}

async function payLive(live, results) {
    const ledger = ledgerStore();
    const already = await ledger.existing(live.map((e) => `lv:${e.row.id}`));
    // Every live kind is an earning: one look at who of this batch is Pro.
    const bonus = await proBonusOf(live.map((e) => e.user), 'watch');
    const claims = [];
    const seen = new Set();
    for (const e of live) {
        const id = `lv:${e.row.id}`;
        if (already.has(id) || seen.has(id)) { results[e.i].outcome = 'already'; continue; }
        seen.add(id);
        const base = basePoints(e.kind, e.row);
        if (base === null || base <= 0) continue; // invalid
        let allowed = base;
        if (e.kind === 'watch' || e.kind === 'stream') {
            allowed = await liveAllowance(e.user, e.kind, base, e.at);
        } else if (e.kind === 'raid' || e.kind === 'battle') {
            const other = pointsAccount(e.ref);
            if (!other || other === e.user) continue; // invalid
            if (!pairDue(e.kind, e.user, other, e.at, e.user)) allowed = 0;
        }
        if (allowed <= 0) { results[e.i].outcome = 'limit'; continue; }
        const pro = bonus.pro.has(e.user);
        const paid = withProBonus(allowed * pointsMultiplier(e.kind, e.at), pro ? bonus.factor : 1);
        // No stream on the record for watching, streaming and chat.
        const ref = e.kind === 'watch' || e.kind === 'stream' || e.kind === 'chat' ? undefined : e.ref;
        claims.push({ e, base: allowed, paid, row: { ...newRow(e.user, paid, e.kind, e.at, ref), id, ...(pro ? { proBonus: bonus.factor } : {}) } });
    }
    if (!claims.length) return;

    const giveBack = (c) => {
        if (c.e.kind === 'watch' || c.e.kind === 'stream') returnLiveAllowance(c.e.user, c.e.kind, c.base, c.e.at);
        if (c.e.kind === 'raid' || c.e.kind === 'battle') pairForget(c.e.kind, c.e.user, pointsAccount(c.e.ref), c.e.user);
    };
    let inserted;
    try {
        inserted = new Set(await ledger.insertNew(claims.map((c) => c.row)));
    } catch {
        for (const c of claims) { giveBack(c); results[c.e.i].outcome = 'error'; }
        return;
    }
    const won = [];
    for (const c of claims) {
        if (inserted.has(c.row.id)) won.push(c);
        else { giveBack(c); results[c.e.i].outcome = 'already'; }
    }
    const deltas = new Map();
    for (const c of won) deltas.set(c.e.user, (deltas.get(c.e.user) ?? 0) + c.paid);
    try {
        await pointsStore().apply(deltas);
    } catch {
        // The claim goes back with the balance unchanged: the same ids pay on the retry.
        await ledger.remove(won.map((c) => c.row.id)).catch(() => undefined);
        for (const c of won) { giveBack(c); results[c.e.i].outcome = 'error'; }
        return;
    }
    for (const c of won) {
        results[c.e.i].outcome = 'paid';
        results[c.e.i].amount = c.paid;
        if (hook) {
            try {
                await hook({ user: c.e.user, kind: c.e.kind, base: c.base, paid: c.paid, units: intOf(c.e.row.units), ref: c.e.ref, at: c.e.at });
            } catch { /* points never fail on a hook */ }
        }
    }
}

async function payAwards(list, results, now) {
    let outcomes;
    try {
        outcomes = await awards.awardPoints(list.map((a) => a.item), now);
    } catch {
        for (const a of list) results[a.i].outcome = 'error';
        return;
    }
    list.forEach((a, k) => {
        const o = outcomes[k];
        if (!o) { results[a.i].outcome = 'error'; return; }
        if (o.awarded) { results[a.i].outcome = 'paid'; results[a.i].amount = o.points ?? 0; return; }
        results[a.i].outcome = AWARD_OUTCOME[o.reason] ?? 'invalid';
    });
}

module.exports = { earnLive, setLiveEarnHook, EARN_ROWS_MAX, LIVE_KINDS };
