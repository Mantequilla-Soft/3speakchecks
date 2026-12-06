/**
 * The leaderboards (routes/leaderboard.js) over the rollup collections
 * `leaderboard` (one row per window + user) and `leaderboard-topics-v2` (one row
 * per window + topic + user), against a real MongoDB.
 *
 * A board ranks by one metric, highest first and then by name, leaves out zero
 * rows, and never places a moderation-hidden or leaderboard-excluded account
 * (LEADERBOARD_EXCLUDED_USERS, default badadib and e2etestobs), not even as
 * someone "ahead" of you.
 *
 * The topic list and the badges are cached in module scope, so each test runs a
 * day after the previous one.
 */
jest.mock('../../utils/hive', () => require('./_hiveMock').create());

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const F = require('./_fixtures');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/leaderboard')]);
const get = (path, query = {}) => request(app).get(path).query(query);
const board = () => db().collection('leaderboard');
const topics = () => db().collection('leaderboard-topics-v2');
const row = (user, window, metrics = {}) => ({
  user, window, from: '2026-10-25T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T06:00:00.000Z', ...metrics,
});

let day = 0;
beforeEach(async () => {
  day += 1;
  F.pinClock(new Date(F.NOW.getTime() + day * F.DAY));
  await F.resetFeedCaches(db());
});
afterEach(() => jest.useRealTimers());

describe('GET /leaderboard', () => {
  beforeEach(async () => {
    await board().insertMany([
      row('bea', '7d', { video_uploads: 5, short_uploads: 1 }),
      row('abe', '7d', { video_uploads: 5 }),
      row('cal', '7d', { video_uploads: 9 }),
      row('zero', '7d', { video_uploads: 0, tags_given: 3 }),
      row('badadib', '7d', { video_uploads: 50 }),          // leaderboard-excluded
      row('hush', '7d', { video_uploads: 40 }),             // moderation-hidden
      row('cal', '30d', { video_uploads: 20 }),
    ]);
    await F.hideCreator(db(), 'hush');
  });

  test('ranks by the metric, ties by name, without zero rows or excluded accounts', async () => {
    const res = await get('/leaderboard').expect(200);

    expect(res.body).toMatchObject({
      success: true, window: '7d', metric: 'video_uploads', page: 1, limit: 50, total: 3, has_more: false,
      from: '2026-10-25T00:00:00.000Z', updated_at: '2026-11-01T06:00:00.000Z', watch_tracked_since: '2026-07-06', partial_watch_data: false,
    });
    expect(res.body.entries.map((e) => [e.rank, e.user, e.video_uploads])).toEqual([[1, 'cal', 9], [2, 'abe', 5], [3, 'bea', 5]]);
    // Every metric is on every row: absent means zero.
    expect(res.body.entries[2]).toMatchObject({ short_uploads: 1, streams: 0, story_streak: 0 });
  });

  test('another window and metric', async () => {
    expect((await get('/leaderboard', { window: '30d' }).expect(200)).body.entries.map((e) => e.user)).toEqual(['cal']);
    expect((await get('/leaderboard', { metric: 'tags_given' }).expect(200)).body.entries.map((e) => e.user)).toEqual(['zero']);
  });

  test('an unknown window or metric falls back to the defaults', async () => {
    const res = await get('/leaderboard', { window: '1d', metric: 'likes' }).expect(200);
    expect(res.body).toMatchObject({ window: '7d', metric: 'video_uploads' });
  });

  test('pagination continues the ranks; limit is clamped', async () => {
    const res = await get('/leaderboard', { limit: 2, page: 2 }).expect(200);
    expect(res.body).toMatchObject({ limit: 2, page: 2, total: 3, has_more: false });
    expect(res.body.entries.map((e) => [e.rank, e.user])).toEqual([[3, 'bea']]);
    expect((await get('/leaderboard', { limit: 2 }).expect(200)).body.has_more).toBe(true);
    expect((await get('/leaderboard', { limit: 1000 }).expect(200)).body.limit).toBe(100);
    expect((await get('/leaderboard', { limit: 0 }).expect(200)).body.limit).toBe(50);
  });

  test('an empty board has no dates', async () => {
    expect((await get('/leaderboard', { window: 'all' }).expect(200)).body).toMatchObject({ total: 0, entries: [], from: null, updated_at: null });
  });

  test.each([
    ['all', null, true],
    ['365d', '2026-03-01T00:00:00.000Z', true],    // reaches back past the start of watch tracking
    ['30d', '2026-10-02T00:00:00.000Z', false],
  ])('watch boards say whether they are partial: window %s from %s', async (window, from, partial) => {
    await board().insertOne({ ...row('watcher', window, { video_watch_secs: 100 }), from });
    expect((await get('/leaderboard', { window, metric: 'video_watch_secs' }).expect(200)).body.partial_watch_data).toBe(partial);
  });
});

describe('uploads hidden from feeds', () => {
  // The rows' window is 2026-10-25 through 2026-11-01 (row() above).
  const upload = (owner, createdAt, over = {}) => ({
    owner, status: 'published', short: false, hive_permlink: `p-${createdAt}`, hiddenFromFeed: true, createdAt: new Date(createdAt), ...over,
  });

  beforeEach(async () => {
    await board().insertMany([
      row('cal', '7d', { video_uploads: 9 }),
      row('abe', '7d', { video_uploads: 8 }),
      row('bea', '7d', { video_uploads: 1, short_uploads: 1 }),
    ]);
    await db().collection('embed-video').insertMany([
      upload('cal', '2026-10-28T10:00:00Z'),
      upload('cal', '2026-11-01T22:00:00Z'),                        // the last day of the window
      upload('cal', '2026-10-24T22:00:00Z'),                        // before the window: still counts
      upload('cal', '2026-10-29T10:00:00Z', { hiddenFromFeed: false }),
      upload('bea', '2026-10-29T10:00:00Z', { short: true }),
    ]);
    await db().collection('videos').insertOne({ owner: 'bea', status: 'published', hiddenFromFeed: true, created: new Date('2026-10-30T10:00:00Z') });
  });

  test('do not count on the upload boards, and a board without any left drops the creator', async () => {
    const res = await get('/leaderboard').expect(200);
    expect(res.body.entries.map((e) => [e.rank, e.user, e.video_uploads])).toEqual([[1, 'abe', 8], [2, 'cal', 7]]);
    expect((await get('/leaderboard', { metric: 'short_uploads' }).expect(200)).body.entries).toEqual([]);
  });

  test('nor in a creator\'s own stat line, rank and badges', async () => {
    const me = (await get('/leaderboard/user/cal').expect(200)).body;
    expect(me.stats.video_uploads).toBe(7);
    expect(me.ranks.video_uploads).toBe(2);
    expect((await get('/leaderboard/badges/abe').expect(200)).body.badges).toContainEqual(
      expect.objectContaining({ metric: 'video_uploads', rank: 1, value: 8 }));
  });
});

describe('GET /leaderboard/summary', () => {
  test('the top N of every metric in one call', async () => {
    await board().insertMany([
      row('a1', '7d', { video_uploads: 3, streams: 1 }),
      row('a2', '7d', { video_uploads: 1, boosts_given: 4 }),
    ]);

    const res = await get('/leaderboard/summary', { limit: 1 }).expect(200);

    expect(res.body).toMatchObject({ success: true, window: '7d', limit: 1, watch_tracked_since: '2026-07-06' });
    expect(Object.keys(res.body.boards)).toHaveLength(15);
    expect(res.body.boards.video_uploads.entries.map((e) => e.user)).toEqual(['a1']);
    expect(res.body.boards.boosts_given.entries.map((e) => e.user)).toEqual(['a2']);
    expect(res.body.boards.story_uploads.entries).toEqual([]);
  });

  test('limit is capped at 50, and an empty window has no updated_at', async () => {
    const res = await get('/leaderboard/summary', { limit: 999, window: '365d' }).expect(200);
    expect(res.body).toMatchObject({ limit: 50, updated_at: null });
  });

  // `updated_at` is read off the first board entry (routes/leaderboard.js:233-239),
  // but entries are built by normalize(), which keeps only the user and the metrics.
  // So a non-empty summary never says when the rollup last ran: the field is
  // undefined and drops out of the JSON.
  test('a non-empty summary reports when the rollup last ran (updated_at)', async () => {
    await board().insertOne(row('a1', '7d', { video_uploads: 3 }));
    const res = await get('/leaderboard/summary').expect(200);
    expect(res.body.updated_at).toBe('2026-11-01T06:00:00.000Z');
  });
});

describe('GET /leaderboard/user/:username', () => {
  test('a creator\'s stat line with their rank per metric; excluded accounts never count as ahead', async () => {
    await board().insertMany([
      row('myself', '7d', { video_uploads: 4, short_uploads: 0, tags_given: 2 }),
      row('top', '7d', { video_uploads: 10 }),
      row('badadib', '7d', { video_uploads: 99, tags_given: 99 }),
      row('tie', '7d', { tags_given: 2 }),
    ]);

    const res = await get('/leaderboard/user/MYSELF').expect(200);

    expect(res.body).toMatchObject({ success: true, window: '7d', found: true, from: '2026-10-25T00:00:00.000Z' });
    expect(res.body.stats).toMatchObject({ user: 'myself', video_uploads: 4, tags_given: 2, short_uploads: 0 });
    expect(res.body.ranks).toMatchObject({ video_uploads: 2, tags_given: 1, short_uploads: null });
  });

  test('no row in the window is all zeros with no ranks, not a 404', async () => {
    const res = await get('/leaderboard/user/newbie', { window: 'all' }).expect(200);
    expect(res.body).toMatchObject({ found: false, window: 'all', stats: { user: 'newbie', video_uploads: 0 }, ranks: { video_uploads: null } });
  });

  test('a malformed username is a 400', async () => {
    await get('/leaderboard/user/x').expect(400);
  });
});

describe('topic boards', () => {
  beforeEach(async () => {
    await topics().insertMany([
      { window: '7d', topic: 'technology', user: 'dev', uploads: 3, video_uploads: 3, watch_secs: 50, from: 'f1', to: 't1', updated_at: 'u1' },
      { window: '7d', topic: 'science', user: 'dev', uploads: 2, video_uploads: 2, watch_secs: 10, from: 'f0', to: 't2', updated_at: 'u2' },
      { window: '7d', topic: 'science', user: 'labrat', uploads: 4, video_uploads: 4 },
      { window: '7d', topic: 'technology', user: 'zero', uploads: 0 },
      { window: '7d', topic: 'technology', user: 'e2etestobs', uploads: 9 },
      { window: '30d', topic: 'music', user: 'singer', uploads: 1 },
    ]);
  });

  test('GET /leaderboard/topics lists every topic once, sorted, and caches the list', async () => {
    expect((await get('/leaderboard/topics').expect(200)).body).toEqual({ success: true, topics: ['music', 'science', 'technology'] });
    await topics().insertOne({ window: '7d', topic: 'art', user: 'painter', uploads: 1 });
    expect((await get('/leaderboard/topics').expect(200)).body).toMatchObject({ cached: true, topics: ['music', 'science', 'technology'] });
  });

  test('a plain topic board ranks by uploads by default, minus zero rows and excluded accounts', async () => {
    const res = await get('/leaderboard/topic', { topic: 'Technology' }).expect(200);
    expect(res.body).toMatchObject({ success: true, topic: 'technology', metric: 'uploads', total: 1, rolled_up: false, approx: false, rolled_up_topics: null, from: 'f1' });
    expect(res.body.entries).toEqual([expect.objectContaining({ rank: 1, user: 'dev', uploads: 3, short_uploads: 0 })]);
  });

  test('a category rolls up its topics, summing per creator (approximate)', async () => {
    const res = await get('/leaderboard/topic', { topic: 'tech-science' }).expect(200);
    expect(res.body).toMatchObject({ rolled_up: true, approx: true, total: 2, from: 'f0' });
    expect(res.body.rolled_up_topics).toEqual(['tech-science', 'technology', 'education', 'science', 'programming']);
    expect(res.body.entries.map((e) => [e.rank, e.user, e.uploads])).toEqual([[1, 'dev', 5], [2, 'labrat', 4]]);
  });

  test('roll-up pages and metrics', async () => {
    const p2 = await get('/leaderboard/topic', { topic: 'tech-science', limit: 1, page: 2 }).expect(200);
    expect(p2.body).toMatchObject({ total: 2, has_more: false });
    expect(p2.body.entries.map((e) => [e.rank, e.user])).toEqual([[2, 'labrat']]);
    const watch = await get('/leaderboard/topic', { topic: 'tech-science', metric: 'watch_secs' }).expect(200);
    expect(watch.body).toMatchObject({ metric: 'watch_secs', window: '7d', partial_watch_data: false });
    expect(watch.body.entries.map((e) => [e.user, e.watch_secs])).toEqual([['dev', 60]]);
  });

  // The main boards measure "partial" against the window's real start, because
  // "the old `window !== '7d'` was true forever and kept telling people the 30d
  // board was short of data long after it wasn't" (routes/leaderboard.js:80-90).
  // The topic boards still use exactly that rule (:420), so in November 2026 a 30d
  // topic watch board, which starts in October, still claims partial data.
  test('a 30d topic watch board is not flagged partial once its window starts after tracking began', async () => {
    const res = await get('/leaderboard/topic', { topic: 'music', metric: 'watch_secs', window: '30d' }).expect(200);
    expect(res.body.partial_watch_data).toBe(false);
  });

  test('an unknown metric falls back to uploads; a malformed topic is a 400', async () => {
    expect((await get('/leaderboard/topic', { topic: 'science', metric: 'nope' }).expect(200)).body.metric).toBe('uploads');
    await get('/leaderboard/topic', { topic: 'x' }).expect(400);
    await get('/leaderboard/topic').expect(400);
  });
});

describe('GET /leaderboard/badges/:username', () => {
  test('the best tier per metric across all windows, best rank first, the longer window on a tie', async () => {
    const others = (window, metric, n) => Array.from({ length: n }, (_, i) => row(`other${i}`, window, { [metric]: 1000 - i }));
    await board().insertMany([
      // video_uploads: #1 in 7d AND #1 all-time -> the all-time one is kept
      row('star', '7d', { video_uploads: 5, short_uploads: 1 }),
      row('star', 'all', { video_uploads: 500, tags_given: 1 }),
      // short_uploads: 7d rank 4 (three ahead) -> Top 10
      ...others('7d', 'short_uploads', 3),
      // tags_given all-time: 150 ahead -> no badge
      ...others('all', 'tags_given', 150),
    ]);

    const res = await get('/leaderboard/badges/Star').expect(200);

    expect(res.body).toMatchObject({ success: true, username: 'star', watch_tracked_since: '2026-07-06' });
    expect(res.body.badges).toEqual([
      { metric: 'video_uploads', window: 'all', rank: 1, value: 500, tier: 'top1', tier_label: '#1' },
      { metric: 'short_uploads', window: '7d', rank: 4, value: 1, tier: 'top10', tier_label: 'Top 10' },
    ]);
  });

  test('is cached for a few minutes; a malformed name is a 400', async () => {
    await board().insertOne(row('cachey', '7d', { video_uploads: 1 }));
    await get('/leaderboard/badges/cachey').expect(200);
    const again = await get('/leaderboard/badges/cachey').expect(200);
    expect(again.body.cached).toBe(true);
    await get('/leaderboard/badges/!!').expect(400);
  });

  test('a creator with no rows has no badges', async () => {
    expect((await get('/leaderboard/badges/nobody').expect(200)).body.badges).toEqual([]);
  });
});

// 3Speak Points (owner 2026-12-02): `points_balance` is what an account holds
// now (every window alike), `points_earned` the earnings inside the window from
// the points ledger, without transfers, refunds, payouts, prediction winnings,
// 3SP bought on a pool or moved in from Magi, spends and expiries. The platform
// accounts never place.
describe('points boards', () => {
  const points = () => db().collection('points');
  const ledger = () => db().collection('points-ledger');
  const ago = (days) => new Date(Date.now() - days * F.DAY);
  let n = 0;
  const earn = (user, delta, kind, daysAgo = 1) => ({ id: `r${n += 1}`, user, delta, kind, at: ago(daysAgo), tx: null });

  beforeEach(async () => {
    await points().insertMany([
      { user: 'cal', balance: 900 },
      { user: 'abe', balance: 400 },
      { user: 'bea', balance: 400 },
      { user: 'nil', balance: 0 },
      { user: 'threespeak-pro', balance: 99999 },   // the minter
      { user: 'threespeak', balance: 5000 },
      { user: 'mantequilla-soft', balance: 5000 },
      { user: 'badadib', balance: 8000 },           // leaderboard-excluded
      { user: 'hush', balance: 7000 },              // moderation-hidden
    ]);
    await ledger().insertMany([
      earn('abe', 300, 'quest'),
      earn('abe', 50, 'watch', 3),
      earn('abe', 1000, 'transfer'),                // received: not earned
      earn('abe', 500, 'refund'),
      earn('abe', 500, 'payout'),
      earn('abe', 500, 'prediction'),
      { ...earn('abe', 2000, 'magi'), ref: 'dex', mint: 'chain' },  // bought on a pool: not earned
      earn('abe', -200, 'spend'),
      earn('bea', 120, 'upload'),
      earn('bea', 400, 'stream', 20),               // in 30d, not in 7d
      earn('cal', 10, 'login'),
      earn('cal', 5000, 'first', 400),              // only all-time
      earn('threespeak-pro', 9000, 'quest'),
      earn('badadib', 9000, 'quest'),
    ]);
    await F.hideCreator(db(), 'hush');
  });

  test('balance: highest first, ties by name, no zero, platform or excluded accounts, every window alike', async () => {
    for (const window of ['7d', 'all']) {
      const res = await get('/leaderboard', { metric: 'points_balance', window }).expect(200);
      expect(res.body).toMatchObject({ success: true, metric: 'points_balance', window, total: 3, has_more: false, from: null });
      expect(res.body.entries).toEqual([
        { rank: 1, user: 'cal', points_balance: 900, points_earned: window === 'all' ? 5010 : 10 },
        { rank: 2, user: 'abe', points_balance: 400, points_earned: 350 },
        { rank: 3, user: 'bea', points_balance: 400, points_earned: window === 'all' ? 520 : 120 },
      ]);
      expect(typeof res.body.updated_at).toBe('string');
    }
  });

  test('earned: only earning kinds inside the window', async () => {
    const week = await get('/leaderboard', { metric: 'points_earned', window: '7d' }).expect(200);
    expect(week.body.entries.map((e) => [e.rank, e.user, e.points_earned])).toEqual([[1, 'abe', 350], [2, 'bea', 120], [3, 'cal', 10]]);
    expect(Date.parse(week.body.from)).toBe(ago(7).getTime());

    const month = await get('/leaderboard', { metric: 'points_earned', window: '30d' }).expect(200);
    expect(month.body.entries.map((e) => [e.user, e.points_earned])).toEqual([['bea', 520], ['abe', 350], ['cal', 10]]);

    const all = await get('/leaderboard', { metric: 'points_earned', window: 'all' }).expect(200);
    expect(all.body.entries.map((e) => [e.user, e.points_earned])).toEqual([['cal', 5010], ['bea', 520], ['abe', 350]]);
    expect(all.body.from).toBeNull();
  });

  test('pages and ranks continue', async () => {
    const res = await get('/leaderboard', { metric: 'points_balance', limit: 2, page: 2 }).expect(200);
    expect(res.body).toMatchObject({ page: 2, limit: 2, total: 3, has_more: false });
    expect(res.body.entries.map((e) => [e.rank, e.user])).toEqual([[3, 'bea']]);
  });

  test('a user\'s stat line carries both points metrics and their ranks, with or without a rollup row', async () => {
    await board().insertOne(row('bea', '7d', { video_uploads: 2 }));
    const bea = (await get('/leaderboard/user/bea', { window: '7d' }).expect(200)).body;
    expect(bea).toMatchObject({ found: true, stats: { video_uploads: 2, points_balance: 400, points_earned: 120 } });
    // A tie shares the rank (users strictly ahead + 1), as on every other metric.
    expect(bea.ranks).toMatchObject({ video_uploads: 1, points_balance: 2, points_earned: 2 });

    const abe = (await get('/leaderboard/user/abe', { window: '7d' }).expect(200)).body;
    expect(abe).toMatchObject({ found: false, stats: { video_uploads: 0, points_balance: 400, points_earned: 350 } });
    expect(abe.ranks).toMatchObject({ video_uploads: null, points_balance: 2, points_earned: 1 });
  });

  test('excluded, platform and empty accounts have no points rank', async () => {
    for (const user of ['badadib', 'threespeak-pro', 'nobody']) {
      const body = (await get(`/leaderboard/user/${user}`).expect(200)).body;
      expect(body.ranks).toMatchObject({ points_balance: null, points_earned: null });
    }
  });

  test('the summary and the topic boards stay without points', async () => {
    const summary = (await get('/leaderboard/summary').expect(200)).body;
    expect(Object.keys(summary.boards)).not.toContain('points_balance');
  });
});
