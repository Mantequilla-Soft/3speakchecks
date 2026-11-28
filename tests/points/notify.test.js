/**
 * Points in the notification bell (services/points/notify.js), ported from the
 * hangouts server's test/lib/pointsNotify.test.ts. The ledger is a stand-in
 * (tests/points/fakeCore.js); its earned() grouping is the core's to test.
 */
jest.mock('../../services/points/ledger', () => require('./fakeCore').ledger);

const fake = require('./fakeCore');
const { NOTIFY_LIMIT_MAX, QUIET_KINDS, HIDDEN_KINDS, buildNotifications, pointsNotifications } = require('../../services/points/notify');

const DAY = 24 * 60 * 60 * 1000;
// Noon UTC, so +-hours stay on the same UTC day.
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const TODAY = '2026-11-28';
const YESTERDAY = '2026-11-27';

beforeEach(() => fake.reset());
const add = (...rows) => fake.state.rows.push(...rows);
const row = fake.newRow;

describe('buildNotifications', () => {
    test('leaves the user\'s own routine earnings out (watching, chat, sign-in, tags, poll votes, finished videos) and keeps the rest', () => {
        const items = buildNotifications([
            { day: TODAY, kind: 'quest', points: 600, count: 2, at: NOW - 1000 },
            { day: TODAY, kind: 'watch', points: 120, count: 4, at: NOW - 2000 },
            { day: TODAY, kind: 'chat', points: 35, count: 3, at: NOW - 500 },
            { day: TODAY, kind: 'login', points: 1, count: 1, at: NOW - 9000 },
            { day: TODAY, kind: 'tag', points: 3, count: 3, at: NOW - 700 },
            { day: TODAY, kind: 'pollvote', points: 5, count: 1, at: NOW - 800 },
            { day: TODAY, kind: 'finish', points: 5, count: 1, at: NOW - 900 },
            { day: YESTERDAY, kind: 'listen', points: 40, count: 1, at: NOW - DAY },
            { day: TODAY, kind: 'followers', points: 500, count: 1, at: NOW - 3000, ref: '100' },
            { day: TODAY, kind: 'transfer', points: 50, count: 1, at: NOW - 4000, ref: 'alice', id: 'row-1' },
            { day: TODAY, kind: 'reply', points: 5, count: 1, at: NOW - 5000, ref: 'creator1' },
        ]);
        expect(items).toEqual([
            { id: `quest:${TODAY}`, kind: 'quest', points: 600, count: 2, at: NOW - 1000 },
            { id: `followers:${TODAY}`, kind: 'followers', points: 500, count: 1, ref: '100', at: NOW - 3000 },
            { id: 'row-1', kind: 'transfer', points: 50, count: 1, from: 'alice', at: NOW - 4000 },
            { id: `reply:${TODAY}`, kind: 'reply', points: 5, count: 1, ref: 'creator1', at: NOW - 5000 },
        ]);
    });

    test('the hidden kinds: every quiet trickle plus tag, pollvote and finish', () => {
        expect([...HIDDEN_KINDS].sort()).toEqual(['chat', 'finish', 'first5', 'listen', 'login', 'pollvote', 'stream', 'tag', 'vodtime', 'watch']);
    });

    test('gives a transfer no `from` when its ref is not an account (a collected membership)', () => {
        const [i] = buildNotifications([{ day: TODAY, kind: 'transfer', points: 9, count: 1, at: NOW, ref: 'collect:abc', id: 'r' }]);
        expect(i.from).toBeUndefined();
        const [j] = buildNotifications([{ day: TODAY, kind: 'transfer', points: 9, count: 1, at: NOW }]);
        expect(j.id).toBe(`transfer:${TODAY}:${NOW}`);
    });

    test('same time: ordered by id', () => {
        const items = buildNotifications([
            { day: TODAY, kind: 'tip', points: 1, count: 1, at: NOW },
            { day: TODAY, kind: 'quest', points: 300, count: 1, at: NOW },
        ]);
        expect(items.map((i) => i.kind)).toEqual(['quest', 'tip']);
    });

    test('quiet kinds are the trickles, real kind names', () => {
        expect([...QUIET_KINDS].sort()).toEqual(['chat', 'first5', 'listen', 'login', 'stream', 'vodtime', 'watch']);
    });
});

describe('pointsNotifications', () => {
    test('lists the newest items with ISO times and no read state', async () => {
        add(
            row('fan', 10, 'watch', NOW - 5 * 60000),
            row('fan', 4, 'chat', NOW - 4 * 60000),
            row('fan', 100, 'stream', NOW - 3 * 60000),
            row('fan', 300, 'quest', NOW - 2 * 60000, 'chat50'),
            row('fan', -2500, 'spend', NOW - 60000, 'room'),
            row('fan', 25, 'week5', NOW - 20 * 60000),
        );
        const r = await pointsNotifications('fan', 30, NOW);
        expect(Object.keys(r)).toEqual(['items']);
        expect(r.items).toEqual([
            { id: `quest:${TODAY}`, kind: 'quest', points: 300, count: 1, ref: 'chat50', at: new Date(NOW - 2 * 60000).toISOString() },
            { id: `week5:${TODAY}`, kind: 'week5', points: 25, count: 1, at: new Date(NOW - 20 * 60000).toISOString() },
        ]);
    });

    test('caps the list at `limit` (max 50, at least 1)', async () => {
        for (let i = 0; i < 60; i += 1) add(row('fan', 10 + i, 'transfer', NOW - i * 60000, `user${String(i).padStart(2, '0')}`));
        const r = await pointsNotifications('fan', 10, NOW);
        expect(r.items).toHaveLength(10);
        expect(r.items[0]).toMatchObject({ kind: 'transfer', from: 'user00', points: 10 });
        expect((await pointsNotifications('fan', 500, NOW)).items).toHaveLength(NOTIFY_LIMIT_MAX);
        expect((await pointsNotifications('fan', 0, NOW)).items).toHaveLength(30);
        expect((await pointsNotifications('fan', -3, NOW)).items).toHaveLength(1);
    });

    test('only the last 30 days', async () => {
        add(row('fan', 300, 'quest', NOW - 31 * DAY, 'old'), row('fan', 300, 'quest', NOW - 29 * DAY, 'new'));
        expect((await pointsNotifications('fan', 30, NOW)).items.map((i) => i.ref)).toEqual(['new']);
    });
});
