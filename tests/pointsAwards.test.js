/**
 * 3Speak Points awards (services/pointsAwards.js): last month's #1 per main
 * leaderboard board and remixes/reactions, paid in process. Mongo and the
 * payer (services/points/awards.js awardPoints) are stand-ins.
 */
process.env.POINTS_ENABLED = 'true';
process.env.POINTS_WRITER = 'true';
jest.mock('../services/points/config', () => require('./points/fakeCore').config);
// Launched before the months these tests pay, so the launch cut-off does not hide them.
process.env.POINTS_AWARDS_SINCE = '2026-10-01';
jest.mock('../utils/db', () => ({ getDb: jest.fn() }));
jest.mock('../utils/hiddenCreators', () => ({ hiddenListSync: jest.fn(() => ['hiddenguy']) }));
jest.mock('../utils/hafsql', () => ({ query: jest.fn(async () => [{ head: 1 }]) }));
// The in-process payer the scheduled runs use (the runs below pass their own).
jest.mock('../services/points/awards', () => ({ awardPoints: jest.fn(async () => { throw new Error('store down'); }) }));

const { monthlyWinners, remixAwards, previousMonth, runPointsAwards, RANK_METRICS, FINDERS } = require('../services/pointsAwards');

// The two kinds this file is about; the other finders have their own tests (tests/pointsAwards/).
const RANK_AND_REMIX = FINDERS.filter(([label]) => label === 'rank' || label === 'remix');

/** Any other collection: empty, and every write accepted. */
const emptyCollection = () => {
    const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => [] };
    return {
        find: () => cursor,
        findOne: async () => null,
        distinct: async () => [],
        countDocuments: async () => 0,
        aggregate: () => cursor,
        updateOne: async () => ({}),
        bulkWrite: async () => ({}),
        createIndex: async () => 'ok',
    };
};

const day = (d) => new Date(`2026-11-${String(d).padStart(2, '0')}T00:00:00Z`);
const row = (user, d, over = {}) => ({ user, date: day(d), ...Object.fromEntries(RANK_METRICS.map((m) => [m, 0])), ...over });

/** A stand-in for the few Mongo calls the service makes. */
function fakeDb({ daily = [], derived = [], log = [], hidden = [] } = {}) {
    const logged = [...log];
    return {
        logged,
        collection(name) {
            if (name === 'leaderboard-daily') {
                return {
                    aggregate: ([{ $match }, { $group }]) => ({
                        toArray: async () => {
                            const inMonth = daily.filter((r) => r.date >= $match.date.$gte && r.date < $match.date.$lt);
                            const by = new Map();
                            for (const r of inMonth) {
                                const g = by.get(r.user) ?? { _id: r.user };
                                for (const [k, op] of Object.entries($group)) {
                                    if (k === '_id') continue;
                                    const v = r[k] || 0;
                                    g[k] = op.$max ? Math.max(g[k] ?? 0, v) : (g[k] ?? 0) + v;
                                }
                                by.set(r.user, g);
                            }
                            return [...by.values()];
                        },
                    }),
                };
            }
            if (name === 'derived-content') {
                return {
                    find: (q) => ({
                        sort: () => ({
                            limit: () => ({
                                toArray: async () => derived.filter((d) => q.kind.$in.includes(d.kind) && d.created >= q.created.$gte),
                            }),
                        }),
                    }),
                };
            }
            if (name === 'embed-video' && hidden.length) {
                return { find: () => ({ toArray: async () => hidden }) };
            }
            if (name === 'points-award-log') {
                return {
                    find: (q) => ({ toArray: async () => logged.filter((l) => q.id.$in.includes(l.id)) }),
                    bulkWrite: async (ops) => { for (const o of ops) logged.push(o.updateOne.update.$setOnInsert); },
                };
            }
            return emptyCollection();
        },
    };
}

describe('previousMonth', () => {
    test('the month just ended, from the 2nd on (the rollup finishes its last day)', () => {
        expect(previousMonth(Date.UTC(2026, 11, 1, 23))).toBeNull();
        expect(previousMonth(Date.UTC(2026, 11, 2, 0, 1))).toEqual({ key: '2026-11', start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') });
        expect(previousMonth(Date.UTC(2027, 0, 5)).key).toBe('2026-12');
    });
});

describe('monthlyWinners', () => {
    const month = { key: '2026-11', start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') };

    test('sums the month per user, max for peak viewers; ties go to the name, like the boards', async () => {
        const db = fakeDb({ daily: [
            row('alice', 3, { video_uploads: 2, stream_peak_viewers: 10 }),
            row('alice', 4, { video_uploads: 1, stream_peak_viewers: 5 }),
            row('bob', 5, { video_uploads: 3, stream_peak_viewers: 12 }),
            row('carol', 6, { short_uploads: 4 }),
            row('aaron', 7, { short_uploads: 4 }),
            row('dave', 1, { tags_given: 9 }),
        ] });
        const out = await monthlyWinners(db, month);
        expect(out).toEqual([
            { id: 'rank:2026-11:video_uploads', user: 'alice', kind: 'rank' },
            { id: 'rank:2026-11:short_uploads', user: 'aaron', kind: 'rank' },
            { id: 'rank:2026-11:tags_given', user: 'dave', kind: 'rank' },
            { id: 'rank:2026-11:stream_peak_viewers', user: 'bob', kind: 'rank' },
        ]);
    });

    test('uploads hidden from feeds inside the month do not count', async () => {
        const { invalidate } = require('../utils/feedCache');
        invalidate('leaderboard:hidden-uploads');
        const hidden = [
            { owner: 'alice', short: false, createdAt: new Date('2026-11-03T10:00:00Z') },
            { owner: 'alice', short: false, createdAt: new Date('2026-11-04T10:00:00Z') },
            { owner: 'bob', short: false, createdAt: new Date('2026-10-31T10:00:00Z') },   // October: not this month
        ];
        try {
            const db = fakeDb({ hidden, daily: [row('alice', 3, { video_uploads: 4 }), row('bob', 5, { video_uploads: 3 })] });
            expect(await monthlyWinners(db, month)).toEqual([{ id: 'rank:2026-11:video_uploads', user: 'bob', kind: 'rank' }]);
        } finally {
            invalidate('leaderboard:hidden-uploads');
        }
    });

    test('an excluded or hidden account never places; an empty board has no winner', async () => {
        const db = fakeDb({ daily: [row('spammer', 3, { streams: 50 }), row('alice', 3, { streams: 1 }), row('bob', 3, {})] });
        const out = await monthlyWinners(db, month, new Set(['spammer']));
        expect(out).toEqual([{ id: 'rank:2026-11:streams', user: 'alice', kind: 'rank' }]);
    });

    test('rows outside the month do not count', async () => {
        const db = fakeDb({ daily: [row('alice', 30, { video_uploads: 1 }), { ...row('bob', 1, { video_uploads: 5 }), date: new Date('2026-12-01T00:00:00Z') }] });
        expect((await monthlyWinners(db, month)).map((a) => a.user)).toEqual(['alice']);
    });
});

describe('remixAwards', () => {
    test('remixes and reactions of someone else\'s post, to the maker, with the source as ref', async () => {
        const now = Date.parse('2026-11-26T12:00:00Z');
        const recent = new Date(now - 3600_000);
        const db = fakeDb({ derived: [
            { kind: 'remix', author: 'alice', permlink: 'r1', source_author: 'bob', source_permlink: 'v1', created: recent },
            { kind: 'reaction', author: 'carol', permlink: 'r2', source_author: 'bob', source_permlink: 'v1', created: recent },
            { kind: 'remix', author: 'bob', permlink: 'r3', source_author: 'bob', source_permlink: 'v2', created: recent },
            { kind: 'remix', author: 'hiddenguy', permlink: 'r4', source_author: 'bob', source_permlink: 'v1', created: recent },
            { kind: 'clip', author: 'dave', permlink: 'c1', source_author: 'bob', source_permlink: 'v1', created: recent },
            { kind: 'remix', author: 'erin', permlink: 'old', source_author: 'bob', source_permlink: 'v1', created: new Date(now - 100 * 3600_000) },
        ] });
        expect(await remixAwards(db, now, new Set(['hiddenguy']))).toEqual([
            { id: 'remix:alice/r1', user: 'alice', kind: 'remix', ref: 'bob/v1' },
            { id: 'remix:carol/r2', user: 'carol', kind: 'remix', ref: 'bob/v1' },
        ]);
    });
});

describe('runPointsAwards', () => {
    test('pays what has no final answer yet, as the finders\' kinds, and logs the final answers', async () => {
        const now = Date.parse('2026-12-03T12:00:00Z');
        const db = fakeDb({
            daily: [row('alice', 10, { video_uploads: 1 })],
            derived: [
                { kind: 'remix', author: 'carol', permlink: 'r1', source_author: 'bob', source_permlink: 'v1', created: new Date(now - 3600_000) },
                { kind: 'remix', author: 'carol', permlink: 'r0', source_author: 'bob', source_permlink: 'v0', created: new Date(now - 3600_000) },
            ],
            log: [{ id: 'remix:carol/r0', result: 'awarded' }],
        });
        const award = jest.fn(async (awards) => awards.map((a) => (a.kind === 'rank' ? { id: a.id, awarded: true, points: 100 } : { id: a.id, awarded: false, reason: 'error' })));
        const out = await runPointsAwards({ now, db, award, finders: RANK_AND_REMIX });
        expect(award).toHaveBeenCalledTimes(1);
        const [sent, at] = award.mock.calls[0];
        expect(sent.map((a) => a.id)).toEqual(['rank:2026-11:video_uploads', 'remix:carol/r1']);
        expect(at).toBe(now);
        expect(out).toEqual({ sent: 2, awarded: 1 });
        // 'error' is not final: sent again next run. 'awarded' is, logged with its user.
        expect(db.logged.map((l) => l.id)).toEqual(['remix:carol/r0', 'rank:2026-11:video_uploads']);
        expect(db.logged[1]).toMatchObject({ user: 'alice', result: 'awarded' });
    });

    test('by default pays through services/points/awards.js as an outside sender', async () => {
        const { awardPoints } = require('../services/points/awards');
        awardPoints.mockResolvedValueOnce([]);
        const now = Date.parse('2026-12-03T12:00:00Z');
        await runPointsAwards({ now, db: fakeDb({ daily: [row('alice', 10, { video_uploads: 1 })] }), finders: RANK_AND_REMIX });
        expect(awardPoints).toHaveBeenCalledWith([{ id: 'rank:2026-11:video_uploads', user: 'alice', kind: 'rank' }], now, { external: true });
    });

    test('the payer failing throws (the next run tries again)', async () => {
        const db = fakeDb({ daily: [row('alice', 10, { video_uploads: 1 })] });
        await expect(runPointsAwards({ now: Date.parse('2026-12-03T12:00:00Z'), db, finders: RANK_AND_REMIX, award: async () => { throw new Error('store down'); } }))
            .rejects.toThrow('store down');
    });
});

describe('schedule', () => {
    afterEach(() => { jest.useRealTimers(); });

    test('off unless points are on AND this is the writer: no timers, a run does nothing', () => {
        jest.isolateModules(() => {
            delete process.env.POINTS_WRITER;
            const log = jest.spyOn(console, 'log').mockImplementation(() => {});
            const svc = require('../services/pointsAwards');
            const timer = jest.spyOn(global, 'setTimeout');
            svc.schedule();
            expect(timer).not.toHaveBeenCalled();
            expect(log.mock.calls[0][0]).toMatch(/disabled/);
            const out = svc.runPointsAwards({ db: fakeDb() });
            process.env.POINTS_WRITER = 'true';
            process.env.POINTS_ENABLED = 'false';
            expect(svc.finderOn()).toBe(false);
            process.env.POINTS_ENABLED = 'true';
            expect(svc.finderOn()).toBe(true);
            return expect(out).resolves.toEqual({ sent: 0, awarded: 0 });
        });
    });

    test('on: indexes once, then a run on every tick; a failing run is logged, not thrown', async () => {
        jest.useFakeTimers({ now: Date.parse('2026-12-03T12:00:00Z') });
        const { getDb } = require('../utils/db');
        const indexes = [];
        const db = fakeDb({ daily: [row('alice', 10, { video_uploads: 1 })] });
        const base = db.collection.bind(db);
        const sessionReads = [];
        db.collection = (name) => {
            if (name === 'points-award-log') return { ...base(name), createIndex: async (spec, opts) => { indexes.push(opts.name); } };
            if (name === 'view-sessions') return { ...base(name), find: (q) => { sessionReads.push(q.lastBeatAt.$gte); return base(name).find(); } };
            return base(name);
        };
        getDb.mockReturnValue(db);
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.isolateModules(() => { require('../services/pointsAwards').schedule(); });
        expect(log.mock.calls[0][0]).toMatch(/scheduled every 60min/);
        await jest.advanceTimersByTimeAsync(9 * 60 * 1000);
        await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(indexes).toEqual(['award_id', 'award_ttl', 'award_user']);
        // The activity sync: a minute after start, then every 2 minutes, each from
        // 5 minutes before the previous one started (6 hours back the first time).
        expect(sessionReads).toHaveLength(35);
        expect(sessionReads[0]).toEqual(new Date(Date.parse('2026-12-03T06:00:00Z')));
        expect(sessionReads[1]).toEqual(new Date(Date.parse('2026-12-03T11:56:00Z')));
        expect(err.mock.calls[0][0]).toMatch(/run failed/);
        expect(err.mock.calls.filter((c) => /run failed/.test(c[0]))).toHaveLength(2);
    });

    test('an index failure is logged and tried again next tick', async () => {
        jest.useFakeTimers({ now: Date.parse('2026-12-01T12:00:00Z') });
        const { getDb } = require('../utils/db');
        let tries = 0;
        const db = fakeDb();
        const base = db.collection.bind(db);
        db.collection = (name) => (name === 'points-award-log'
            ? { ...base(name), createIndex: async () => { tries += 1; throw new Error('no'); } }
            : base(name));
        getDb.mockReturnValue(db);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.isolateModules(() => { require('../services/pointsAwards').schedule(); });
        await jest.advanceTimersByTimeAsync(9 * 60 * 1000);
        expect(tries).toBe(1);
        // Tried again on the next tick: the quick group ticks every minute.
        await jest.advanceTimersByTimeAsync(60 * 1000);
        expect(tries).toBe(2);
        expect(err.mock.calls[0][0]).toMatch(/index setup failed/);
    });

    test('the quick finders and the heavy ones split FINDERS, each finder in exactly one group', () => {
        const svc = require('../services/pointsAwards');
        const fast = svc.FAST_FINDERS.map(([l]) => l);
        const slow = svc.SLOW_FINDERS.map(([l]) => l);
        expect(fast).toEqual(['remix', 'first', 'challenge', 'remixed', 'tip', 'upload', 'tag', 'reply', 'community']);
        expect(slow).toEqual(['rank', 'daily', 'finish', 'reach', 'playlist', 'premiere', 'storystreak', 'challengewin', 'followers']);
        expect([...fast, ...slow].sort()).toEqual(svc.FINDERS.map(([l]) => l).sort());
    });

    test('the quick group runs every minute and the heavy group hourly, each never on top of itself', async () => {
        jest.useFakeTimers({ now: Date.parse('2026-12-03T12:00:00Z') });
        const { getDb } = require('../utils/db');
        getDb.mockReturnValue(fakeDb());
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const runs = { fast: 0, slow: 0 };
        let release;
        let slowBusy = true;
        jest.isolateModules(() => {
            const svc = require('../services/pointsAwards');
            const fastLabels = svc.FAST_FINDERS.map(([l]) => l);
            // Count the groups through the finders each run is handed.
            svc.FAST_FINDERS.splice(0, svc.FAST_FINDERS.length, ['tag', async () => { runs.fast += 1; return []; }]);
            svc.SLOW_FINDERS.splice(0, svc.SLOW_FINDERS.length, ['rank', async () => {
                runs.slow += 1;
                if (slowBusy) await new Promise((r) => { release = r; });
                return [];
            }]);
            expect(fastLabels).toContain('tag');
            svc.schedule();
        });
        await jest.advanceTimersByTimeAsync(9 * 60 * 1000);
        expect(runs).toEqual({ fast: 1, slow: 1 });
        await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
        expect(runs.fast).toBe(6);
        // The heavy run is still going an hour later: its next tick is skipped.
        await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(runs.slow).toBe(1);
        slowBusy = false;
        release();
        await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(runs.slow).toBe(2);
        expect(runs.fast).toBe(126);
    });

    test('a payer answer without results counts nothing', async () => {
        const db = fakeDb({ daily: [row('alice', 10, { video_uploads: 1 })] });
        const out = await runPointsAwards({ now: Date.parse('2026-12-03T12:00:00Z'), db, finders: RANK_AND_REMIX, award: async () => undefined });
        expect(out).toEqual({ sent: 1, awarded: 0 });
        expect(db.logged).toEqual([]);
    });
});
