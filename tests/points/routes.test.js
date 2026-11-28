/**
 * The awards and engagement routes (routes/pointsAwards.js), ported from the
 * hangouts server's test/routes/pointsToken.test.ts and pointsNotify.test.ts.
 * The core store, the session check (utils/pointsAuth.js), transfers and the
 * shop's streak freezes are stand-ins; the award store is Mongo.
 */
jest.mock('../../services/points/points', () => require('./fakeCore').points, { virtual: true });
jest.mock('../../services/points/ledger', () => require('./fakeCore').ledger, { virtual: true });
jest.mock('../../services/points/transfer', () => ({ TRANSFER_MAX: 10000000 }), { virtual: true });
jest.mock('../../services/points/shopAccount', () => ({
    FREEZES_PER_MONTH: 2,
    missedDays: jest.fn(async () => ['2026-11-20']),
    freezesThisMonth: jest.fn(async () => 1),
}), { virtual: true });
// The session: `x-test-user` stands for a good vouch (utils/pointsAuth.js has its own tests).
jest.mock('../../utils/pointsAuth', () => ({
    requirePointsUser: (req, res, next) => {
        const u = req.get('x-test-user');
        if (!u) return res.status(401).json({ message: 'Sign in first.' });
        req.pointsUser = u;
        return next();
    },
}), { virtual: true });

const request = require('supertest');
const fake = require('./fakeCore');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const awards = require('../../services/points/awards');
const { setWatchMinuteStore, memoryWatchMinuteStore, resetQuestMemory } = require('../../services/points/quests');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/pointsAwards')]);
const SECRET = 'internal-secret-for-tests';

beforeEach(() => {
    fake.reset();
    process.env.POINTS_ENABLED = 'true';
    process.env.POINTS_INTERNAL_SECRET = SECRET;
    awards.setAwardBanCheck(async () => false);
    awards.setAccountCreatedLookup(async () => null);
    setWatchMinuteStore(memoryWatchMinuteStore());
    resetQuestMemory();
});
afterAll(() => {
    delete process.env.POINTS_ENABLED;
    delete process.env.POINTS_INTERNAL_SECRET;
    awards.setAwardBanCheck(null);
    awards.setAccountCreatedLookup(null);
});

const as = (user) => ({ 'x-test-user': user });

describe('POINTS_ENABLED', () => {
    test('off: every route is 404', async () => {
        process.env.POINTS_ENABLED = 'false';
        for (const [method, url] of [
            ['post', '/points/daily'], ['post', '/points/pwa'], ['get', '/points/streak'], ['get', '/points/notifications'],
            ['get', '/points/quests?user=fan'], ['get', '/points/events'], ['get', '/points/awards/config'], ['post', '/points/awards'],
        ]) {
            const res = await request(app)[method](url).set(as('fan')).set('x-points-internal', SECRET);
            expect([url, res.status]).toEqual([url, 404]);
        }
    });
});

describe('POST /points/daily', () => {
    test('one point a day for the signed-in account', async () => {
        const first = await request(app).post('/points/daily').set(as('fan'));
        expect(first.body).toMatchObject({ awarded: true, points: 1, balance: fake.POINTS_START + 1 });
        expect(first.headers['cache-control']).toBe('no-store');
        const second = await request(app).post('/points/daily').set(as('fan'));
        expect(second.body).toMatchObject({ awarded: false, points: 0 });
        expect((await request(app).post('/points/daily')).status).toBe(401);
        expect(await db().collection('points-awards').countDocuments({ kind: 'login', user: 'fan' })).toBe(1);
    });
});

describe('POST /points/pwa', () => {
    test('50 once ever: 200, then 409', async () => {
        expect((await request(app).post('/points/pwa')).status).toBe(401);
        const first = await request(app).post('/points/pwa').set(as('fan'));
        expect(first.status).toBe(200);
        expect(first.body).toEqual({ awarded: true, points: 50, balance: fake.POINTS_START + 50 });
        const again = await request(app).post('/points/pwa').set(as('fan'));
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({ awarded: false, points: 0 });
    });

    test('a guest is 400, a banned account 403, a store that cannot pay 503', async () => {
        expect((await request(app).post('/points/pwa').set(as('guest-abc'))).status).toBe(400);
        awards.setAwardBanCheck(async () => true);
        const banned = await request(app).post('/points/pwa').set(as('spammer'));
        expect(banned.status).toBe(403);
        expect(banned.body).toMatchObject({ awarded: false, reason: 'banned' });
        awards.setAwardBanCheck(async () => false);
        fake.state.failApply = true;
        expect((await request(app).post('/points/pwa').set(as('fan'))).status).toBe(503);
    });
});

describe('GET /points/streak', () => {
    test('the run, the missed days and the freezes left', async () => {
        await request(app).post('/points/daily').set(as('fan'));
        const res = await request(app).get('/points/streak').set(as('Fan'));
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ run: 1, today: true, missed: ['2026-11-20'], freezesLeft: 1, perMonth: 2 });
        expect(require('../../services/points/shopAccount').missedDays).toHaveBeenCalledWith('fan');
        expect((await request(app).get('/points/streak')).status).toBe(401);
    });
});

describe('GET /points/notifications', () => {
    test('401 without a session, 400 for a guest', async () => {
        expect((await request(app).get('/points/notifications')).status).toBe(401);
        expect((await request(app).get('/points/notifications').set(as('guest-abc'))).status).toBe(400);
    });

    test('items with their time only, no read state, not cached', async () => {
        const t = Date.now() - 60000;
        fake.state.rows.push(fake.newRow('fan', 300, 'quest', t, 'watch3'));
        const res = await request(app).get('/points/notifications').set(as('fan'));
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toEqual({
            items: [{ id: expect.stringMatching(/^quest:\d{4}-\d{2}-\d{2}$/), kind: 'quest', points: 300, count: 1, ref: 'watch3', at: new Date(t).toISOString() }],
        });
    });

    test('there is no read route (the checker keeps what was seen in /notify/seen)', async () => {
        expect((await request(app).post('/points/notifications/read').set(as('fan')).send({ until: 1 })).status).toBe(404);
    });

    test('limit 1 to 50 (400 otherwise)', async () => {
        for (const bad of ['51', '0', 'x', '2.5']) {
            expect((await request(app).get(`/points/notifications?limit=${bad}`).set(as('fan'))).status).toBe(400);
        }
        const t = Date.now() - 3600000;
        for (let i = 0; i < 55; i += 1) fake.state.rows.push(fake.newRow('fan', 1, 'transfer', t + i, 'alice'));
        expect((await request(app).get('/points/notifications?limit=50').set(as('fan'))).body.items).toHaveLength(50);
        expect((await request(app).get('/points/notifications?limit=5').set(as('fan'))).body.items).toHaveLength(5);
        expect((await request(app).get('/points/notifications').set(as('fan'))).body.items).toHaveLength(30);
    });
});

describe('GET /points/quests', () => {
    test('the week\'s quests with progress', async () => {
        const res = await request(app).get('/points/quests?user=Fan');
        expect(res.status).toBe(200);
        expect(res.body.week).toMatch(/^\d{4}-W\d{2}$/);
        expect(res.body.quests).toHaveLength(3);
        expect(res.body.quests[0]).toMatchObject({ progress: 0, done: false, points: 300 });
        expect(res.body.quests[0].title_key).toBe(`wallet.points.quests.${res.body.quests[0].id}`);
    });

    test('a done quest that was not paid pays on the read', async () => {
        process.env.POINTS_QUESTS = 'finish3';
        try {
            const now = Date.now();
            for (let i = 0; i < 3; i += 1) {
                await db().collection('points-awards').insertOne({ id: `finish:fan:bob/v${i}`, user: 'fan', kind: 'finish', ref: `bob/v${i}`, amount: 5, at: new Date(now) });
            }
            const res = await request(app).get('/points/quests?user=fan');
            expect(res.body.quests[0]).toMatchObject({ id: 'finish3', progress: 3, done: true });
            expect(fake.state.rows.filter((r) => r.kind === 'quest').map((r) => r.ref)).toEqual(['finish3']);
        } finally {
            delete process.env.POINTS_QUESTS;
        }
    });

    test('a Hive account is needed', async () => {
        expect((await request(app).get('/points/quests?user=guest-123')).status).toBe(400);
        expect((await request(app).get('/points/quests')).status).toBe(400);
        expect((await request(app).get(`/points/quests?user=${'a'.repeat(17)}`)).status).toBe(400);
    });
});

describe('GET /points/events', () => {
    afterAll(() => { delete process.env.POINTS_DOUBLE_WINDOWS; });

    test('whether double points are on, cached a minute', async () => {
        const off = await request(app).get('/points/events');
        expect(off.body).toEqual({ double: { active: false } });
        expect(off.headers['cache-control']).toBe('public, max-age=60');
        const end = new Date(Date.now() + 3600000).toISOString();
        process.env.POINTS_DOUBLE_WINDOWS = `${new Date(Date.now() - 60000).toISOString()}/${end}`;
        expect((await request(app).get('/points/events')).body).toEqual({ double: { active: true, until: end } });
    });
});

describe('GET /points/awards/config', () => {
    afterEach(() => { delete process.env.MEMBERSHIPS_ENABLED; delete process.env.SUBS_CONTRACT_ID; });

    test('every kind with its amounts and limits, and the capability flags', async () => {
        const res = await request(app).get('/points/awards/config');
        expect(res.headers['cache-control']).toBe('public, max-age=300');
        expect(res.body).toMatchObject({
            login: 1, rank: 100, remix: 100, remixPerDay: 3,
            kinds: {
                login: 1, first5: 10, vodtime: { perUnit: 2, maxPerDay: 120 }, tip: { amount: 100, perHbd: 100, max: 2000 },
                streak: { amounts: { 7: 20, 30: 100 } }, reach: { amount: 100, minViewers: 20 }, quest: 300, pwa: 50,
            },
            double: { factor: 2 },
            quests: { points: 300, perWeek: 3 },
            transfer: { min: 1, max: 10000000 },
            memberships: false,
        });
    });

    test('memberships: true only with MEMBERSHIPS_ENABLED and SUBS_CONTRACT_ID', async () => {
        const flag = async () => (await request(app).get('/points/awards/config')).body.memberships;
        process.env.MEMBERSHIPS_ENABLED = 'true';
        expect(await flag()).toBe(false);
        process.env.SUBS_CONTRACT_ID = 'vsc1subs';
        expect(await flag()).toBe(true);
        process.env.MEMBERSHIPS_ENABLED = 'false';
        expect(await flag()).toBe(false);
    });
});

describe('POST /points/awards', () => {
    const send = (headers, awardsList = [{ id: 'rank:2026-11:streams', user: 'fan', kind: 'rank' }]) => request(app)
        .post('/points/awards').set(headers).send({ awards: awardsList });
    const internal = { 'x-points-internal': SECRET };

    test('needs the internal secret; 404 without one configured', async () => {
        expect((await send({})).status).toBe(401);
        expect((await send({ 'x-points-internal': 'wrong' })).status).toBe(401);
        const ok = await send(internal);
        expect(ok.status).toBe(200);
        expect(ok.body.results).toEqual([{ id: 'rank:2026-11:streams', awarded: true, points: 100 }]);
        expect(await fake.points.pointsBalance('fan')).toBe(fake.POINTS_START + 100);
        delete process.env.POINTS_INTERNAL_SECRET;
        expect((await send(internal)).status).toBe(404);
    });

    test('only the finders\' kinds come from outside (a login is the site\'s)', async () => {
        for (const kind of ['login', 'collab', 'pwa', 'quest', 'streak']) {
            expect((await send(internal, [{ id: `${kind}:fan:2026-11-26`, user: 'fan', kind }])).status).toBe(400);
        }
    });

    test('the new kinds, with units', async () => {
        const res = await send(internal, [
            { id: 'vodtime:fan:2026-11-25', user: 'fan', kind: 'vodtime', units: 45 },
            { id: 'finish:fan:alice/stream-vod', user: 'fan', kind: 'finish', ref: 'alice/stream-vod' },
            { id: 'tip:lnd-abcdef', user: 'fan', kind: 'tip', ref: 'alice', units: 1000 },
            { id: 'first:fan:stream', user: 'fan', kind: 'first' },
        ]);
        expect(res.status).toBe(200);
        expect(res.body.results.map((r) => r.points ?? r.reason)).toEqual([90, 5, 200, 'invalid']);
        expect(await fake.points.pointsBalance('fan')).toBe(fake.POINTS_START + 295);
    });

    test('malformed bodies are 400', async () => {
        const bad = [
            { id: 'listen:fan:2026-11-25', user: 'fan', kind: 'listen', units: 2.5 },
            { id: 'listen:fan:2026-11-25', user: 'fan', kind: 'listen', units: -1 },
            { id: 'listen:fan:2026-11-25', user: 'fan', kind: 'listen', ref: 5 },
            { id: 'x'.repeat(301), user: 'fan', kind: 'listen' },
            { id: 'a', user: 'a'.repeat(17), kind: 'listen' },
            null,
            ['not', 'an', 'object'],
        ];
        for (const item of bad) expect((await send(internal, [item])).status).toBe(400);
        expect((await request(app).post('/points/awards').set(internal).send({})).status).toBe(400);
        const many = Array.from({ length: 201 }, (_, i) => ({ id: `rank:2026-11:b${i}`, user: 'fan', kind: 'rank' }));
        expect((await send(internal, many)).status).toBe(400);
    });

    test('readAwards keeps only the known fields', () => {
        const { readAwards } = require('../../routes/pointsAwards');
        expect(readAwards({ awards: [{ id: 'a', user: 'b', kind: 'tag', extra: 1 }] })).toEqual([{ id: 'a', user: 'b', kind: 'tag' }]);
    });
});

describe('a read replica (ENABLE_MONGO_WRITES=false)', () => {
    test('the writes are 503, the reads work and pay nothing', async () => {
        await jest.isolateModulesAsync(async () => {
            process.env.ENABLE_MONGO_WRITES = 'false';
            try {
                const ro = buildApp(['/', require('../../routes/pointsAwards')]);
                expect((await request(ro).post('/points/daily').set(as('fan'))).status).toBe(503);
                expect((await request(ro).post('/points/pwa').set(as('fan'))).status).toBe(503);
                expect((await request(ro).post('/points/awards').set('x-points-internal', SECRET)
                    .send({ awards: [{ id: 'rank:2026-11:streams', user: 'fan', kind: 'rank' }] })).status).toBe(503);
                expect((await request(ro).get('/points/quests?user=fan')).status).toBe(200);
            } finally {
                delete process.env.ENABLE_MONGO_WRITES;
            }
        });
        expect(fake.state.rows).toHaveLength(0);
    });
});
