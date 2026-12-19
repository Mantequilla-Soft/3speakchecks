/**
 * A channel's Content tab in another order (utils/channelSort.js):
 * `?sort=` on /api/my-videos (videos, stream recordings) and /shorts/:username.
 * Date, views and title come from the docs; votes, rewards and comments from the
 * video-stats cache, with posts it never held read from Hive right then and
 * stored. Hive is stubbed (fetchHiveVideoStats).
 */
jest.mock('../../utils/hive', () => ({
  ...require('./_hiveMock').create(),
  fetchHiveVideoStats: jest.fn(),
}));

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const F = require('./_fixtures');
const hive = require('../../utils/hive');
const { parseChannelSort } = require('../../utils/channelSort');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/user')], ['/', require('../../routes/shorts')]);
const get = (path, query = {}) => request(app).get(path).query(query);
const videos = () => db().collection('videos');
const embeds = () => db().collection('embed-video');
const statsRows = () => db().collection('video-stats');
const cached = (key, s) => ({ _id: key, reward: 0, votes: 0, comments: 0, updatedAt: new Date(), ...s });

beforeEach(async () => {
  F.pinClock();
  hive.__reset();
  hive.fetchHiveVideoStats.mockResolvedValue(new Map());
  await F.resetFeedCaches(db());
});
afterEach(() => jest.useRealTimers());

describe('parseChannelSort', () => {
  test('known sorts, any case; anything else is newest', () => {
    expect(parseChannelSort('Views')).toBe('views');
    expect(parseChannelSort(' title ')).toBe('title');
    expect(parseChannelSort('popular')).toBe('newest');
    expect(parseChannelSort(undefined)).toBe('newest');
    expect(parseChannelSort({ $ne: 'x' })).toBe('newest');
  });
});

describe('GET /api/my-videos?sort=', () => {
  const myVideos = (query) => get('/api/my-videos', { username: 'cre', ...query });

  beforeEach(async () => {
    await videos().insertOne(F.legacyVideo({ owner: 'cre', permlink: 'old-one', title: 'banana 10', created: F.daysAgo(3), views: 50 }));
    await embeds().insertMany([
      F.embedVideo({ owner: 'cre', permlink: 'mid', hive_title: 'Äpfel', createdAt: F.daysAgo(2), views: 900 }),
      F.embedVideo({ owner: 'cre', permlink: 'new', hive_title: 'banana 9', createdAt: F.daysAgo(1), views: 50 }),
    ]);
  });

  test('newest first by default, the order echoed, views on every card', async () => {
    const res = await myVideos({}).expect(200);
    expect(F.permlinks(res.body.data.videos)).toEqual(['hive-new', 'hive-mid', 'old-one']);
    expect(res.body.data.sort).toBe('newest');
    expect(res.body.data.videos.map((v) => v.views)).toEqual([50, 900, 50]);
  });

  test('oldest, views (ties newest first) and title (accents, case and numbers)', async () => {
    const order = async (sort) => F.permlinks((await myVideos({ sort }).expect(200)).body.data.videos);
    expect(await order('oldest')).toEqual(['old-one', 'hive-mid', 'hive-new']);
    expect(await order('views')).toEqual(['hive-mid', 'hive-new', 'old-one']);
    expect(await order('title')).toEqual(['hive-mid', 'hive-new', 'old-one']);
  });

  test('votes, rewards, comments from the cache; the page carries those numbers', async () => {
    await statsRows().insertMany([
      cached('cre/old-one', { votes: 30, reward: 1.5, comments: 2 }),
      cached('cre/hive-mid', { votes: 10, reward: 9.25, comments: 0 }),
      cached('cre/hive-new', { votes: 20, reward: 0, comments: 7 }),
    ]);
    const res = await myVideos({ sort: 'votes' }).expect(200);
    expect(F.permlinks(res.body.data.videos)).toEqual(['old-one', 'hive-new', 'hive-mid']);
    expect(res.body.data.videos[0].stats).toMatchObject({ num_votes: 30, total_hive_reward: 1.5, num_comments: 2, has_stats: true });
    expect(F.permlinks((await myVideos({ sort: 'rewards' }).expect(200)).body.data.videos)).toEqual(['hive-mid', 'old-one', 'hive-new']);
    expect(F.permlinks((await myVideos({ sort: 'comments' }).expect(200)).body.data.videos)).toEqual(['hive-new', 'old-one', 'hive-mid']);
    expect(hive.fetchHiveVideoStats).not.toHaveBeenCalled();
  });

  test('posts the cache never held are read from Hive once and stored', async () => {
    await statsRows().insertOne(cached('cre/hive-mid', { votes: 10 }));
    hive.fetchHiveVideoStats.mockResolvedValue(new Map([
      ['cre/old-one', { reward: 0, votes: 40, comments: 0 }],
      ['cre/hive-new', { reward: 0, votes: 5, comments: 0 }],
    ]));
    const res = await myVideos({ sort: 'votes' }).expect(200);
    expect(F.permlinks(res.body.data.videos)).toEqual(['old-one', 'hive-mid', 'hive-new']);
    expect(hive.fetchHiveVideoStats).toHaveBeenCalledTimes(1);
    expect(hive.fetchHiveVideoStats.mock.calls[0][0].map((a) => `${a.author}/${a.permlink}`).sort())
      .toEqual(['cre/hive-new', 'cre/old-one']);
    expect(await statsRows().countDocuments()).toBe(3);
  });

  test('Hive down: what it could not read sorts as zero, the list still comes', async () => {
    await statsRows().insertOne(cached('cre/hive-mid', { comments: 3 }));
    hive.fetchHiveVideoStats.mockRejectedValue(new Error('hive down'));
    const res = await myVideos({ sort: 'comments' }).expect(200);
    expect(F.permlinks(res.body.data.videos)).toEqual(['hive-mid', 'hive-new', 'old-one']);
  });

  test('paged after sorting', async () => {
    const res = await myVideos({ sort: 'views', limit: 1, offset: 1 }).expect(200);
    expect(res.body.data).toMatchObject({ total: 3, offset: 1, sort: 'views' });
    expect(F.permlinks(res.body.data.videos)).toEqual(['hive-new']);
  });
});

describe('GET /shorts/:username?sort=', () => {
  const shortsOf = (query) => get('/shorts/cre', query);
  const order = (res) => res.body.shorts.map((s) => s.permlink);

  beforeEach(async () => {
    await embeds().insertMany([
      F.shortVideo({ owner: 'cre', permlink: 's-old', embed_title: 'zebra', createdAt: F.daysAgo(3), views: 5 }),
      F.shortVideo({ owner: 'cre', permlink: 's-mid', embed_title: 'mango', hive_body: '## Apple pie\nthe rest', createdAt: F.daysAgo(2), views: 80 }),
      F.shortVideo({ owner: 'cre', permlink: 's-new', embed_title: 'kiwi', createdAt: F.daysAgo(1), views: 20 }),
    ]);
  });

  test('newest first by default, echoed', async () => {
    const res = await shortsOf({}).expect(200);
    expect(order(res)).toEqual(['s-new', 's-mid', 's-old']);
    expect(res.body.sort).toBe('newest');
  });

  test('views, oldest and title (a `## Title` line is the title)', async () => {
    expect(order(await shortsOf({ sort: 'views' }).expect(200))).toEqual(['s-mid', 's-new', 's-old']);
    expect(order(await shortsOf({ sort: 'oldest' }).expect(200))).toEqual(['s-old', 's-mid', 's-new']);
    expect(order(await shortsOf({ sort: 'title' }).expect(200))).toEqual(['s-mid', 's-new', 's-old']);
  });

  test('comments from the cache, keyed by the Hive post; paged after sorting', async () => {
    await statsRows().insertMany([
      cached('cre/snap-s-old', { comments: 9 }),
      cached('cre/snap-s-new', { comments: 4 }),
    ]);
    const first = await shortsOf({ sort: 'comments', limit: 2 }).expect(200);
    expect(order(first)).toEqual(['s-old', 's-new']);
    expect(first.body).toMatchObject({ total: 3, totalPages: 2, sort: 'comments' });
    expect(order(await shortsOf({ sort: 'comments', limit: 2, page: 2 }).expect(200))).toEqual(['s-mid']);
  });
});
