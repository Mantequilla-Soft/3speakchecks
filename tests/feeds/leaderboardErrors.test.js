/**
 * routes/leaderboard.js when the database fails: every board answers a 500
 * with its own short error (and logs it), never a crash or a stack trace.
 */
jest.mock('../../utils/db', () => ({ getDb: () => { throw new Error('db down'); } }));

const request = require('supertest');
const { buildApp } = require('../helpers/app');

const app = buildApp(['/', require('../../routes/leaderboard')]);
const get = (path, query = {}) => request(app).get(path).query(query);

let logged;
beforeEach(() => { logged = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { logged.mockRestore(); });

describe('the leaderboard routes when the database fails', () => {
    test.each([
        ['/leaderboard', { window: '7d', metric: 'video_uploads' }, 'Failed to load leaderboard'],
        ['/leaderboard', { window: '30d', metric: 'points_balance' }, 'Failed to load leaderboard'],
        ['/leaderboard/summary', { window: '7d' }, 'Failed to load leaderboard summary'],
        ['/leaderboard/user/alice', { window: '7d' }, 'Failed to load user leaderboard stats'],
        ['/leaderboard/topics', {}, 'Failed to load topics'],
        ['/leaderboard/topic', { topic: 'gaming', window: '7d' }, 'Failed to load topic leaderboard'],
        ['/leaderboard/badges/alice', {}, 'Failed to load leaderboard badges'],
    ])('%s %o: 500 "%s"', async (path, query, error) => {
        const res = await get(path, query);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, error });
        expect(logged).toHaveBeenCalledWith(expect.stringContaining('error:'), 'db down');
    });
});
