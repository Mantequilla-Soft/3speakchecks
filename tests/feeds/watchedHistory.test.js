/**
 * GET /feeds/watched/:username (routes/watchedFeed.js) against a real MongoDB:
 * a viewer's watch history as feed cards, with Videos / Shorts / Audio tabs.
 *
 * Rows written before the playlists service knew what it was recording carry no
 * `short` / `audio` flag; the route settles each one ONCE from our own collections,
 * and never overwrites a flag the player sent. (tests/watchedFeed.test.js covers
 * the audio split with a hand-written fake; this proves the real queries.)
 */
jest.mock('../../utils/hive', () => require('./_hiveMock').create());

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const F = require('./_fixtures');

const db = testDb.use();
const app = buildApp(['/feeds', require('../../routes/watchedFeed')]);
const watchedFeed = (user, query = {}) => request(app).get(`/feeds/watched/${user}`).query(query);
const history = () => db().collection('watch_history');
const row = (permlink, author, hoursAgo, over = {}) => F.watched('fan', author, permlink, { last_watched_at: F.hoursAgo(hoursAgo), ...over });

beforeEach(async () => {
  F.pinClock();
  await F.resetFeedCaches(db());
});
afterEach(() => jest.useRealTimers());

describe('input', () => {
  test('a username longer than 64 characters is a 400', async () => {
    await watchedFeed('x'.repeat(65)).expect(400);
  });

  test('an empty history is an empty first page', async () => {
    expect((await watchedFeed('fan').expect(200)).body).toEqual({
      success: true, page: 1, limit: 20, total: 0, totalPages: 1, counts: { videos: 0, shorts: 0, audio: 0 }, videos: [],
    });
  });
});

describe('only the viewer reads their history (utils/privateReads.js)', () => {
  const { hiveAccount, fakeHiveChain } = require('../helpers/hive');
  const threespeak = hiveAccount('threespeak');
  const vouchFor = (user, ts = Date.now()) => ({
    'X-Points-User': user,
    'X-Points-Signature': threespeak.sign(`3speak-podcasts|progress-vouch|${user}|session|${ts}`),
    'X-Points-Timestamp': String(ts),
  });
  let warn;
  beforeEach(async () => {
    fakeHiveChain([threespeak]);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    require('../../utils/privateReads')._test.reset();
    await db().collection('embed-video').insertOne(F.embedVideo({ owner: 'cr', permlink: 'long-asset' }));
    await history().insertOne(row('hive-long-asset', 'cr', 1));
  });
  afterEach(() => { delete process.env.PRIVATE_READS_PROOF; });

  test('enforced: without the viewer\'s vouch it is a 401, and no row is touched', async () => {
    process.env.PRIVATE_READS_PROOF = 'enforce';
    for (const headers of [{}, vouchFor('other')]) {
      const res = await watchedFeed('fan').set(headers).expect(401);
      expect(res.body).toEqual({ message: expect.any(String), code: 'proof_required' });
    }
    expect((await history().findOne()).short).toBeUndefined();
  });

  test('enforced: the viewer\'s own vouch reads it', async () => {
    process.env.PRIVATE_READS_PROOF = 'enforce';
    const res = await watchedFeed('fan').set(vouchFor('fan')).expect(200);
    expect(res.body.total).toBe(1);
  });

  test('logged (the default): answered as before, and logged', async () => {
    expect((await watchedFeed('fan').expect(200)).body.total).toBe(1);
    expect(warn).toHaveBeenCalledWith('[private-read] GET /feeds/watched/:username for @fan without proof (logged)');
  });
});

describe('classifying unflagged rows', () => {
  test('shorts and audio are recognised from our own collections, once, and a player-sent flag is never overwritten', async () => {
    await db().collection('embed-video').insertMany([
      F.embedVideo({ owner: 'cr', permlink: 'long-asset' }),
      F.shortVideo({ owner: 'cr', permlink: 'short-asset', hive_permlink: 'short-post' }),
    ]);
    await db().collection('embed-audio').insertOne({ owner: 'pod', permlink: 'ep1', post_permlink: 'ep1-post', title: 'Episode 1', status: 'published' });
    await db().collection('videos').insertOne(F.legacyVideo({ owner: 'leg', permlink: 'old' }));
    await history().insertMany([
      row('hive-long-asset', 'cr', 1),
      row('short-post', 'cr', 2),          // a short, by its Hive permlink
      row('ep1-post', 'pod', 3),            // an audio listen, by its Hive post
      row('old', 'leg', 4),                 // legacy predates shorts
      row('gone', 'ghost', 5),              // nothing we hold
      row('short-asset', 'cr', 6, { short: false }),   // the player said "not a short": its word stands
    ]);

    await watchedFeed('fan').expect(200);

    const flags = Object.fromEntries((await history().find().toArray()).map((r) => [r.permlink, [r.short, r.audio]]));
    expect(flags).toEqual({
      'hive-long-asset': [false, false],
      'short-post': [true, false],
      'ep1-post': [false, true],
      old: [false, false],
      gone: [false, false],
      'short-asset': [false, false],
    });
  });
});

describe('tabs', () => {
  beforeEach(async () => {
    await db().collection('embed-video').insertMany([
      F.embedVideo({ owner: 'cr', permlink: 'v1', gated: true }),
      F.embedVideo({ owner: 'cr', permlink: 'v2', hive_permlink: null, hive_title: null, originalFilename: 'raw-upload.mp4' }), // never linked to a post
      F.shortVideo({ owner: 'cr', permlink: 's1', originalFilename: 'IMG_1.mov', embed_title: null }),
    ]);
    await db().collection('embed-audio').insertOne({ owner: 'pod', permlink: 'ep', title: 'Episode', status: 'published' });
    await db().collection('videos').insertOne(F.legacyVideo({ owner: 'leg', permlink: 'old', title: 'Legacy' }));
    await history().insertMany([
      row('hive-v1', 'cr', 1, { watch_count: 3 }),
      row('v2', 'cr', 2),
      row('s1', 'cr', 3, { short: true }),
      row('ep', 'pod', 4, { audio: true }),
      row('old', 'leg', 30),
    ]);
  });

  test('all tabs, newest watch first, each in the card shape its tab renders', async () => {
    const res = await watchedFeed('fan').expect(200);

    expect(res.body).toMatchObject({ total: 5, counts: { videos: 3, shorts: 1, audio: 1 } });
    expect(res.body.videos.map((v) => v._historyKey)).toEqual(['cr/hive-v1', 'cr/v2', 'cr/s1', 'pod/ep', 'leg/old']);
    const [v1, v2, s1, ep, old] = res.body.videos;
    expect(v1).toMatchObject({ permlink: 'hive-v1', author: 'cr', gated: true, watch_count: 3, watched_at: Math.floor(F.hoursAgo(1).getTime() / 1000) });
    expect(v2).toMatchObject({ permlink: 'v2', title: '', _unlinked: true });   // never the upload's filename
    expect(s1).toMatchObject({ permlink: 's1', author: 'cr', title: 'IMG_1.mov', _short: true });
    expect(ep).toMatchObject({ title: 'Episode', _audio: true, watch_count: 1 });
    expect(old).toMatchObject({ title: 'Legacy', author: 'leg' });
  });

  test.each([
    ['videos', ['cr/hive-v1', 'cr/v2', 'leg/old'], 3],
    ['shorts', ['cr/s1'], 1],
    ['audio', ['pod/ep'], 1],
    ['bogus', ['cr/hive-v1', 'cr/v2', 'cr/s1', 'pod/ep', 'leg/old'], 5],
  ])('type=%s', async (type, keys, total) => {
    const res = await watchedFeed('fan', { type }).expect(200);
    expect(res.body.videos.map((v) => v._historyKey)).toEqual(keys);
    expect(res.body.total).toBe(total);
  });

  test('since= keeps entries last watched at or after it, and the tab counts follow', async () => {
    const since = Math.floor(F.hoursAgo(10).getTime() / 1000);
    const res = await watchedFeed('fan', { since }).expect(200);
    expect(res.body.counts).toEqual({ videos: 2, shorts: 1, audio: 1 });
    expect(res.body.videos.map((v) => v._historyKey)).not.toContain('leg/old');
  });

  test('pagination, limit capped at 50', async () => {
    const res = await watchedFeed('fan', { limit: 2, page: 2 }).expect(200);
    expect(res.body).toMatchObject({ page: 2, limit: 2, totalPages: 3 });
    expect(res.body.videos.map((v) => v._historyKey)).toEqual(['cr/s1', 'pod/ep']);
    expect((await watchedFeed('fan', { limit: 999 }).expect(200)).body.limit).toBe(50);
  });
});

describe('entries that no longer resolve', () => {
  test('a video we no longer hold, an unpublished track and an expired story are left out; counts still include them', async () => {
    await db().collection('embed-video').insertOne(F.storyVideo({ owner: 'cr', permlink: 'story', story_posted_at: F.hoursAgo(30) }));
    await db().collection('embed-audio').insertOne({ owner: 'pod', permlink: 'draft', title: 'Draft', status: 'draft' });
    await history().insertMany([
      row('story', 'cr', 1, { short: true }),
      row('draft', 'pod', 2, { audio: true }),
      row('vanished', 'ghost', 3),
    ]);

    const res = await watchedFeed('fan').expect(200);

    expect(res.body.videos).toEqual([]);
    expect(res.body.counts).toEqual({ videos: 1, shorts: 1, audio: 1 });
  });
});

describe('listens in the global audio player', () => {
  const FEED = '6ae8465717bc26ca49e3afce';
  const PRIVATE_FEED = '6ae8465717bc26ca49e3afcf';
  const EP = `${FEED}:AAAAAAAAAAAAAAAA`;
  beforeEach(async () => {
    const { ObjectId } = require('mongodb');
    await db().collection('podcast_feeds').insertMany([
      { _id: new ObjectId(FEED), title: 'A show', image: 'https://example.com/show.jpg' },
      { _id: new ObjectId(PRIVATE_FEED), title: 'Paid show', image: 'https://example.com/paid.jpg', private: true },
    ]);
    await db().collection('podcast_episodes').insertMany([
      { _id: EP, feed_id: FEED, title: 'Episode one', audio_url: 'https://example.com/one.mp3', duration: 600 },
      { _id: `${FEED}:BBBBBBBBBBBBBBBB`, feed_id: FEED, title: 'Episode two', image: 'https://example.com/two.jpg', duration: 300 },
      { _id: `${PRIVATE_FEED}:CCCCCCCCCCCCCCCC`, feed_id: PRIVATE_FEED, title: 'Paid episode', duration: 300 },
    ]);
    const a = await db().collection('embed-audio').insertOne({ owner: 'badadib', permlink: 'track', post_permlink: 'track-post', title: 'A track', status: 'published' });
    await db().collection('podcast_progress').insertMany([
      { _id: `fan|${EP}`, user: 'fan', ep: EP, pos: 120, dur: 600, done: false },
      { _id: `fan|${a.insertedId}`, user: 'fan', pos: 30, dur: 90, done: false },
      { _id: `other|${EP}`, user: 'other', ep: EP, pos: 590, dur: 600, done: true },
    ]);
    await history().insertMany([
      row(EP, '_podcast', 1),                                       // an outside episode, never classified
      row(`${FEED}:BBBBBBBBBBBBBBBB`, '_podcast', 2, { audio: false, short: false }), // settled wrongly by an older checker
      row('track-post', 'badadib', 3),                              // a 3Speak episode from a followed 3Speak feed: its Hive post
      row(`${FEED}:ZZZZZZZZZZZZZZZZ`, '_podcast', 4),               // no longer in the feed
      row(`${PRIVATE_FEED}:CCCCCCCCCCCCCCCC`, '_podcast', 5),       // a private feed: never in a public history
      row('v', 'cr', 6),
    ]);
    await db().collection('embed-video').insertOne(F.embedVideo({ owner: 'cr', permlink: 'v' }));
  });

  test('outside episodes are audio (also ones settled wrongly before), counted in the Audio tab and never in Videos', async () => {
    const res = await watchedFeed('fan', { type: 'audio' }).expect(200);
    expect(res.body.counts).toEqual({ videos: 1, shorts: 0, audio: 5 });
    expect(res.body.videos.map((v) => v._historyKey)).toEqual([
      `_podcast/${EP}`, `_podcast/${FEED}:BBBBBBBBBBBBBBBB`, 'badadib/track-post',
    ]);
    const flags = Object.fromEntries((await history().find({ author: '_podcast' }).toArray()).map((r) => [r.permlink.slice(-4), r.audio]));
    expect(flags).toEqual({ AAAA: true, BBBB: true, ZZZZ: true, CCCC: true });
    const videos = await watchedFeed('fan', { type: 'videos' }).expect(200);
    expect(videos.body.videos.map((v) => v._historyKey)).toEqual(['cr/v']);
  });

  test('an episode card: show, cover, the listener\'s own progress, and no audio URL', async () => {
    const res = await watchedFeed('fan', { type: 'audio' }).expect(200);
    const [one, two, track] = res.body.videos;
    expect(one).toMatchObject({
      _id: EP, _audio: true, _podcast: true, external: true, title: 'Episode one', show: 'A show', show_id: FEED,
      thumbnail_url: 'https://example.com/show.jpg', duration: 600, progress: { pos: 120, dur: 600, done: false },
      watched_at: Math.floor(F.hoursAgo(1).getTime() / 1000),
    });
    expect(one.art).toEqual(expect.any(String));
    expect(one).not.toHaveProperty('audio_url');
    expect(one).not.toHaveProperty('src');
    expect(two).toMatchObject({ thumbnail_url: 'https://example.com/two.jpg' });
    expect(two).not.toHaveProperty('progress');
    expect(track).toMatchObject({ title: 'A track', _audio: true, progress: { pos: 30, dur: 90, done: false } });
  });

  test('the Today filter (since=) applies to outside episodes too', async () => {
    const since = Math.floor(F.hoursAgo(1.5).getTime() / 1000);
    const res = await watchedFeed('fan', { type: 'audio', since }).expect(200);
    expect(res.body.counts.audio).toBe(1);
    expect(res.body.videos.map((v) => v._historyKey)).toEqual([`_podcast/${EP}`]);
  });
});
