/**
 * Weekly quests: a few small goals per ISO week (Monday to Sunday, UTC), each
 * worth QUEST_POINTS once (award `quest:<questId>:<YYYY-Www>:<user>`). Ported
 * 1:1 from the hangouts server (lib/pointsQuests.ts).
 *
 * Progress is counted from the account's award rows of that week (videos
 * watched to the end, listening minutes, poll votes, tags), and for live
 * watching from the minutes the hangouts sampler reports (services/points/live.js
 * calls noteLiveWatch for the `watch` rows of POST /points/internal/earn, past
 * the daily cap too). A quest pays when the award or
 * minute that completes it arrives, and again on GET /points/quests if that
 * failed.
 *
 * Three of the built-in quests run each week, rotating by week number;
 * POINTS_QUESTS (a comma list of quest ids, read per call) runs a fixed set
 * instead.
 */
const { awardPoints, awardStore, isoWeek, isoWeekStart } = require('./awards');

const QUEST_POINTS = 300;
const QUESTS_PER_WEEK = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * { id, kind, target, units? }: `kind` is an award kind or `watch` (minutes of
 * live streams); `units` sums the awards' units (minutes) instead of counting
 * them. The frontend owns the text: `wallet.points.quests.<id>`.
 */
const QUESTS = [
    { id: 'finish3', kind: 'finish', target: 3 },
    { id: 'listen30', kind: 'listen', target: 30, units: true },
    { id: 'pollvote2', kind: 'pollvote', target: 2 },
    { id: 'tag5', kind: 'tag', target: 5 },
    { id: 'live30', kind: 'watch', target: 30 },
];

const weekNumber = (week) => Number(week.slice(6));

/** The quests of the ISO week of `now`. */
function activeQuests(now = Date.now()) {
    const fixed = String(process.env.POINTS_QUESTS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (fixed.length) return QUESTS.filter((q) => fixed.includes(q.id));
    const first = weekNumber(isoWeek(now)) % QUESTS.length;
    return Array.from({ length: QUESTS_PER_WEEK }, (_, i) => QUESTS[(first + i) % QUESTS.length]);
}

// ── live watching minutes ─────────────────────────────────────────────────
// A store: add(week, users, n = 1) n more minutes each; get(user, week);
// reached(week, users, min) which of `users` have at least `min` minutes.

function memoryWatchMinuteStore() {
    const minutes = new Map();
    const k = (user, week) => `${week}|${user}`;
    return {
        minutes,
        async add(week, users, n = 1) {
            for (const u of users) minutes.set(k(u, week), (minutes.get(k(u, week)) || 0) + n);
            // Only this week is ever read: drop the weeks before.
            for (const key of minutes.keys()) if (!key.startsWith(`${week}|`)) minutes.delete(key);
        },
        async get(user, week) { return minutes.get(k(user, week)) || 0; },
        async reached(week, users, min) { return users.filter((u) => (minutes.get(k(u, week)) || 0) >= min); },
    };
}

// 🚨 In memory only, never in Mongo: keeping a name with how long someone watched
// needs their consent (viewer rewards opt-in), and the quest is not worth asking
// for it. A restart starts the week's live minutes again for everyone. With two
// checker instances, only the one the hangouts server sends to counts them.
let watchStore = memoryWatchMinuteStore();
function setWatchMinuteStore(next) { watchStore = next || memoryWatchMinuteStore(); }

/** Accounts already paid the live-watching quest this week (so a minute does
 *  not try again every time). A restart only costs one more try. */
const watchPaid = new Set();

/** One minute (or `minutes`, a batch from the hangouts sampler) of live
 *  watching for these signed-in viewers. */
async function noteLiveWatch(users, now = Date.now(), minutes = 1) {
    if (!users || users.length === 0) return;
    const n = Number.isInteger(minutes) && minutes > 0 ? minutes : 1;
    const week = isoWeek(now);
    await watchStore.add(week, users, n);
    const quest = activeQuests(now).find((q) => q.kind === 'watch');
    if (!quest) return;
    for (const k of watchPaid) if (!k.startsWith(`${week}|`)) watchPaid.delete(k);
    const done = await watchStore.reached(week, users.filter((u) => !watchPaid.has(`${week}|${u}`)), quest.target);
    for (const user of done) {
        watchPaid.add(`${week}|${user}`);
        await checkQuests(user, now);
    }
}

// ── progress ──────────────────────────────────────────────────────────────

async function progressOf(q, user, now) {
    const week = isoWeek(now);
    if (q.kind === 'watch') return watchStore.get(user, week);
    const since = isoWeekStart(now);
    const query = { user, kind: q.kind, since, until: since + WEEK_MS };
    return q.units ? awardStore().sumUnits(query) : awardStore().count(query);
}

/** This week's quests of `user` with their progress (capped at the target):
 *  { week, quests: [{ id, kind, target, progress, done, points, title_key }] }. */
async function questProgress(user, now = Date.now()) {
    const quests = await Promise.all(activeQuests(now).map(async (q) => {
        const n = await progressOf(q, user, now);
        return {
            id: q.id, kind: q.kind, target: q.target, progress: Math.min(n, q.target), done: n >= q.target,
            points: QUEST_POINTS, title_key: `wallet.points.quests.${q.id}`,
        };
    }));
    return { week: isoWeek(now), quests };
}

/** Pay this week's done quests of `user` (each once). What it paid. */
async function checkQuests(user, now = Date.now()) {
    const { week, quests } = await questProgress(user, now);
    const done = quests.filter((q) => q.done);
    if (done.length === 0) return 0;
    const out = await awardPoints(done.map((q) => ({ id: `quest:${q.id}:${week}:${user}`, user, kind: 'quest', ref: q.id })), now);
    return out.reduce((n, o) => n + (o.awarded ? o.points : 0), 0);
}

function resetQuestMemory() { watchPaid.clear(); }

module.exports = {
    QUEST_POINTS, QUESTS_PER_WEEK, QUESTS, activeQuests,
    memoryWatchMinuteStore, setWatchMinuteStore, noteLiveWatch,
    questProgress, checkQuests, resetQuestMemory,
};
