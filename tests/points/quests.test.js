/**
 * Weekly quests (services/points/quests.js), ported from the hangouts server's
 * test/lib/pointsQuests.test.ts. The core store is a stand-in
 * (tests/points/fakeCore.js), the award store the memory one.
 */
jest.mock('../../services/points/points', () => require('./fakeCore').points);

const fake = require('./fakeCore');
const { awardPoints, memoryAwardStore, setAwardBanCheck, setAwardStore } = require('../../services/points/awards');
const {
    QUESTS, QUESTS_PER_WEEK, QUEST_POINTS, activeQuests, memoryWatchMinuteStore, noteLiveWatch, questProgress,
    resetQuestMemory, setQuestCounters, setWatchMinuteStore, checkQuests,
} = require('../../services/points/quests');

beforeEach(() => {
    fake.reset();
    setAwardStore(memoryAwardStore());
    setAwardBanCheck(async () => false);
    setWatchMinuteStore(memoryWatchMinuteStore());
    resetQuestMemory();
    process.env.POINTS_QUESTS = 'finish3,listen30,live30';
});
afterEach(() => { delete process.env.POINTS_QUESTS; setQuestCounters(null); });
afterAll(() => { setAwardStore(null); setAwardBanCheck(null); setWatchMinuteStore(null); });

// Thursday of 2026-W48 (Monday 2026-11-23).
const day = Date.UTC(2026, 10, 26, 12);
const D = 24 * 3600000;
const quests = () => fake.state.rows.filter((r) => r.kind === 'quest').map((r) => `${r.ref}:${r.delta}`);
const finish = (n, at = day) => awardPoints([{ id: `finish:alice:bob/v${n}-${at}`, user: 'alice', kind: 'finish' }], at);

describe('the week\'s quests', () => {
    test('three of the built-in set, rotating by ISO week', () => {
        delete process.env.POINTS_QUESTS;
        const a = activeQuests(day).map((q) => q.id);
        const b = activeQuests(day + 7 * D).map((q) => q.id);
        expect(a).toHaveLength(QUESTS_PER_WEEK);
        expect(new Set(a).size).toBe(QUESTS_PER_WEEK);
        expect(b).not.toEqual(a);
        expect(QUESTS.map((q) => q.id)).toEqual([
            'finish3', 'short4', 'comment10', 'live30', 'video2', 'hype5', 'audio1', 'listen30', 'pollvote2', 'tag5', 'remix1',
        ]);
    });

    test('2026-W51, the week the list grew to 11, kept its three; the next weeks', () => {
        delete process.env.POINTS_QUESTS;
        const ids = (y, m, d) => activeQuests(Date.UTC(y, m, d, 12)).map((q) => q.id);
        expect(ids(2026, 11, 17)).toEqual(['listen30', 'pollvote2', 'tag5']);
        expect(ids(2026, 11, 22)).toEqual(['pollvote2', 'tag5', 'remix1']);
        expect(ids(2026, 11, 29)).toEqual(['tag5', 'remix1', 'finish3']);
        expect(ids(2027, 0, 5)).toEqual(['short4', 'comment10', 'live30']);
    });

    test('no week is creators only', () => {
        const creating = new Set(['upload', 'audio', 'remix']);
        for (let first = 0; first < QUESTS.length; first += 1) {
            const week = Array.from({ length: QUESTS_PER_WEEK }, (_, i) => QUESTS[(first + i) % QUESTS.length]);
            expect(week.some((q) => !creating.has(q.kind))).toBe(true);
        }
    });

    test('POINTS_QUESTS fixes the set', () => {
        process.env.POINTS_QUESTS = 'tag5, pollvote2';
        expect(activeQuests(day).map((q) => q.id)).toEqual(['pollvote2', 'tag5']);
    });
});

describe('progress and payout', () => {
    test('3 videos to the end: 300 points once', async () => {
        await finish(1);
        await finish(2);
        expect((await questProgress('alice', day)).quests[0]).toEqual({
            id: 'finish3', kind: 'finish', target: 3, progress: 2, done: false, points: QUEST_POINTS, title_key: 'wallet.points.quests.finish3',
        });
        await finish(3);
        await finish(4);
        expect(quests()).toEqual(['finish3:300']);
        const view = await questProgress('alice', day);
        expect(view.week).toBe('2026-W48');
        // Capped at the target.
        expect(view.quests[0]).toMatchObject({ progress: 3, done: true });
        expect(await fake.points.pointsBalance('alice')).toBe(fake.POINTS_START + 4 * 5 + 300);
        // Paid: a later check pays nothing.
        expect(await checkQuests('alice', day)).toBe(0);
    });

    test('only this week counts', async () => {
        // Sunday of the week before.
        const lastWeek = Date.UTC(2026, 10, 22, 20);
        await finish(1, lastWeek);
        await finish(2, lastWeek);
        await finish(3);
        expect((await questProgress('alice', day)).quests[0].progress).toBe(1);
        expect(quests()).toEqual([]);
    });

    test('listening sums the minutes', async () => {
        await awardPoints([{ id: 'listen:alice:2026-11-24', user: 'alice', kind: 'listen', units: 20 }], day);
        expect(quests()).toEqual([]);
        await awardPoints([{ id: 'listen:alice:2026-11-25', user: 'alice', kind: 'listen', units: 15 }], day);
        expect(quests()).toEqual(['listen30:300']);
    });

    test('live watching: 30 sampler minutes', async () => {
        for (let i = 0; i < 29; i += 1) await noteLiveWatch(['alice', 'bob'], day + i * 60000);
        expect(quests()).toEqual([]);
        expect((await questProgress('alice', day)).quests.find((q) => q.id === 'live30')).toMatchObject({ id: 'live30', progress: 29 });
        await noteLiveWatch(['alice'], day + 30 * 60000);
        await noteLiveWatch(['alice'], day + 31 * 60000);
        expect(fake.state.rows.filter((r) => r.kind === 'quest').map((r) => `${r.user}:${r.ref}`)).toEqual(['alice:live30']);
    });

    test('live watching in batches of minutes; a new week starts from zero', async () => {
        await noteLiveWatch(['carol'], day, 25);
        expect((await questProgress('carol', day)).quests.find((q) => q.id === 'live30').progress).toBe(25);
        await noteLiveWatch(['carol'], day, 5);
        expect(quests()).toEqual(['live30:300']);
        await noteLiveWatch(['carol'], day + 7 * D, 3);
        expect((await questProgress('carol', day + 7 * D)).quests.find((q) => q.id === 'live30').progress).toBe(3);
        await noteLiveWatch([], day);
        await noteLiveWatch(['carol'], day + 7 * D, 0);
        expect((await questProgress('carol', day + 7 * D)).quests.find((q) => q.id === 'live30').progress).toBe(4);
    });

    test('no live quest this week: minutes are counted, nothing pays', async () => {
        process.env.POINTS_QUESTS = 'tag5';
        await noteLiveWatch(['alice'], day, 40);
        expect(quests()).toEqual([]);
    });

    test('a quest not running this week pays nothing', async () => {
        process.env.POINTS_QUESTS = 'tag5';
        for (let i = 0; i < 4; i += 1) await finish(i);
        expect(quests()).toEqual([]);
    });

    test('uploads: Shorts and videos count apart', async () => {
        process.env.POINTS_QUESTS = 'short4,video2';
        const up = (type, n) => awardPoints([{ id: `upload:${type}:alice/${type}-${n}`, user: 'alice', kind: 'upload' }], day);
        for (let i = 0; i < 3; i += 1) await up('short', i);
        await up('video', 0);
        expect((await questProgress('alice', day)).quests.map((q) => [q.id, q.progress])).toEqual([['short4', 3], ['video2', 1]]);
        await up('short', 3);
        expect(quests()).toEqual(['short4:300']);
        await up('video', 1);
        expect(quests()).toEqual(['short4:300', 'video2:300']);
    });

    test('one remix of someone else\'s post', async () => {
        process.env.POINTS_QUESTS = 'remix1';
        await awardPoints([{ id: 'remix:alice/my-take', user: 'alice', kind: 'remix', ref: 'bob/v1' }], day);
        expect(quests()).toEqual(['remix1:300']);
    });

    test('live watching minutes are never written to Mongo', () => {
        // The privacy rule: a name with how long someone watched needs the rewards
        // opt-in. The module must not even load the database layer.
        const src = require('fs').readFileSync(require.resolve('../../services/points/quests.js'), 'utf8');
        expect(src).not.toMatch(/utils\/db|getDb|collection\(/);
    });
});

describe('counted quests: comments, hypes, an audio', () => {
    test('read for the ISO week of the check; paid when a check finds them done', async () => {
        process.env.POINTS_QUESTS = 'comment10,hype5,audio1';
        const asked = [];
        let n = { comment: 9, hype: 5, audio: 0 };
        setQuestCounters({
            comment: async (...args) => { asked.push(args); return n.comment; },
            hype: async () => n.hype,
            audio: async () => n.audio,
        });
        const view = await questProgress('alice', day);
        expect(view.quests.map((q) => [q.id, q.progress, q.done])).toEqual([['comment10', 9, false], ['hype5', 5, true], ['audio1', 0, false]]);
        // Monday 2026-11-23 00:00 UTC to the Monday after.
        expect(asked[0]).toEqual(['alice', Date.UTC(2026, 10, 23), Date.UTC(2026, 10, 30)]);
        expect(await checkQuests('alice', day)).toBe(300);
        n = { comment: 12, hype: 5, audio: 1 };
        expect((await questProgress('alice', day)).quests[0]).toMatchObject({ progress: 10, done: true });
        expect(await checkQuests('alice', day)).toBe(600);
        expect(await checkQuests('alice', day)).toBe(0);
        expect(quests()).toEqual(['hype5:300', 'comment10:300', 'audio1:300']);
    });

    test('an award does not read them: only its own kind is checked', async () => {
        process.env.POINTS_QUESTS = 'finish3,comment10';
        const comment = jest.fn(async () => 10);
        setQuestCounters({ comment, hype: async () => 0, audio: async () => 0 });
        for (let i = 0; i < 3; i += 1) await finish(i);
        expect(quests()).toEqual(['finish3:300']);
        expect(comment).not.toHaveBeenCalled();
    });

    test('a reader that fails shows no progress and breaks nothing', async () => {
        process.env.POINTS_QUESTS = 'comment10,hype5,audio1';
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            setQuestCounters({
                comment: async () => { throw new Error('hafsql down'); },
                hype: () => { throw new Error('not even a promise'); },
                audio: async () => 1,
            });
            expect((await questProgress('alice', day)).quests.map((q) => q.progress)).toEqual([0, 0, 1]);
            expect(await checkQuests('alice', day)).toBe(300);
            expect(warn).toHaveBeenCalledTimes(4);
        } finally {
            warn.mockRestore();
        }
    });
});
