/**
 * The counted weekly quests (services/points/questCounters.js): comments from
 * HafSQL (a stand-in here) under someone else's published 3Speak upload, hypes
 * from `reshares`, published audio uploads from embed-audio. Real MongoDB.
 */
const mockQuery = jest.fn();
jest.mock('../../utils/hafsql', () => ({ query: (...args) => mockQuery(...args) }));
const testDb = require('../helpers/db');
const { comment, hype, audio } = require('../../services/points/questCounters');

const db = testDb.use();

// 2026-W48: Monday 2026-11-23 to Monday 2026-11-30 (UTC).
const since = Date.UTC(2026, 10, 23);
const until = Date.UTC(2026, 10, 30);
const inWeek = new Date(Date.UTC(2026, 10, 25, 12));
const before = new Date(since - 1);

beforeEach(() => mockQuery.mockReset());

describe('comment', () => {
    test('counts the comments under 3Speak uploads (videos, Shorts, audio) and asks HafSQL for the exact week', async () => {
        await db().collection('embed-video').insertMany([
            { owner: 'bob', permlink: 'asset1', hive_permlink: 'video-post', status: 'published' },
            { owner: 'bob', permlink: 'asset2', hive_permlink: 'draft-post', status: 'encoding' },
        ]);
        await db().collection('embed-audio').insertOne({ owner: 'carol', permlink: 'a1', post_permlink: 'carol/song-post', status: 'published' });
        mockQuery.mockResolvedValue([
            { root_author: 'bob', root_permlink: 'video-post' },
            { root_author: 'bob', root_permlink: 'video-post' },
            { root_author: 'carol', root_permlink: 'song-post' },
            // Not a published 3Speak upload: a draft, a plain Hive post.
            { root_author: 'bob', root_permlink: 'draft-post' },
            { root_author: 'dave', root_permlink: 'peakd-post' },
        ]);
        expect(await comment('alice', since, until)).toBe(3);
        const [sql, params] = mockQuery.mock.calls[0];
        // Replies only, not on the account's own posts, not deleted.
        expect(sql).toMatch(/author = \$1 and parent_author <> '' and root_author <> \$1 and deleted = false/);
        expect(sql).toMatch(/created >= \$2 and created < \$3/);
        expect(params).toEqual(['alice', '2026-11-23T00:00:00.000Z', '2026-11-30T00:00:00.000Z', 1000]);
    });

    test('no comments: no Mongo read needed, 0', async () => {
        mockQuery.mockResolvedValue([]);
        expect(await comment('alice', since, until)).toBe(0);
    });

    test('a HafSQL error reaches the caller (quests.js shows 0 then)', async () => {
        mockQuery.mockRejectedValue(new Error('down'));
        await expect(comment('alice', since, until)).rejects.toThrow('down');
    });
});

describe('hype', () => {
    test('the week\'s hypes of other people\'s posts', async () => {
        await db().collection('reshares').insertMany([
            { username: 'alice', author: 'bob', permlink: 'v1', reshared_at: inWeek },
            { username: 'alice', author: 'carol', permlink: 'v2', reshared_at: inWeek },
            { username: 'alice', author: 'Alice', permlink: 'own', reshared_at: inWeek },
            { username: 'alice', author: 'bob', permlink: 'old', reshared_at: before },
            { username: 'alice', author: 'bob', permlink: 'next', reshared_at: new Date(until) },
            { username: 'zed', author: 'bob', permlink: 'v1', reshared_at: inWeek },
        ]);
        expect(await hype('alice', since, until)).toBe(2);
    });
});

describe('audio', () => {
    test('the account\'s published audio posts created in the week', async () => {
        await db().collection('embed-audio').insertMany([
            { owner: 'alice', permlink: 'a1', post_permlink: 'ep-1', status: 'published', createdAt: inWeek },
            { owner: 'alice', permlink: 'a2', post_permlink: 'ep-2', status: 'processing', createdAt: inWeek },
            { owner: 'alice', permlink: 'a3', status: 'published', createdAt: inWeek },
            { owner: 'alice', permlink: 'a4', post_permlink: 'ep-0', status: 'published', createdAt: before },
            { owner: 'bob', permlink: 'b1', post_permlink: 'ep-b', status: 'published', createdAt: inWeek },
        ]);
        expect(await audio('alice', since, until)).toBe(1);
    });
});
