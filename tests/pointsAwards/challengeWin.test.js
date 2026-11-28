/**
 * 3Speak Points `challengewin` (services/pointsAwards/challengeWin.js): the weekly
 * Shorts challenge entry with the most unique watch time. Runs against this
 * worker's throwaway MongoDB.
 */
const testDb = require('../helpers/db');
const w = require('../../services/pointsAwards/challengeWin');

const db = testDb.use();
// 2026-W47 runs Sunday 2026-11-15 to Saturday 2026-11-21 (UTC).
const WEEK = '2026-W47';
const NOW = Date.parse('2026-11-23T12:00:00Z'); // past the end + the 24h lag
const LAUNCH = new Date('2026-11-01T00:00:00Z');
const ctx = (over = {}) => ({ db: db(), now: NOW, launch: LAUNCH, hidden: new Set(), ...over });
const at = (d, h = 12) => new Date(`2026-11-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00Z`);

const entry = (owner, over = {}) => ({
    week: WEEK, owner, permlink: `a-${owner}`, hive_author: owner, hive_permlink: `short-${owner}`,
    posted_at: at(16), checked: true, reviewed_at: at(17), reviewed_by: 'team', ...over,
});
const embed = (owner, over = {}) => ({
    owner, permlink: `a-${owner}`, hive_author: owner, hive_permlink: `short-${owner}`,
    short: true, status: 'published', duration: 60, ...over,
});
let sid = 0;
// One watch session of a 60 s Short: pct = share of the timeline seen.
const session = (owner, pct, over = {}) => {
    sid += 1;
    return {
        sid: `s${sid}`, owner, permlink: `a-${owner}`, type: 'embed', source: '3speak', videoDuration: 60,
        watchedPct: pct, contentSeconds: Math.round((pct / 100) * 60), watchedSeconds: Math.round((pct / 100) * 60),
        userAgent: 'Mozilla/5.0 (iPhone)', startedAt: at(18), updatedAt: at(18), ...over,
    };
};
const seed = async ({ entries = [], embeds = [], sessions = [] }) => {
    if (entries.length) await db().collection('shorts_challenge_entries').insertMany(entries);
    if (embeds.length) await db().collection('embed-video').insertMany(embeds);
    if (sessions.length) await db().collection('view-durations').insertMany(sessions);
};
const win = (author) => ({ id: `challengewin:${WEEK}`, user: author, kind: 'challengewin', ref: `${author}/short-${author}` });

describe('challengeWinAwards', () => {
    test('most unique watch time wins: one viewer looping 50 times does not beat 10 viewers', async () => {
        await seed({
            entries: [entry('looper'), entry('many')],
            embeds: [embed('looper'), embed('many')],
            sessions: [
                // One session that looped the 60 s Short 50 times: 3000 s played, 60 s of it unique.
                session('looper', 100, { contentSeconds: 3000, watchedSeconds: 3000 }),
                // Ten sessions that each saw half of it: 10 x 30 s.
                ...Array.from({ length: 10 }, () => session('many', 50)),
            ],
        });
        expect(await w.challengeWinAwards(ctx())).toEqual([win('many')]);
        const [first, second] = await w.challengeStandings(db(), WEEK);
        expect([first.author, first.secs, first.sessions]).toEqual(['many', 300, 10]);
        expect([second.author, second.secs, second.sessions]).toEqual(['looper', 60, 1]);
    });

    test("the creator's own sessions and crawlers do not count", async () => {
        await seed({
            entries: [entry('selfie'), entry('honest')],
            embeds: [embed('selfie'), embed('honest')],
            sessions: [
                ...Array.from({ length: 20 }, () => session('selfie', 100, { own: true })),
                ...Array.from({ length: 20 }, () => session('selfie', 100, { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' })),
                session('selfie', 50),
                session('honest', 100),
            ],
        });
        expect(await w.challengeWinAwards(ctx())).toEqual([win('honest')]);
    });

    test('only approved entries of that week, still published, by creators who may earn', async () => {
        const big = Array.from({ length: 30 }, () => 100);
        await seed({
            entries: [
                entry('rejected', { checked: false }),                    // turned down
                entry('otherweek', { week: '2026-W46' }),                 // approved, another week
                entry('gone'),                                            // Short deleted since
                entry('hidden'), entry('banned'),
                entry('winner'),
            ],
            embeds: ['rejected', 'otherweek', 'hidden', 'banned', 'winner'].map((o) => embed(o))
                .concat(embed('gone', { status: 'deleted' })),
            sessions: [
                ...['rejected', 'otherweek', 'gone', 'hidden', 'banned'].flatMap((o) => big.map((p) => session(o, p))),
                session('winner', 10),
            ],
        });
        await db().collection('contentcreators').insertOne({ username: 'banned', banned: true });
        expect(await w.challengeWinAwards(ctx({ hidden: new Set(['hidden']) }))).toEqual([win('winner')]);
    });

    test('nothing while the week runs, during the lag, or while entries wait for review', async () => {
        await seed({
            entries: [entry('amy'), entry('late', { checked: false, reviewed_at: null, reviewed_by: null })],
            embeds: [embed('amy')],
            sessions: [session('amy', 100)],
        });
        expect(await w.challengeWinAwards(ctx({ now: Date.parse('2026-11-21T20:00:00Z') }))).toEqual([]); // the week runs
        expect(await w.challengeWinAwards(ctx({ now: Date.parse('2026-11-22T10:00:00Z') }))).toEqual([]); // closed, in the lag
        expect(await w.challengeWinAwards(ctx())).toEqual([]);                                             // one entry still pending
        // Reviewed: decided.
        await db().collection('shorts_challenge_entries').updateOne({ owner: 'late' }, { $set: { reviewed_at: at(23) } });
        expect(await w.challengeWinAwards(ctx())).toEqual([win('amy')]);
    });

    test('a pending entry holds the week for PENDING_WAIT_DAYS at most', async () => {
        await seed({
            entries: [entry('amy'), entry('late', { checked: false, reviewed_at: null })],
            embeds: [embed('amy')],
            sessions: [session('amy', 100)],
        });
        const end = Date.parse('2026-11-21T23:59:59.999Z');
        const giveUp = end + (w.WIN_LAG_HOURS * 3600 + w.PENDING_WAIT_DAYS * 86400) * 1000;
        expect(await w.challengeWinAwards(ctx({ now: giveUp - 1000 }))).toEqual([]);
        expect(await w.challengeWinAwards(ctx({ now: giveUp }))).toEqual([win('amy')]);
    });

    test('a tie goes to the entry approved first', async () => {
        await seed({
            entries: [
                entry('second', { reviewed_at: at(19), posted_at: at(15) }),
                entry('first', { reviewed_at: at(18), posted_at: at(17) }),
            ],
            embeds: [embed('second'), embed('first')],
            sessions: [session('second', 100), session('first', 100)],
        });
        expect(await w.challengeWinAwards(ctx())).toEqual([win('first')]);
    });

    test('no entries, nobody approved, or no watch time at all = no award', async () => {
        expect(await w.challengeWinAwards(ctx())).toEqual([]);
        await seed({ entries: [entry('nope', { checked: false })], embeds: [embed('nope')], sessions: [session('nope', 100)] });
        expect(await w.challengeWinAwards(ctx())).toEqual([]);
        await seed({ entries: [entry('unseen')], embeds: [embed('unseen')] });
        expect(await w.challengeWinAwards(ctx())).toEqual([]);
    });

    test('weeks that ended before the launch are never paid', async () => {
        await seed({ entries: [entry('amy')], embeds: [embed('amy')], sessions: [session('amy', 100)] });
        expect(await w.challengeWinAwards(ctx({ launch: new Date('2026-11-22T00:00:00Z') }))).toEqual([]);
    });

    test('the id is stable across reruns: watching after the week changes nothing', async () => {
        await seed({
            entries: [entry('amy'), entry('bo')],
            embeds: [embed('amy'), embed('bo')],
            sessions: [session('amy', 100), session('amy', 100), session('bo', 100)],
        });
        const first = await w.challengeWinAwards(ctx());
        expect(first).toEqual([win('amy')]);
        // A week later bo's Short took off, but after the challenge week.
        await db().collection('view-durations').insertMany(Array.from({ length: 10 }, () => session('bo', 100, { startedAt: at(25) })));
        expect(await w.challengeWinAwards(ctx())).toEqual(first);
        expect(await w.challengeWinAwards(ctx({ now: Date.parse('2026-11-30T12:00:00Z') }))).toEqual(first);
    });
});

describe('the team does not win (POINTS_CHALLENGE_EXCLUDED_USERS)', () => {
    const seedTeamLead = () => seed({
        entries: [entry('tibfox'), entry('josue')],
        embeds: [embed('tibfox'), embed('josue')],
        sessions: [...Array.from({ length: 10 }, () => session('tibfox', 100)), session('josue', 100)],
    });

    test('an excluded leader is skipped before the pick: the next approved entry wins', async () => {
        await seedTeamLead();
        expect(await w.challengeWinAwards(ctx())).toEqual([win('josue')]);
        expect(await w.challengeWinAwards(ctx({ team: new Set(['tibfox', 'josue']) }))).toEqual([]);
    });

    test('env unset = the default team list; a list replaces it; set but empty = nobody', () => {
        expect([...w.challengeExcluded(undefined)]).toEqual(['mantequilla-soft', 'meno', 'tibfox', 'threespeak', 'threespeak-pro']);
        expect([...w.challengeExcluded(' Alice, @bob ,,')]).toEqual(['alice', 'bob']);
        expect(w.challengeExcluded('').size).toBe(0);
        expect(w.challengeExcluded('  ').size).toBe(0);
    });

    test('read from the env at load: unset uses the default, empty excludes nobody', async () => {
        const saved = process.env.POINTS_CHALLENGE_EXCLUDED_USERS;
        const load = (v) => {
            if (v === undefined) delete process.env.POINTS_CHALLENGE_EXCLUDED_USERS;
            else process.env.POINTS_CHALLENGE_EXCLUDED_USERS = v;
            let mod;
            jest.isolateModules(() => { mod = require('../../services/pointsAwards/challengeWin'); });
            return mod;
        };
        try {
            expect([...load(undefined).CHALLENGE_EXCLUDED]).toEqual(w.DEFAULT_EXCLUDED);
            const none = load('');
            expect(none.CHALLENGE_EXCLUDED.size).toBe(0);
            await seedTeamLead();
            expect(await none.challengeWinAwards(ctx())).toEqual([win('tibfox')]);
        } finally {
            if (saved === undefined) delete process.env.POINTS_CHALLENGE_EXCLUDED_USERS;
            else process.env.POINTS_CHALLENGE_EXCLUDED_USERS = saved;
        }
    });

    test('the existing exclusions still apply next to the team list', async () => {
        await seed({
            entries: [entry('spammer'), entry('amy')],
            embeds: [embed('spammer'), embed('amy')],
            sessions: [session('spammer', 100), session('spammer', 100), session('amy', 100)],
        });
        expect(await w.challengeWinAwards(ctx({ excluded: new Set(['spammer']) }))).toEqual([win('amy')]);
    });
});

describe('sessionSecs', () => {
    test('distinct seconds seen, never more than the Short or what was played', () => {
        expect(w.sessionSecs({ videoDuration: 60, watchedPct: 100, contentSeconds: 3000 })).toBe(60);
        expect(w.sessionSecs({ videoDuration: 60, watchedPct: 50, contentSeconds: 30 })).toBe(30);
        expect(w.sessionSecs({ videoDuration: 60, watchedPct: 50, contentSeconds: 20 })).toBe(20);
        expect(w.sessionSecs({ watchedPct: 25, contentSeconds: 15 }, 60)).toBe(15);  // duration from the embed
        expect(w.sessionSecs({ videoDuration: 60, contentSeconds: 90 })).toBe(60);    // no pct: played, capped
        expect(w.sessionSecs({ watchedPct: 100, contentSeconds: 30 })).toBe(0);       // no duration known
    });
});
