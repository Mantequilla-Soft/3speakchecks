/**
 * Points in 3Speak's notification bell: what an account earned lately. The
 * bell's "seen until" mark is the checker's notify-seen store (utils/notifySeen.js,
 * one store for every bell section), so items carry their time and nothing else
 * about being read. Ported 1:1 from the hangouts server (lib/pointsNotify.ts).
 *
 * Built from the points-ledger rows with a positive delta (earnings, awards,
 * quests, incoming transfers and tips, refunds); spends never appear.
 *
 *   quiet kinds   the small trickles (QUIET_KINDS): summed into ONE item per
 *                 UTC day, kind `activity`, id `activity:<YYYY-MM-DD>`, with
 *                 a `kinds` breakdown
 *   transfer      one item per incoming transfer (id: the ledger row's),
 *                 `from` the sender
 *   the rest      one item per kind and UTC day (id `<kind>:<YYYY-MM-DD>`),
 *                 `count` rows; `ref` when it is a single row
 *
 * An item: { id, kind, points, count, kinds?, from?, ref?, at } (`at` ISO, the
 * newest row in the item).
 */

// The ledger (agent A's port of lib/pointsLedger.ts), loaded when first needed.
const ledger = () => require('./ledger');

/** Earned a little at a time; never an item of their own. */
const QUIET_KINDS = new Set(['watch', 'chat', 'stream', 'login', 'vodtime', 'listen', 'first5']);
/**
 * Not in the bell at all (owner 2026-11-28: "lets not create notification rows
 * for the frequent user activity like watching or tagging"): the quiet kinds
 * and the user's own routine actions. They stay in the points history.
 */
const HIDDEN_KINDS = new Set([...QUIET_KINDS, 'tag', 'pollvote', 'finish']);
const NOTIFY_WINDOW_DAYS = 30;
const NOTIFY_LIMIT_DEFAULT = 30;
const NOTIFY_LIMIT_MAX = 50;
/** More groups than 30 days of every kind; a bound, not a page. */
const MAX_GROUPS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

/** Ledger groups ({ day, kind, points, count, at, ref?, id? }) to bell items,
 *  newest first, `at` in ms (all of them; the caller cuts). */
function buildNotifications(groups) {
    const out = [];
    const days = new Map();
    for (const g of groups) {
        if (HIDDEN_KINDS.has(g.kind)) continue;
        if (QUIET_KINDS.has(g.kind)) {
            let a = days.get(g.day);
            if (!a) {
                a = { id: `activity:${g.day}`, kind: 'activity', points: 0, count: 0, kinds: {}, at: 0 };
                days.set(g.day, a);
                out.push(a);
            }
            a.points += g.points;
            a.count += g.count;
            a.kinds[g.kind] = (a.kinds[g.kind] || 0) + g.points;
            a.at = Math.max(a.at, g.at);
        } else if (g.kind === 'transfer') {
            out.push({
                id: g.id || `transfer:${g.day}:${g.at}`, kind: 'transfer', points: g.points, count: g.count,
                ...(g.ref && ACCOUNT_RE.test(g.ref) ? { from: g.ref } : {}), at: g.at,
            });
        } else {
            out.push({
                id: `${g.kind}:${g.day}`, kind: g.kind, points: g.points, count: g.count,
                ...(g.count === 1 && g.ref ? { ref: g.ref } : {}), at: g.at,
            });
        }
    }
    return out.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
}

/** The bell's list for `user`: { items }, the newest `limit` of the last 30 days. */
async function pointsNotifications(user, limit = NOTIFY_LIMIT_DEFAULT, now = Date.now()) {
    const n = Math.max(1, Math.min(NOTIFY_LIMIT_MAX, Math.floor(limit) || NOTIFY_LIMIT_DEFAULT));
    const groups = await ledger().ledgerStore().earned(user, now - NOTIFY_WINDOW_DAYS * DAY_MS, MAX_GROUPS);
    return { items: buildNotifications(groups).slice(0, n).map((i) => ({ ...i, at: new Date(i.at).toISOString() })) };
}

module.exports = {
    QUIET_KINDS, HIDDEN_KINDS, NOTIFY_WINDOW_DAYS, NOTIFY_LIMIT_DEFAULT, NOTIFY_LIMIT_MAX, buildNotifications, pointsNotifications,
};
