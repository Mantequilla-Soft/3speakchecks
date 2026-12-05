/**
 * GET /podcasts/preview: a show from a search, trending or the charts, with its
 * description and newest episodes, before it is followed. Real Mongo; the feed
 * worker and the directories are stand-ins, so nothing is fetched.
 */
jest.mock('../utils/podcastDirectories', () => {
  const actual = jest.requireActual('../utils/podcastDirectories');
  return { ...actual, piEnabled: jest.fn(() => true), piGet: jest.fn(), searchAll: jest.fn(), appleChart: jest.fn(), discoverFeed: jest.fn(async () => null) };
});
const request = require('supertest');
const { ObjectId } = require('mongodb');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const podcastFeeds = require('../services/podcastFeeds');
const directories = require('../utils/podcastDirectories');
const router = require('../routes/podcasts');

const { listed, noteListed, wasListed } = router._test;
const db = testDb.use();
const app = buildApp(['/podcasts', router]);
const { FEEDS, EPISODES } = podcastFeeds.collections;

const FEED = 'https://example.com/feed.xml';

let ask;
let ipSeq = 0;
let ip;
beforeEach(() => {
  listed.clear();
  ip = `10.9.0.${++ipSeq}`;
  jest.spyOn(podcastFeeds, 'enabled').mockReturnValue(true);
  ask = jest.spyOn(podcastFeeds, 'ask').mockResolvedValue({ ok: false, code: 'unreachable' });
});
afterEach(() => jest.restoreAllMocks());

const preview = (url = FEED) => request(app).get('/podcasts/preview').set('X-Real-IP', ip).query(url === null ? {} : { url });
const feedRow = async (over = {}) => {
  const doc = {
    url: FEED, url_key: 'example.com/feed.xml', alt_keys: [], title: 'My Show', author: 'Host', description: 'All about hotels.',
    status: 'ok', subscribers: 0, last_ok_at: new Date(), created_at: new Date(), ...over,
  };
  const { insertedId } = await db().collection(FEEDS).insertOne(doc);
  return insertedId;
};
const episodes = (feedId, n) => db().collection(EPISODES).insertMany(Array.from({ length: n }, (_, i) => ({
  _id: `${feedId.toHexString()}${String(i).padStart(4, '0')}`, feed_id: feedId, title: `Ep ${i}`, audio_url: `https://example.com/${i}.mp3`,
  published_at: new Date(Date.UTC(2026, 0, 1 + i)),
})));

describe('GET /podcasts/preview', () => {
  test('a show we already read: its card, the newest five episodes and the total', async () => {
    const id = await feedRow({ subscribers: 3 });
    await episodes(id, 7);
    const res = await preview().expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ success: true, total: 7, feed: { id: id.toHexString(), title: 'My Show', description: 'All about hotels.', subscribers: 3 } });
    expect(res.body.episodes.map((e) => e.title)).toEqual(['Ep 6', 'Ep 5', 'Ep 4', 'Ep 3', 'Ep 2']);
    expect(ask).not.toHaveBeenCalled();
  });

  test('matches a known show by its other addresses too', async () => {
    const id = await feedRow({ url: 'https://old.example/rss', url_key: 'old.example/rss', alt_keys: ['example.com/feed.xml'] });
    const res = await preview('https://www.example.com/feed.xml/').expect(200);
    expect(res.body.feed.id).toBe(id.toHexString());
  });

  test('a show no directory listed and we never read is not fetched', async () => {
    const res = await preview('https://elsewhere.example/feed').expect(200);
    expect(res.body).toEqual({ success: false, code: 'not_listed' });
    expect(ask).not.toHaveBeenCalled();
  });

  test('a known row that never read fine counts as unknown', async () => {
    await feedRow({ last_ok_at: null });
    expect((await preview().expect(200)).body.code).toBe('not_listed');
  });

  test('a listed show we have no row for is read now, without following it', async () => {
    noteListed([{ url: FEED }]);
    const id = new ObjectId();
    ask.mockImplementation(async (type, payload) => {
      await db().collection(FEEDS).insertOne({ _id: id, url: payload.url, url_key: 'example.com/feed.xml', title: 'Fresh', status: 'ok', subscribers: 0, last_ok_at: new Date(), created_at: new Date() });
      return { ok: true, feed_id: id.toHexString() };
    });
    const res = await preview().expect(200);
    expect(ask).toHaveBeenCalledWith('probe', { url: FEED }, expect.any(Number));
    expect(res.body).toMatchObject({ success: true, feed: { id: id.toHexString(), title: 'Fresh', subscribers: 0 }, episodes: [], total: 0 });
    // Nobody follows it: the row is the clean-up's to drop.
    expect(await db().collection(podcastFeeds.collections.SUBS).countDocuments({})).toBe(0);
  });

  test('a listed show that cannot be read says why', async () => {
    noteListed([{ url: FEED }]);
    ask.mockResolvedValue({ ok: false, code: 'unreachable' });
    expect((await preview().expect(200)).body).toEqual({ success: false, code: 'unreachable' });
    ask.mockResolvedValue({ ok: false });
    expect((await preview().expect(200)).body).toEqual({ success: false, code: 'error' });
  });

  test('a probe that names a row which is gone, or a private one, is an error', async () => {
    noteListed([{ url: FEED }]);
    ask.mockResolvedValue({ ok: true, feed_id: new ObjectId().toHexString() });
    expect((await preview().expect(200)).body).toEqual({ success: false, code: 'error' });
    const priv = await feedRow({ url_key: 'priv-key', private: true });
    ask.mockResolvedValue({ ok: true, feed_id: priv.toHexString() });
    expect((await preview().expect(200)).body).toEqual({ success: false, code: 'error' });
  });

  test('never a private feed, a bad address or a 3Speak feed', async () => {
    expect((await preview('https://me:secret@example.com/feed.xml').expect(200)).body).toEqual({ success: false, code: 'private_feed' });
    expect((await preview('ftp://example.com/feed.xml').expect(200)).body).toEqual({ success: false, code: 'bad_url' });
    expect((await preview('http://localhost/feed').expect(200)).body).toEqual({ success: false, code: 'blocked_address' });
    const res = await preview('https://3speak.tv/rss/alice.xml').expect(200);
    expect(res.body).toMatchObject({ success: false, code: 'internal_feed', owner: 'alice' });
    expect(ask).not.toHaveBeenCalled();
  });

  test('asks for a URL, and is off when podcasts are', async () => {
    expect((await preview(null).expect(400)).body).toEqual({ success: false, error: 'url required' });
    expect((await preview(`https://example.com/${'a'.repeat(2001)}`).expect(400)).body.error).toBe('url required');
    podcastFeeds.enabled.mockReturnValue(false);
    expect((await preview().expect(503)).body.code).toBe('disabled');
  });

  test('a failure inside is a 500', async () => {
    noteListed([{ url: FEED }]);
    ask.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await preview().expect(500)).body).toEqual({ success: false, error: 'could not load the show' });
  });

  test('twenty a minute per address', async () => {
    for (let i = 0; i < 20; i += 1) await preview('https://elsewhere.example/feed').expect(200);
    expect((await preview('https://elsewhere.example/feed').expect(429)).body.error).toBe('Too many requests');
  });
});

describe('the shows the directories listed', () => {
  const show = (url) => ({ title: 'T', url });

  test('search registers its results, from the cache as well', async () => {
    directories.searchAll.mockResolvedValue([show('https://a.example/feed'), show('')]);
    await request(app).get('/podcasts/search').set('X-Real-IP', ip).query({ q: 'hotel preview' }).expect(200);
    expect(wasListed('a.example/feed')).toBe(true);
    listed.clear();
    await request(app).get('/podcasts/search').set('X-Real-IP', ip).query({ q: 'hotel preview' }).expect(200);
    expect(directories.searchAll).toHaveBeenCalledTimes(1);
    expect(wasListed('a.example/feed')).toBe(true);
  });

  test('person search, trending and the charts register theirs', async () => {
    directories.piGet.mockImplementation(async (path) => (path.startsWith('search/byperson')
      ? { items: [{ feedId: 1, feedUrl: 'https://person.example/feed', feedTitle: 'P', title: 'Ep', datePublished: 1 }] }
      : { feeds: [{ title: 'Tr', url: 'https://trend.example/feed' }] }));
    directories.appleChart.mockResolvedValue([show('https://chart.example/feed')]);
    await request(app).get('/podcasts/person').set('X-Real-IP', ip).query({ q: 'preview person' }).expect(200);
    await request(app).get('/podcasts/trending').set('X-Real-IP', ip).query({ cat: 'History' }).expect(200);
    await request(app).get('/podcasts/charts').set('X-Real-IP', ip).query({ country: 'at', cat: 'History' }).expect(200);
    for (const key of ['person.example/feed', 'trend.example/feed', 'chart.example/feed']) expect(wasListed(key)).toBe(true);
  });

  test('forgets after two hours and keeps at most 20000', () => {
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    noteListed(undefined);
    noteListed([show('https://old.example/feed'), null, show('not a url')]);
    expect(listed.size).toBe(1);
    spy.mockReturnValue(now + 2 * 60 * 60 * 1000 + 1);
    expect(wasListed('old.example/feed')).toBe(false);
    expect(wasListed('never.example/feed')).toBe(false);
    noteListed(Array.from({ length: 20001 }, (_, i) => show(`https://s${i}.example/feed`)));
    expect(listed.size).toBe(20000);
    expect(wasListed('s0.example/feed')).toBe(false);
    expect(wasListed('s20000.example/feed')).toBe(true);
  });
});
