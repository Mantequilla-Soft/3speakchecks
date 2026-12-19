/**
 * 3Speak Points awards (services/points/awards.js), ported from the hangouts
 * server's test/lib/pointsAwards.test.ts: every kind, its ids, amounts and
 * limits, the daily login with streak, week5 and anniversary, scheduled starts
 * and double points. The core store is a stand-in (tests/points/fakeCore.js);
 * the award store is the memory one here and the Mongo one at the end.
 */
jest.mock('../../services/points/points', () => require('./fakeCore').points);
jest.mock('../../services/points/ledger', () => require('./fakeCore').ledger);
jest.mock('../../utils/hive', () => ({ hiveRpcCall: jest.fn() }));

const fake = require('./fakeCore');
const awards = require('../../services/points/awards');
const { doubleState, pointsMultiplier } = require('../../services/points/events');
const testDb = require('../helpers/db');

const {
    EXTERNAL_KINDS, LOGIN_POINTS, RANK_POINTS, REMIX_PER_DAY, REMIX_POINTS, awardDailyLogin, awardPoints, awardScheduledStart,
    awardsConfig, isoWeek, memoryAwardStore, setAccountCreatedLookup, setAwardBanCheck, setAwardStore,
} = awards;
const { POINTS_START } = fake;

let created;
let lookups;
const balance = (u) => fake.points.pointsBalance(u);
const rows = () => fake.state.rows;

beforeEach(() => {
    fake.reset();
    setAwardStore(memoryAwardStore());
    setAwardBanCheck(async () => false);
    created = null;
    lookups = 0;
    setAccountCreatedLookup(async () => { lookups += 1; return created; });
    // No freezes unless a test sets some (and the shop module is not loaded).
    awards.setStreakFreezes(async () => []);
    delete process.env.POINTS_DOUBLE_WEEKENDS;
    delete process.env.POINTS_DOUBLE_WINDOWS;
});
afterAll(() => {
    setAwardStore(null);
    setAwardBanCheck(null);
    setAccountCreatedLookup(null);
});

// Thursday 2026-11-26, 12:00 UTC.
const day = Date.UTC(2026, 10, 26, 12);
const D = 24 * 3600000;
const dayStr = (at) => new Date(at).toISOString().slice(0, 10);

/** Each outcome as 'ok:<points>' or its reason. */
async function pay(items, at = day, external = false) {
    return (await awardPoints(items, at, { external })).map((o) => (o.awarded ? `ok:${o.points}` : o.reason));
}

describe('daily login', () => {
    test('one point per UTC day, logged with no ref', async () => {
        expect(await awardDailyLogin('Alice', day)).toBe(true);
        expect(await awardDailyLogin('alice', day + 3600000)).toBe(false);
        expect(await awardDailyLogin('alice', day + D)).toBe(true);
        expect(await balance('alice')).toBe(POINTS_START + 2 * LOGIN_POINTS);
        expect(rows()[0]).toMatchObject({ user: 'alice', delta: 1, kind: 'login' });
        expect(rows()[0].ref).toBeUndefined();
    });

    test('not for guests or the OBS ingress', async () => {
        expect(await awardDailyLogin('guest-abc123', day)).toBe(false);
        expect(await awardDailyLogin('obs-ingress-x', day)).toBe(false);
    });

    test('a login id must name its own account', async () => {
        expect(await pay([{ id: 'login:bob:2026-11-26', user: 'alice', kind: 'login' }])).toEqual(['invalid']);
    });
});

describe('streak', () => {
    const loginDays = async (from, n) => { for (let i = 0; i < n; i += 1) await awardDailyLogin('alice', from + i * D); };
    const streaks = () => rows().filter((r) => r.kind === 'streak').map((r) => `${r.ref}:${r.delta}`);

    test('20 points on day 7 of a run, once per run', async () => {
        await loginDays(day, 6);
        expect(streaks()).toEqual([]);
        await loginDays(day + 6 * D, 3);
        expect(streaks()).toEqual(['7:20']);
    });

    test('100 more on day 30', async () => {
        await loginDays(day, 31);
        expect(streaks()).toEqual(['7:20', '30:100']);
    });

    test('a broken run starts over', async () => {
        await loginDays(day, 5);
        // Day 6 missed: days 7 to 12 are a run of 6.
        await loginDays(day + 6 * D, 6);
        expect(streaks()).toEqual([]);
        await loginDays(day + 12 * D, 1);
        expect(streaks()).toEqual(['7:20']);
    });

    test('the id carries the run start, so a resend pays nothing', async () => {
        await loginDays(day, 7);
        expect(await pay([{ id: `streak:alice:${dayStr(day)}:7`, user: 'alice', kind: 'streak' }], day + 7 * D)).toEqual(['already']);
    });

    test('loginStreak: the run up to today, or up to yesterday before today\'s sign-in; frozen days count', async () => {
        await loginDays(day, 3);
        expect(await awards.loginStreak('alice', day + 2 * D)).toEqual({ run: 3, today: true });
        expect(await awards.loginStreak('alice', day + 3 * D)).toEqual({ run: 3, today: false });
        expect(await awards.loginStreak('alice', day + 4 * D)).toEqual({ run: 0, today: false });
        awards.setStreakFreezes(async () => [dayStr(day + 3 * D)]);
        try {
            expect(await awards.loginStreak('alice', day + 4 * D)).toEqual({ run: 4, today: false });
        } finally {
            awards.setStreakFreezes(async () => []);
        }
    });

    test('a frozen day keeps the run going for the day-7 award', async () => {
        awards.setStreakFreezes(async () => [dayStr(day + 3 * D)]);
        try {
            await loginDays(day, 3);
            await loginDays(day + 4 * D, 3);
            expect(streaks()).toEqual(['7:20']);
        } finally {
            awards.setStreakFreezes(async () => []);
        }
    });
});

describe('week5', () => {
    // 2026-11-23 is a Monday.
    const monday = Date.UTC(2026, 10, 23, 9);

    test('25 points on the 5th sign-in day of an ISO week', async () => {
        for (const d of [0, 1, 3, 4]) await awardDailyLogin('alice', monday + d * D);
        expect(rows().some((r) => r.kind === 'week5')).toBe(false);
        await awardDailyLogin('alice', monday + 6 * D);
        expect(rows().filter((r) => r.kind === 'week5').map((r) => r.delta)).toEqual([25]);
    });

    test('five days across two weeks are not five in one', async () => {
        // Friday to Tuesday.
        for (let d = 4; d <= 8; d += 1) await awardDailyLogin('alice', monday + d * D);
        expect(rows().some((r) => r.kind === 'week5')).toBe(false);
    });

    test('ISO weeks at the year end', () => {
        expect(isoWeek(Date.UTC(2026, 10, 26))).toBe('2026-W48');
        expect(isoWeek(Date.UTC(2026, 11, 31))).toBe('2026-W53');
        expect(isoWeek(Date.UTC(2027, 0, 3))).toBe('2026-W53');
        expect(isoWeek(Date.UTC(2027, 0, 4))).toBe('2027-W01');
    });
});

describe('anniversary', () => {
    test('on or after the day, once a year, with the years as ref', async () => {
        created = Date.UTC(2020, 11, 1, 8);
        await awardDailyLogin('alice', day);
        expect(rows().some((r) => r.kind === 'anniv')).toBe(false);
        await awardDailyLogin('alice', Date.UTC(2026, 11, 3, 10));
        expect(rows().filter((r) => r.kind === 'anniv').map((r) => `${r.ref}:${r.delta}`)).toEqual(['6:100']);
        const asked = lookups;
        await awardDailyLogin('alice', Date.UTC(2026, 11, 4, 10));
        // Paid this year: Hive is not asked again.
        expect(lookups).toBe(asked);
        expect(rows().filter((r) => r.kind === 'anniv')).toHaveLength(1);
    });

    test('nothing in the first year, nothing when Hive does not know', async () => {
        created = Date.UTC(2026, 0, 10);
        await awardDailyLogin('alice', day);
        created = null;
        await awardDailyLogin('alice', day + D);
        expect(rows().some((r) => r.kind === 'anniv')).toBe(false);
    });

    test('the default lookup asks Hive (condenser get_accounts) and reads the UTC creation time', async () => {
        const { hiveRpcCall } = require('../../utils/hive');
        setAccountCreatedLookup(null);
        hiveRpcCall.mockResolvedValueOnce([{ name: 'alice', created: '2020-12-01T08:00:00' }]);
        await awardDailyLogin('alice', Date.UTC(2026, 11, 3, 10));
        expect(hiveRpcCall).toHaveBeenCalledWith('condenser_api.get_accounts', [['alice']]);
        expect(rows().filter((r) => r.kind === 'anniv').map((r) => r.ref)).toEqual(['6']);
        // No account, or no answer: no anniversary, and the login still pays.
        hiveRpcCall.mockResolvedValueOnce([]);
        expect(await awardDailyLogin('bob', Date.UTC(2026, 11, 3, 10))).toBe(true);
        hiveRpcCall.mockRejectedValueOnce(new Error('down'));
        expect(await awardDailyLogin('carol', Date.UTC(2026, 11, 3, 10))).toBe(true);
        expect(rows().filter((r) => r.kind === 'anniv')).toHaveLength(1);
    });
});

describe('leaderboard #1', () => {
    test('100 points per board and month, once', async () => {
        const [a, b, c] = await awardPoints([
            { id: 'rank:2026-11:video_uploads', user: 'alice', kind: 'rank' },
            { id: 'rank:2026-11:video_uploads', user: 'alice', kind: 'rank' },
            { id: 'rank:2026-11:streams', user: 'alice', kind: 'rank' },
        ], day);
        expect(a).toEqual({ id: 'rank:2026-11:video_uploads', awarded: true, points: RANK_POINTS });
        expect(b).toMatchObject({ awarded: false, reason: 'already' });
        expect(c).toMatchObject({ awarded: true });
        expect(await balance('alice')).toBe(POINTS_START + 2 * RANK_POINTS);
        expect(rows()[0]).toMatchObject({ kind: 'rank', ref: '2026-11:video_uploads' });
    });

    test('refuses ids that are not a month and a board, unknown kinds and junk', async () => {
        const out = await awardPoints([
            { id: 'rank:2026-13:streams', user: 'alice', kind: 'rank' },
            { id: 'rank:whenever', user: 'alice', kind: 'rank' },
            { id: 'login:alice:2026-11-26', user: 'alice', kind: 'bonus' },
            { id: 'x', user: 'alice', kind: 'toString' },
            null,
        ], day);
        expect(out.map((o) => !o.awarded && o.reason)).toEqual(['invalid', 'invalid', 'invalid', 'invalid', 'invalid']);
        expect(rows()).toHaveLength(0);
    });

    test('a guest or a non-account is `account`', async () => {
        expect(await pay([{ id: 'rank:2026-11:streams', user: 'guest-1234', kind: 'rank' }])).toEqual(['account']);
    });
});

describe('remix and reaction', () => {
    const remix = (n, ref = `bob/source-${n}`, user = 'alice') => ({ id: `remix:${user}/my-remix-${n}`, user, kind: 'remix', ref });

    test('to the maker, once per source post, at most REMIX_PER_DAY a day', async () => {
        const out = await awardPoints([remix(1), remix(2, 'bob/source-1'), remix(3), remix(4), remix(5)], day);
        expect(out.map((o) => (o.awarded ? 'ok' : o.reason))).toEqual(['ok', 'already', 'ok', 'ok', 'limit']);
        expect(await balance('alice')).toBe(POINTS_START + REMIX_PER_DAY * REMIX_POINTS);
        // The next UTC day: room again.
        expect((await awardPoints([remix(5)], day + D))[0].awarded).toBe(true);
    });

    test('not for remixing your own post; the source must be a post', async () => {
        const out = await awardPoints([remix(1, 'alice/own-video'), remix(2, 'not a post')], day);
        expect(out.map((o) => !o.awarded && o.reason)).toEqual(['own', 'invalid']);
    });
});

describe('the checker kinds', () => {
    test('each pays its amount once', async () => {
        const items = [
            { id: 'first5:alice:2026-11-25', user: 'alice', kind: 'first5' },
            { id: 'premiere:alice:bob/launch', user: 'alice', kind: 'premiere' },
            { id: 'playlist:alice:64b7f0c2a1b2c3d4e5f60718', user: 'alice', kind: 'playlist' },
            { id: 'first:alice:video', user: 'alice', kind: 'first' },
            { id: 'reach:alice/my-video', user: 'alice', kind: 'reach' },
            { id: 'storystreak:alice:2026-11-26', user: 'alice', kind: 'storystreak' },
            { id: 'challenge:2026-W48:alice/my-short', user: 'alice', kind: 'challenge' },
            { id: 'community:alice:hive-181335', user: 'alice', kind: 'community' },
            { id: 'reply:alice/re-bob-my-video-20261126', user: 'alice', kind: 'reply', ref: 'bob' },
            { id: 'remixed:bob/remix-of-yours', user: 'alice', kind: 'remixed', ref: 'alice/my-video' },
            { id: 'premheld:64b7f0c2a1b2c3d4e5f60718', user: 'alice', kind: 'premheld' },
        ];
        expect(await pay(items)).toEqual(['ok:10', 'ok:25', 'ok:20', 'ok:500', 'ok:100', 'ok:50', 'ok:200', 'ok:10', 'ok:5', 'ok:50', 'ok:50']);
        expect(await pay(items)).toEqual(items.map(() => 'already'));
        expect(rows().find((r) => r.kind === 'premiere').ref).toBe('bob/launch');
        expect(rows().find((r) => r.kind === 'reach').ref).toBe('alice/my-video');
        expect(rows().find((r) => r.kind === 'remixed').ref).toBe('alice/my-video');
    });

    test('upload: 50 for a video, 25 for a Short, to its author only, the type from the id; ref = the post', async () => {
        expect(await pay([
            { id: 'upload:video:alice/my-video', user: 'alice', kind: 'upload', ref: 'alice/my-video' },
            { id: 'upload:short:alice/my-short', user: 'alice', kind: 'upload', ref: 'alice/my-short' },
            { id: 'upload:video:bob/his-video', user: 'alice', kind: 'upload' },
            { id: 'upload:story:alice/a-story', user: 'alice', kind: 'upload' },
        ])).toEqual(['ok:50', 'ok:25', 'invalid', 'invalid']);
        expect(await pay([{ id: 'upload:video:alice/my-video', user: 'alice', kind: 'upload' }])).toEqual(['already']);
        expect(rows().find((r) => r.kind === 'upload').ref).toBe('alice/my-video');
    });

    test('challengewin: 100 to the week\'s winner, once per week id; ties by post; ref = the post', async () => {
        expect(await pay([
            { id: 'challengewin:2026-W48', user: 'alice', kind: 'challengewin', ref: 'alice/my-short' },
            { id: 'challengewin:2026-W48', user: 'bob', kind: 'challengewin', ref: 'bob/other-short' },
            { id: 'challengewin:2026-W48:bob/tied-short', user: 'bob', kind: 'challengewin' },
            { id: 'challengewin:2026-W48:bob/tied-short', user: 'bob', kind: 'challengewin' },
        ])).toEqual(['ok:100', 'already', 'ok:100', 'already']);
        expect(rows().filter((r) => r.kind === 'challengewin').map((r) => `${r.user}:${r.ref}`))
            .toEqual(['alice:alice/my-short', 'bob:bob/tied-short']);
        // The entry must be the winner's own, and the first form needs the post.
        expect(await pay([
            { id: 'challengewin:2026-W49', user: 'alice', kind: 'challengewin', ref: 'bob/short' },
            { id: 'challengewin:2026-W49', user: 'alice', kind: 'challengewin' },
            { id: 'challengewin:2026-W49:bob/short', user: 'alice', kind: 'challengewin' },
            { id: 'challengewin:2026-49', user: 'alice', kind: 'challengewin', ref: 'alice/x' },
        ])).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
        expect(awardsConfig().challengewin).toBe(100);
        expect(EXTERNAL_KINDS).toContain('challengewin');
    });

    test('vodtime and listen: 2 a minute, at most 120 a day; units are needed', async () => {
        expect(await pay([
            { id: 'vodtime:alice:2026-11-25', user: 'alice', kind: 'vodtime', units: 30 },
            { id: 'listen:alice:2026-11-25', user: 'alice', kind: 'listen', units: 100 },
            { id: 'vodtime:alice:2026-11-24', user: 'alice', kind: 'vodtime', units: 0 },
            { id: 'listen:alice:2026-11-24', user: 'alice', kind: 'listen' },
            { id: 'listen:alice:2026-11-23', user: 'alice', kind: 'listen', units: 2.5 },
        ])).toEqual(['ok:60', 'ok:120', 'invalid', 'invalid', 'invalid']);
    });

    test('tip: 100 plus 100 per HBD (units in milli-HBD), at most 2,000, not to yourself', async () => {
        expect(await pay([
            { id: 'tip:lnd-abc123', user: 'alice', kind: 'tip', ref: 'bob', units: 2500 },
            { id: `tip:${'ab'.repeat(20)}`, user: 'alice', kind: 'tip', ref: 'carol', units: 50000 },
            { id: 'tip:lnd-own123', user: 'alice', kind: 'tip', ref: 'alice', units: 1000 },
            { id: 'tip:lnd-zero12', user: 'alice', kind: 'tip', ref: 'dave', units: 0 },
        ])).toEqual(['ok:350', 'ok:2000', 'own', 'invalid']);
    });

    test('tip: one a day per creator tipped, ten a day in all; the next UTC day pays again', async () => {
        expect(await pay([
            { id: 'tip:lnd-first1', user: 'alice', kind: 'tip', ref: 'bob', units: 1000 },
            { id: 'tip:lnd-second', user: 'alice', kind: 'tip', ref: 'bob', units: 1000 },
            // Another tipper to the same creator is their own day.
            { id: 'tip:lnd-other1', user: 'carol', kind: 'tip', ref: 'bob', units: 1000 },
        ])).toEqual(['ok:200', 'limit', 'ok:200']);
        // Next UTC day: alice -> bob pays once more.
        expect(await pay([{ id: 'tip:lnd-second', user: 'alice', kind: 'tip', ref: 'bob', units: 1000 }], day + D)).toEqual(['ok:200']);
        // Ten different creators a day, the 11th is over the day's limit.
        const many = Array.from({ length: 11 }, (_, i) => ({ id: `tip:lnd-many${String(i).padStart(2, '0')}`, user: 'dave', kind: 'tip', ref: `creator${i}`, units: 1000 }));
        expect((await pay(many)).slice(-2)).toEqual(['ok:200', 'limit']);
    });

    test('remixed: at most five a day per original creator', async () => {
        const remixes = Array.from({ length: 6 }, (_, i) => ({ id: `remixed:bob/remix-${i}`, user: 'alice', kind: 'remixed', ref: `alice/video-${i}` }));
        expect(await pay(remixes)).toEqual(['ok:50', 'ok:50', 'ok:50', 'ok:50', 'ok:50', 'limit']);
        expect(await pay([remixes[5]], day + D)).toEqual(['ok:50']);
    });

    test('followers and referral pay by milestone and side', async () => {
        expect(await pay([
            { id: 'followers:alice:10', user: 'alice', kind: 'followers' },
            { id: 'followers:alice:100', user: 'alice', kind: 'followers' },
            { id: 'followers:alice:1000', user: 'alice', kind: 'followers' },
            { id: 'followers:alice:50', user: 'alice', kind: 'followers' },
            { id: 'referral:newbie', user: 'alice', kind: 'referral' },
            { id: 'invited:newbie', user: 'newbie', kind: 'referral', ref: 'alice' },
            { id: 'referral:alice', user: 'alice', kind: 'referral' },
            { id: 'invited:other', user: 'other', kind: 'referral', ref: 'other' },
            { id: 'invited:third', user: 'third', kind: 'referral' },
        ])).toEqual(['ok:100', 'ok:500', 'ok:2000', 'invalid', 'ok:1000', 'ok:250', 'own', 'own', 'invalid']);
        // The invitee's row is its own kind, so the wallet can tell the two sides apart.
        expect(rows().filter((r) => r.kind === 'referral').map((r) => `${r.user}:${r.ref}`)).toEqual(['alice:newbie']);
        expect(rows().filter((r) => r.kind === 'invited').map((r) => `${r.user}:${r.ref}`)).toEqual(['newbie:alice']);
    });

    test('nothing for your own content', async () => {
        expect(await pay([
            { id: 'finish:alice:alice/mine', user: 'alice', kind: 'finish' },
            { id: 'premiere:alice:alice/mine', user: 'alice', kind: 'premiere' },
            { id: 'tag:alice:alice/mine:music', user: 'alice', kind: 'tag' },
            { id: 'reply:alice/re-mine', user: 'alice', kind: 'reply', ref: 'alice' },
            { id: 'remixed:alice/self-remix', user: 'alice', kind: 'remixed', ref: 'alice/my-video' },
        ])).toEqual(['own', 'own', 'own', 'own', 'own']);
    });

    test('ids must name the account they pay', async () => {
        expect(await pay([
            { id: 'finish:bob:carol/video', user: 'alice', kind: 'finish' },
            { id: 'reach:bob/video', user: 'alice', kind: 'reach' },
            { id: 'challenge:2026-W48:bob/short', user: 'alice', kind: 'challenge' },
            { id: 'remixed:bob/remix', user: 'alice', kind: 'remixed', ref: 'carol/source' },
            { id: 'premiere:bob:carol/launch', user: 'alice', kind: 'premiere' },
            { id: 'playlist:bob:list1', user: 'alice', kind: 'playlist' },
            { id: 'first:bob:video', user: 'alice', kind: 'first' },
            { id: 'storystreak:bob:2026-11-26', user: 'alice', kind: 'storystreak' },
            { id: 'community:bob:hive-1', user: 'alice', kind: 'community' },
            { id: 'followers:bob:10', user: 'alice', kind: 'followers' },
            { id: 'first5:bob:2026-11-26', user: 'alice', kind: 'first5' },
            { id: 'tag:bob:carol/v:music', user: 'alice', kind: 'tag' },
            { id: 'reply:bob/re-x', user: 'alice', kind: 'reply', ref: 'carol' },
            { id: 'tip:lnd-abcdef', user: 'alice', kind: 'tip', ref: 'not an account', units: 100 },
        ])).toEqual(Array(14).fill('invalid'));
    });

    test('daily and lifetime caps', async () => {
        const finishes = Array.from({ length: 11 }, (_, i) => ({ id: `finish:alice:bob/v${i}`, user: 'alice', kind: 'finish' }));
        expect((await pay(finishes)).slice(-2)).toEqual(['ok:5', 'limit']);
        const tags = Array.from({ length: 21 }, (_, i) => ({ id: `tag:alice:bob/v${i}:music`, user: 'alice', kind: 'tag' }));
        expect((await pay(tags)).slice(-2)).toEqual(['ok:1', 'limit']);
        const lists = Array.from({ length: 4 }, (_, i) => ({ id: `playlist:alice:list${i}`, user: 'alice', kind: 'playlist' }));
        expect(await pay(lists)).toEqual(['ok:20', 'ok:20', 'ok:20', 'limit']);
        const replies = Array.from({ length: 11 }, (_, i) => ({ id: `reply:alice/re-${i}`, user: 'alice', kind: 'reply', ref: 'bob' }));
        expect((await pay(replies)).slice(-2)).toEqual(['ok:5', 'limit']);
        // Communities: 5 ever, whatever the day.
        const comms = (from) => Array.from({ length: 3 }, (_, i) => ({ id: `community:alice:hive-${from + i}`, user: 'alice', kind: 'community' }));
        expect(await pay(comms(100))).toEqual(['ok:10', 'ok:10', 'ok:10']);
        expect(await pay(comms(200), day + 3 * D)).toEqual(['ok:10', 'ok:10', 'limit']);
        // A resent award at the cap is "already", not "limit" (the cap counts it).
        expect(await pay([tags[0], comms(100)[0]], day + 3 * D)).toEqual(['already', 'already']);
        expect(await pay([tags[19]])).toEqual(['already']);
    });

    test('from outside: not the live room\'s kinds, nor a first stream', async () => {
        expect(await pay([
            { id: 'pwa:alice', user: 'alice', kind: 'pwa' },
            { id: 'quest:finish3:2026-W48:alice', user: 'alice', kind: 'quest', ref: 'finish3' },
            { id: 'first:alice:stream', user: 'alice', kind: 'first' },
            { id: 'first:alice:podcast', user: 'alice', kind: 'first' },
        ], day, true)).toEqual(['invalid', 'invalid', 'invalid', 'ok:500']);
        expect(EXTERNAL_KINDS).toContain('vodtime');
        expect(EXTERNAL_KINDS).not.toContain('login');
        expect(EXTERNAL_KINDS).not.toContain('collab');
    });

    test('the live room\'s award kinds: what happens in a room, nothing the site or the finders pay', () => {
        expect(awards.LIVE_AWARD_KINDS).toEqual(['first', 'collab', 'premheld', 'clip', 'pollvote', 'raided', 'peak10', 'party']);
    });

    test('banned accounts earn nothing; a failing ban check does not block', async () => {
        setAwardBanCheck(async (u) => u === 'spammer');
        expect(await pay([{ id: 'first5:spammer:2026-11-25', user: 'spammer', kind: 'first5' }])).toEqual(['banned']);
        expect(await balance('spammer')).toBe(POINTS_START);
        setAwardBanCheck(async () => { throw new Error('mongo down'); });
        expect(await pay([{ id: 'first5:fine:2026-11-25', user: 'fine', kind: 'first5' }])).toEqual(['ok:10']);
    });

    test('a store that cannot pay frees the id, so the next send pays', async () => {
        fake.state.failApply = true;
        const item = { id: 'first5:alice:2026-11-25', user: 'alice', kind: 'first5' };
        expect(await pay([item])).toEqual(['error']);
        fake.state.failApply = false;
        expect(await pay([item])).toEqual(['ok:10']);
    });

    test('a lost race on insert is `already`', async () => {
        const mem = memoryAwardStore();
        setAwardStore({ ...mem, insert: async () => false });
        expect(await pay([{ id: 'first5:alice:2026-11-25', user: 'alice', kind: 'first5' }])).toEqual(['already']);
        expect(rows()).toHaveLength(0);
    });
});

describe('the live room\'s kinds', () => {
    test('collab: both hosts of a sorted pair, the other as ref', async () => {
        expect(await pay([
            { id: 'collab:2026-11-26:alice+bob:alice', user: 'alice', kind: 'collab' },
            { id: 'collab:2026-11-26:alice+bob:bob', user: 'bob', kind: 'collab' },
            { id: 'collab:2026-11-26:bob+alice:bob', user: 'bob', kind: 'collab' },
            { id: 'collab:2026-11-26:alice+bob:carol', user: 'carol', kind: 'collab' },
        ])).toEqual(['ok:100', 'ok:100', 'invalid', 'invalid']);
        expect(rows().map((r) => `${r.user}:${r.ref}`)).toEqual(['alice:bob', 'bob:alice']);
    });

    test('raided, clip and pollvote: not your own, with their caps', async () => {
        expect(await pay([
            { id: 'raided:a1b2c3d4e5', user: 'alice', kind: 'raided', ref: 'bob' },
            { id: 'raided:a1b2c3d4e6', user: 'alice', kind: 'raided', ref: 'alice' },
            { id: 'clip:aaaaaaaaaaaa', user: 'alice', kind: 'clip', ref: 'alice' },
            { id: 'clip:aaaaaaaaaaab', user: 'alice', kind: 'clip' },
            { id: 'raided:a1b2c3d4e7', user: 'alice', kind: 'raided' },
            { id: 'pollvote:room-1:alice', user: 'alice', kind: 'pollvote', ref: 'Not A Room!' },
        ])).toEqual(['ok:100', 'own', 'own', 'invalid', 'invalid', 'invalid']);
        const clips = Array.from({ length: 6 }, (_, i) => ({ id: `clip:${'ab'.repeat(8)}${i}`, user: 'alice', kind: 'clip', ref: 'bob' }));
        expect((await pay(clips)).slice(-2)).toEqual(['ok:10', 'limit']);
        const votes = Array.from({ length: 6 }, (_, i) => ({ id: `pollvote:bob-r${i}-abcd1234:alice`, user: 'alice', kind: 'pollvote', ref: `bob-r${i}` }));
        expect((await pay(votes)).slice(-2)).toEqual(['ok:5', 'limit']);
    });

    test('peak10, party, pwa and first stream, once each', async () => {
        const items = [
            { id: 'peak10:alice', user: 'alice', kind: 'peak10' },
            { id: 'party:alice-abc1234:2026-11-26', user: 'alice', kind: 'party' },
            { id: 'pwa:alice', user: 'alice', kind: 'pwa' },
            { id: 'first:alice:stream', user: 'alice', kind: 'first' },
        ];
        expect(await pay(items)).toEqual(['ok:200', 'ok:200', 'ok:50', 'ok:500']);
        expect(await pay(items, day + 30 * D)).toEqual(['already', 'already', 'already', 'already']);
        expect(rows().find((r) => r.kind === 'party').ref).toBe('alice-abc1234');
    });

    test('week5, anniv and quest ids must name their account; anniv needs the years', async () => {
        expect(await pay([
            { id: 'week5:bob:2026-W48', user: 'alice', kind: 'week5' },
            { id: 'anniv:alice:2026', user: 'alice', kind: 'anniv' },
            { id: 'anniv:alice:2026', user: 'alice', kind: 'anniv', ref: '0' },
            { id: 'quest:finish3:2026-W48:bob', user: 'alice', kind: 'quest' },
            { id: 'streak:bob:2026-11-20:7', user: 'alice', kind: 'streak' },
            { id: 'peak10:bob', user: 'alice', kind: 'peak10' },
            { id: 'pwa:bob', user: 'alice', kind: 'pwa' },
        ])).toEqual(Array(7).fill('invalid'));
    });

    test('first stream: only for hosts with no stream earnings before POINTS_FIRSTS_SINCE (default 2026-11-26)', async () => {
        const first = (user) => ({ id: `first:${user}:stream`, user, kind: 'first' });
        // An old streamer: a stream row from before the date. A new one: rows only after it.
        fake.state.rows.push(fake.newRow('oldie', 100, 'stream', Date.UTC(2026, 9, 1)));
        fake.state.rows.push(fake.newRow('newbie', 100, 'stream', Date.UTC(2026, 10, 26, 0, 0, 1)));
        // Other kinds before the date do not count, and the other firsts are not checked.
        fake.state.rows.push(fake.newRow('viewer', 10, 'watch', Date.UTC(2026, 9, 1)));
        expect(await pay([first('oldie'), first('newbie'), first('viewer'), first('fresh'),
            { id: 'first:oldie:video', user: 'oldie', kind: 'first' }])).toEqual(['invalid', 'ok:500', 'ok:500', 'ok:500', 'ok:500']);
        // A resend of a paid one is still `already`; the refused one stays refused.
        expect(await pay([first('newbie'), first('oldie')])).toEqual(['already', 'invalid']);
        // POINTS_FIRSTS_SINCE moves the date.
        process.env.POINTS_FIRSTS_SINCE = '2026-09-01';
        try {
            expect(await pay([first('oldie')])).toEqual(['ok:500']);
        } finally {
            delete process.env.POINTS_FIRSTS_SINCE;
        }
        expect(awards.FIRSTS_SINCE_DEFAULT).toBe('2026-11-26');
    });

    test('first stream: a ledger that cannot answer is `error` (sent again later), the id stays free', async () => {
        fake.state.failLedger = true;
        expect(await pay([{ id: 'first:alice:stream', user: 'alice', kind: 'first' }])).toEqual(['error']);
        fake.state.failLedger = false;
        expect(await pay([{ id: 'first:alice:stream', user: 'alice', kind: 'first' }])).toEqual(['ok:500']);
    });

    test('premheld: started within 15 minutes of an event scheduled an hour ahead', async () => {
        const ev = (id, at, createdAt) => ({
            id, hostUsername: 'alice', scheduledAt: new Date(at).toISOString(), createdAt: new Date(createdAt).toISOString(),
        });
        expect(await awardScheduledStart(ev('64b7f0c2a1b2c3d4e5f60711', day + 10 * 60000, day - 2 * D), day)).toBe(true);
        // Too late, and scheduled only a moment before.
        expect(await awardScheduledStart(ev('64b7f0c2a1b2c3d4e5f60712', day - 20 * 60000, day - 2 * D), day)).toBe(false);
        expect(await awardScheduledStart(ev('64b7f0c2a1b2c3d4e5f60713', day + 5 * 60000, day - 10 * 60000), day)).toBe(false);
        expect(await awardScheduledStart({ id: 'x', hostUsername: 'alice', scheduledAt: 'junk', createdAt: 'junk' }, day)).toBe(false);
    });
});

describe('the ledger rows', () => {
    test('rows carry the kind and ref', async () => {
        await pay([
            { id: 'finish:alice:bob/video', user: 'alice', kind: 'finish' },
            { id: 'reach:alice/my-video', user: 'alice', kind: 'reach' },
        ]);
        expect(rows().map((r) => `${r.kind}:${r.ref}`)).toEqual(['finish:bob/video', 'reach:alice/my-video']);
    });

    test('every kind has a config entry', () => {
        const c = awardsConfig();
        expect(c.login).toBe(1);
        expect(c.vodtime).toEqual({ perUnit: 2, maxPerDay: 120 });
        expect(c.listen).toEqual({ perUnit: 2, maxPerDay: 120 });
        expect(c.tip).toEqual({ amount: 100, perHbd: 100, max: 2000, perDay: 10, perRefPerDay: 1 });
        expect(c.remixed).toEqual({ amount: 50, perDay: 5 });
        expect(c.reach).toEqual({ amount: 100, minViewers: 20 });
        expect(c.community).toEqual({ amount: 10, maxEver: 5 });
        expect(c.finish).toEqual({ amount: 5, perDay: 10 });
        expect(c.streak).toEqual({ amounts: { 7: 20, 30: 100 } });
        expect(c.followers).toEqual({ amounts: { 10: 100, 100: 500, 1000: 2000 } });
        expect(c.upload).toEqual({ amounts: { video: 50, short: 25 }, perDay: 10 });
        expect(Object.keys(c)).toHaveLength(34);
    });
});

describe('double points', () => {
    const window = `${new Date(day - 3600000).toISOString()}/${new Date(day + 3600000).toISOString()}`;

    test('off: x1; in a window: awards pay x2, refunds do not', async () => {
        expect(await pay([{ id: 'first5:alice:2026-11-25', user: 'alice', kind: 'first5' }])).toEqual(['ok:10']);
        process.env.POINTS_DOUBLE_WINDOWS = window;
        expect(await pay([{ id: 'first5:alice:2026-11-26', user: 'alice', kind: 'first5' }])).toEqual(['ok:20']);
        expect(rows().at(-1)).toMatchObject({ kind: 'first5', delta: 20 });
        await fake.points.applyPointsNow(new Map([['bob', 500]]), 'refund', undefined, day);
        expect(await balance('bob')).toBe(POINTS_START + 500);
        // Outside the window again.
        expect(await pay([{ id: 'first5:alice:2026-11-27', user: 'alice', kind: 'first5' }], day + D)).toEqual(['ok:10']);
    });

    test('weekends: Saturday to the end of Sunday, UTC', () => {
        process.env.POINTS_DOUBLE_WEEKENDS = 'true';
        const saturday = Date.UTC(2026, 10, 28);
        expect(pointsMultiplier('watch', saturday - 1)).toBe(1);
        expect(pointsMultiplier('watch', saturday)).toBe(2);
        expect(pointsMultiplier('watch', saturday + 2 * D - 1)).toBe(2);
        expect(pointsMultiplier('prediction', saturday)).toBe(1);
        expect(pointsMultiplier('watch', saturday + 2 * D)).toBe(1);
        expect(doubleState(day)).toEqual({ active: false, next: new Date(saturday).toISOString() });
        expect(doubleState(saturday + D)).toEqual({ active: true, until: new Date(saturday + 2 * D).toISOString(), next: new Date(saturday + 7 * D).toISOString() });
    });

    test('a window touching a weekend runs on to its end; junk windows are skipped', () => {
        process.env.POINTS_DOUBLE_WEEKENDS = 'true';
        const saturday = Date.UTC(2026, 10, 28);
        process.env.POINTS_DOUBLE_WINDOWS = `${new Date(saturday - 6 * 3600000).toISOString()}/${new Date(saturday + 3600000).toISOString()}, junk/also-junk`;
        expect(doubleState(saturday - 3600000)).toMatchObject({ active: true, until: new Date(saturday + 2 * D).toISOString() });
    });

    test('nothing configured: never doubled', () => {
        expect(doubleState(day)).toEqual({ active: false });
        expect(pointsMultiplier('watch')).toBe(1);
    });
});

describe('the Mongo store (points-awards)', () => {
    const db = testDb.use();
    beforeEach(() => setAwardStore(null));

    test('one row per id with the hangouts document shape; counts, unit sums and lists by user, kind, time and ref', async () => {
        expect(await pay([
            { id: 'listen:alice:2026-11-24', user: 'alice', kind: 'listen', units: 20 },
            { id: 'listen:alice:2026-11-25', user: 'alice', kind: 'listen', units: 15 },
            { id: 'listen:alice:2026-11-25', user: 'alice', kind: 'listen', units: 15 },
            { id: 'remix:alice/r1', user: 'alice', kind: 'remix', ref: 'bob/s1' },
            { id: 'remix:alice/r2', user: 'alice', kind: 'remix', ref: 'bob/s1' },
        ])).toEqual(['ok:40', 'ok:30', 'already', 'ok:100', 'already']);
        const doc = await db().collection('points-awards').findOne({ id: 'listen:alice:2026-11-24' }, { projection: { _id: 0 } });
        expect(doc).toEqual({ id: 'listen:alice:2026-11-24', user: 'alice', kind: 'listen', units: 20, amount: 40, at: new Date(day) });
        const s = awards.awardStore();
        expect(await s.sumUnits({ user: 'alice', kind: 'listen', since: day - D, until: day + D })).toBe(35);
        expect(await s.sumUnits({ user: 'alice', kind: 'tag' })).toBe(0);
        expect(await s.count({ user: 'alice', kind: 'remix', ref: 'bob/s1' })).toBe(1);
        expect(await s.count({ user: 'alice', kind: 'listen', until: day })).toBe(0);
        expect((await s.list({ user: 'alice', kind: 'listen' }, 5)).map((a) => typeof a.at)).toEqual(['number', 'number']);
        await s.remove('remix:alice/r1');
        expect(await s.has('remix:alice/r1')).toBe(false);
    });

    test('idPrefix counts only the ids that start with it (Shorts apart from videos), taken literally', async () => {
        expect(await pay([
            { id: 'upload:short:alice/s1', user: 'alice', kind: 'upload' },
            { id: 'upload:short:alice/s2', user: 'alice', kind: 'upload' },
            { id: 'upload:video:alice/v1', user: 'alice', kind: 'upload' },
        ])).toEqual(['ok:25', 'ok:25', 'ok:50']);
        const s = awards.awardStore();
        expect(await s.count({ user: 'alice', kind: 'upload', idPrefix: 'upload:short:' })).toBe(2);
        expect(await s.count({ user: 'alice', kind: 'upload', idPrefix: 'upload:video:' })).toBe(1);
        expect(await s.count({ user: 'alice', kind: 'upload', idPrefix: 'upload:.' })).toBe(0);
    });

    test('one tip award a day per creator tipped, counted by ref and UTC day in Mongo', async () => {
        expect(await pay([
            { id: 'tip:lnd-mongo1', user: 'alice', kind: 'tip', ref: 'bob', units: 1000 },
            { id: 'tip:lnd-mongo2', user: 'alice', kind: 'tip', ref: 'bob', units: 1000 },
            { id: 'tip:lnd-mongo3', user: 'alice', kind: 'tip', ref: 'carol', units: 1000 },
        ])).toEqual(['ok:200', 'limit', 'ok:200']);
        expect(await pay([{ id: 'tip:lnd-mongo2', user: 'alice', kind: 'tip', ref: 'bob', units: 1000 }], day + D)).toEqual(['ok:200']);
    });

    test('the default ban check reads embed-users.banned (as hangouts did) and contentcreators.banned (as the finders do)', async () => {
        setAwardBanCheck(null);
        await db().collection('contentcreators').insertMany([{ username: 'spammer', banned: true }, { username: 'fine', banned: false }]);
        await db().collection('embed-users').insertMany([{ username: 'suspended', banned: true }, { username: 'fine', banned: false }]);
        expect(await pay([
            { id: 'first5:spammer:2026-11-25', user: 'spammer', kind: 'first5' },
            { id: 'first5:suspended:2026-11-25', user: 'suspended', kind: 'first5' },
            { id: 'first5:fine:2026-11-25', user: 'fine', kind: 'first5' },
        ])).toEqual(['banned', 'banned', 'ok:10']);
    });
});

// The chain log is agent A's (services/points/log.js, the port of lib/pointsLog.ts):
// this runs once both are in the same tree.
const LOG = require('path').join(__dirname, '../../services/points/log.js');
(require('fs').existsSync(LOG) ? describe : describe.skip)('the chain log codes', () => {
    test('every award kind (and invited) has a log code, none twice; viewing refs stay off the chain', () => {
        const { KIND_CODE, PRIVATE_REF_KINDS } = require(LOG);
        for (const k of [...Object.keys(awards.KINDS), 'invited']) expect([k, typeof KIND_CODE[k]]).toEqual([k, 'string']);
        expect(KIND_CODE.challengewin).toBe('cw');
        expect(new Set(Object.values(KIND_CODE)).size).toBe(Object.keys(KIND_CODE).length);
        expect([...PRIVATE_REF_KINDS].sort()).toEqual(['clip', 'finish', 'playlist', 'pollvote', 'premiere', 'tag', 'tip']);
        expect(PRIVATE_REF_KINDS.has('challengewin')).toBe(false);
    });
});
