/**
 * challengewin: the winner of a weekly Shorts challenge (owner 2026-11-28: "the
 * users who are approved in the weekly shorts challenge and have the most unique
 * watch time", 100 points in services/points/awards.js).
 *
 *   id    challengewin:<week>          one per week ('2026-W48'), so it pays once
 *   user  the Hive author of the winning entry
 *   ref   <author>/<hive permlink>
 *
 * Candidates: the week's APPROVED entries (shorts_challenge_entries, checked:
 * true) whose Short is still published on Hive, without hidden, leaderboard
 * excluded or banned creators, and without the team (POINTS_CHALLENGE_EXCLUDED_USERS,
 * a comma list for this award only; unset = DEFAULT_EXCLUDED, set but empty =
 * nobody). They are skipped before the pick, so the next entry wins. Nobody
 * approved, or no approved entry watched at all, = no award.
 *
 * Unique watch time, from `view-durations` (the player's durable watch log, one
 * row per watch session): every session that STARTED inside the challenge week
 * (Sunday 00:00 to Saturday 23:59:59 UTC, the challenge's own window, so the
 * result is fixed once the week is over) adds the seconds of the Short it really
 * saw: watchedPct (distinct timeline slices, so replays and loops do not count
 * twice) x videoDuration, never more than the Short's length. That log is
 * anonymous on purpose: since the GDPR sweep of 2026-07 its only viewer key is
 * `sid`, one random id per watch session, so a "distinct viewer" here is a
 * distinct session. A viewer looping a Short 50 times inside one session counts
 * once; a reload is a new session. Left out: crawler user agents and rows marked
 * `own: true` (the creator watching their own Short, once the player stamps it).
 * 🚨 Nothing here reads or keeps a viewer's name: the totals are per entry, in
 * memory, and nothing per viewer is written anywhere.
 *
 * Tie: the entry approved first (reviewed_at) wins, then the one posted first.
 *
 * When: a week is decided WIN_LAG_HOURS after it ended (late sessions and the
 * team's review), and while entries of it are still waiting for review it waits
 * up to PENDING_WAIT_DAYS more. Only weeks that end after the launch
 * (POINTS_AWARDS_SINCE), like the monthly ranks, and the last WEEKS_BACK weeks.
 */

const { weekIdOf, weekStart, weekEnd, ENTRIES } = require('../../utils/shortsChallenge');
const { isCrawlerUa } = require('../../utils/crawlerUa');
const { postKey, HOUR_MS, DAY_MS } = require('./common');

const WATCH_LOG = process.env.WATCH_LOG_COLLECTION || 'view-durations';
const WIN_LAG_HOURS = Math.max(0, parseFloat(process.env.POINTS_CHALLENGE_WIN_LAG_HOURS) || 24);
const PENDING_WAIT_DAYS = 7;
const WEEKS_BACK = 6;
// The team does not win its own challenge (owner 2026-11-28). Not
// LEADERBOARD_EXCLUDED_USERS: that would hide them from the leaderboards too.
const DEFAULT_EXCLUDED = ['mantequilla-soft', 'meno', 'tibfox', 'threespeak', 'threespeak-pro'];

/** The accounts this award skips: the env list when set (empty = none), else the default. */
function challengeExcluded(raw = process.env.POINTS_CHALLENGE_EXCLUDED_USERS) {
    if (raw === undefined) return new Set(DEFAULT_EXCLUDED);
    return new Set(String(raw).split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean));
}
const CHALLENGE_EXCLUDED = challengeExcluded();

const time = (v) => (v ? new Date(v).getTime() : Infinity);

/** Seconds of the Short one watch session really saw. */
function sessionSecs(r, fallbackDuration) {
    const duration = Number(r.videoDuration) || Number(fallbackDuration) || 0;
    const pct = Number(r.watchedPct);
    const content = Number(r.contentSeconds ?? r.watchedSeconds) || 0;
    if (duration > 0 && Number.isFinite(pct)) return Math.min(duration, Math.max(0, (pct / 100) * duration), content || duration);
    return duration > 0 ? Math.min(duration, content) : 0;
}

/**
 * Every approved, still published entry of a week with its unique watch time,
 * best first (the order that decides the winner).
 */
async function challengeStandings(db, week, { excluded = new Set() } = {}) {
    const start = weekStart(week);
    const end = weekEnd(week);
    if (!start) return [];
    const entries = await db.collection(ENTRIES)
        .find({ week, checked: true }, { projection: { _id: 0, owner: 1, permlink: 1, hive_author: 1, hive_permlink: 1, reviewed_at: 1, posted_at: 1 } })
        .toArray();
    if (!entries.length) return [];
    const embeds = await db.collection('embed-video')
        .find({ $or: entries.map((e) => ({ owner: e.owner, permlink: e.permlink })) },
            { projection: { _id: 0, owner: 1, permlink: 1, status: 1, duration: 1, hive_author: 1, hive_permlink: 1 } })
        .toArray();
    const byAsset = new Map(embeds.map((v) => [`${v.owner}/${v.permlink}`, v]));
    const candidates = [];
    for (const e of entries) {
        const v = byAsset.get(`${e.owner}/${e.permlink}`);
        if (!v || v.status !== 'published') continue;
        const author = e.hive_author || v.hive_author;
        const post = postKey(author, e.hive_permlink || v.hive_permlink);
        if (!post || excluded.has(author) || excluded.has(e.owner)) continue;
        candidates.push({ ...e, author, post, duration: Number(v.duration) || 0, secs: 0, sessions: 0 });
    }
    if (!candidates.length) return [];
    const banned = new Set(await db.collection('contentcreators')
        .distinct('username', { username: { $in: [...new Set(candidates.map((c) => c.author))] }, banned: true }));
    const eligible = candidates.filter((c) => !banned.has(c.author));
    if (!eligible.length) return [];

    const byKey = new Map(eligible.map((c) => [`${c.owner}/${c.permlink}`, c]));
    const rows = await db.collection(WATCH_LOG)
        .find({ $or: eligible.map((c) => ({ owner: c.owner, permlink: c.permlink })), startedAt: { $gte: start, $lte: end } },
            { projection: { _id: 0, owner: 1, permlink: 1, watchedPct: 1, videoDuration: 1, contentSeconds: 1, watchedSeconds: 1, userAgent: 1, own: 1 } })
        .toArray();
    for (const r of rows) {
        const c = byKey.get(`${r.owner}/${r.permlink}`);
        if (!c || r.own === true || isCrawlerUa(r.userAgent)) continue;
        const secs = sessionSecs(r, c.duration);
        if (!(secs > 0)) continue;
        c.secs += secs;
        c.sessions += 1;
    }
    for (const c of eligible) c.secs = Math.round(c.secs);
    return eligible.sort((a, b) => b.secs - a.secs
        || time(a.reviewed_at) - time(b.reviewed_at)
        || time(a.posted_at) - time(b.posted_at)
        || (a.post < b.post ? -1 : 1));
}

/** Whether a week may be decided now: over, settled, and after the launch. */
async function weekDecidable(db, week, now, launch) {
    const end = weekEnd(week);
    if (!end || end.getTime() <= new Date(launch).getTime()) return false;
    const settled = end.getTime() + WIN_LAG_HOURS * HOUR_MS;
    if (now < settled) return false;
    if (now >= settled + PENDING_WAIT_DAYS * DAY_MS) return true;
    return !(await db.collection(ENTRIES).countDocuments({ week, checked: { $ne: true }, reviewed_at: null }, { limit: 1 }));
}

/** The winner of every decided week of the last few. */
async function challengeWinAwards({ db, now, launch, hidden = new Set(), excluded, team = CHALLENGE_EXCLUDED }) {
    const skip = new Set([...(excluded || hidden), ...team]);
    const weeks = [];
    for (let i = 1; i <= WEEKS_BACK + 1; i += 1) weeks.push(weekIdOf(new Date(now - i * 7 * DAY_MS)));
    const out = [];
    for (const week of [...new Set(weeks)]) {
        if (!(await weekDecidable(db, week, now, launch))) continue;
        const [best] = await challengeStandings(db, week, { excluded: skip });
        if (!best || best.secs <= 0) continue;
        out.push({ id: `challengewin:${week}`, user: best.author, kind: 'challengewin', ref: best.post });
    }
    return out;
}

module.exports = {
    challengeWinAwards, challengeStandings, weekDecidable, sessionSecs, challengeExcluded,
    WIN_LAG_HOURS, PENDING_WAIT_DAYS, DEFAULT_EXCLUDED, CHALLENGE_EXCLUDED,
};
