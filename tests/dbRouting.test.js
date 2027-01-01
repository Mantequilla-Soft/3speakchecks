/**
 * utils/dbRouting.js: public GET reads from a Mongo mirror next to the instance
 * (MONGO_READ_TAGS), everything else from the primary, and a viewer always reads
 * back their own writes.
 *
 * The throwaway test mongod is a standalone server, which accepts any read
 * preference, so these tests check WHICH read preference each read carries: that
 * is the whole decision this module makes, the driver does the rest.
 */
const express = require('express');
const request = require('supertest');
const { ReadPreference, Collection } = require('mongodb');
const testDb = require('./helpers/db');

const routing = require('../utils/dbRouting');
const { getCached, invalidate } = require('../utils/feedCache');

const db = testDb.use();

afterEach(() => routing.setActive(false));

const MIRROR_PREF = new ReadPreference('secondaryPreferred', [{ dc: 'test' }], { maxStalenessSeconds: 90 });
const routedDb = () => routing.routeDb(db(), db().client.db(db().databaseName, { readPreference: MIRROR_PREF }));

// Run fn inside a request the middleware put in the mirror context.
function inMirrorRequest(fn) {
  routing.setActive(true);
  const app = express();
  app.use(routing.mirrorReads);
  let result;
  app.get('/feeds/new', async (req, res, next) => {
    try { result = await fn(); res.json({ ok: true }); } catch (e) { next(e); }
  });
  return request(app).get('/feeds/new').expect(200).then(() => result);
}

describe('MONGO_READ_TAGS and friends', () => {
  test('tags are "key:value" pairs; anything else turns the mirror off', () => {
    expect(routing.parseReadTags('dc:eu1')).toEqual({ dc: 'eu1' });
    expect(routing.parseReadTags(' dc=eu1 , rack:2 ')).toEqual({ dc: 'eu1', rack: '2' });
    expect(routing.parseReadTags('')).toBeNull();
    expect(routing.parseReadTags(undefined)).toBeNull();
    expect(routing.parseReadTags('eu1')).toBeNull();
    expect(routing.parseReadTags('dc:eu1,oops')).toBeNull();
  });

  test('max staleness is never below the driver floor of 90 s', () => {
    expect(routing.maxStalenessSeconds(undefined)).toBe(90);
    expect(routing.maxStalenessSeconds('30')).toBe(90);
    expect(routing.maxStalenessSeconds('300')).toBe(300);
  });

  test('the sticky window defaults to 10 s, 0 turns it off', () => {
    expect(routing.stickyMs(undefined)).toBe(10000);
    expect(routing.stickyMs('0')).toBe(0);
    expect(routing.stickyMs('nope')).toBe(10000);
  });
});

describe('which requests read from the mirror', () => {
  let app;
  beforeEach(() => {
    routing.setActive(true);
    app = express();
    app.use(routing.mirrorReads);
    app.all('*', (req, res) => res.json({ mirror: routing.readsFromMirror() }));
  });
  const get = (path, ip = '203.0.113.7') => request(app).get(path).set('X-Forwarded-For', ip).then((r) => r.body.mirror);
  const post = (path, ip = '203.0.113.7') => request(app).post(path).set('X-Forwarded-For', ip).send({});

  test('public lists and pages do', async () => {
    for (const path of [
      '/feeds/new', '/feeds/related/a/b', '/feed/alice', '/shorts', '/shortssorted', '/search?q=x',
      '/videodetails/alice/p', '/api/video/alice/p', '/leaderboard/summary', '/playlists-feed',
      '/snaps-feed', '/community/hive-1', '/sounds/trending', '/audio/creators', '/stories',
      '/supports/alice', '/user/alice/trailer', '/rss/alice', '/podcasts/latest', '/podcasts/episode/x',
    ]) expect([path, await get(path)]).toEqual([path, true]);
  });

  test('personal, money and admin paths do not', async () => {
    for (const path of [
      '/points', '/points/alice', '/scripts', '/script-plan', '/api/my-videos', '/premium/alice', '/user/hidden/alice',
      '/stories/following', '/podcasts/verified', '/podcasts/subscriptions', '/advertise/inventory',
      '/m/x', '/healthz', '/health/latency', '/analytics/overview', '/gdpr-request/scope',
    ]) expect([path, await get(path)]).toEqual([path, false]);
  });

  test('nothing does while the mirror is off', async () => {
    routing.setActive(false);
    expect(await get('/feeds/new')).toBe(false);
  });

  test('a viewer who just wrote reads from the primary, other viewers do not', async () => {
    expect(await get('/feeds/new')).toBe(true);
    await post('/user/hide-video');
    expect(await get('/feeds/new')).toBe(false);
    expect(await get('/feeds/new', '198.51.100.9')).toBe(true);
  });

  test('the sticky window ends after MONGO_READ_STICKY_MS', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await post('/snaps/hide');
    now.mockReturnValue(1_000_000 + 9_999);
    expect(await get('/feeds/new')).toBe(false);
    now.mockReturnValue(1_000_000 + 10_001);
    expect(await get('/feeds/new')).toBe(true);
  });

  test('telemetry and batch reads sent while watching do not make a viewer sticky', async () => {
    for (const path of ['/reach/seen', '/audio/play-beat', '/audio/listen/beat', '/views', '/incubation/likes/for',
      '/client-errors', '/stream-stats/viewer', '/m/session', '/check-hidden', '/feeds/continue-watching']) {
      await post(path);
      expect([path, await get('/feeds/new')]).toEqual([path, true]);
    }
    await request(app).options('/feeds/new').set('X-Forwarded-For', '203.0.113.7');
    expect(await get('/feeds/new')).toBe(true);
  });
});

describe('reads inside a request', () => {
  test('a public GET reads from the mirror until it writes, then from the primary', async () => {
    const prefs = await inMirrorRequest(async () => {
      const coll = routedDb().collection('things');
      const seen = [coll.find({}).readPreference.mode];
      await coll.insertOne({ n: 1 });
      seen.push(coll.find({}).readPreference.mode);
      return seen;
    });
    expect(prefs).toEqual(['secondaryPreferred', 'primary']);
  });

  test('the routed reads really query: find, findOne, count, distinct, aggregate', async () => {
    await db().collection('things').insertMany([{ n: 1, k: 'a' }, { n: 2, k: 'b' }]);
    const got = await inMirrorRequest(async () => {
      const coll = routedDb().collection('things');
      return {
        mirror: routing.readsFromMirror(),
        found: (await coll.find({}, { projection: { _id: 0, n: 1 } }).sort({ n: 1 }).toArray()).map((d) => d.n),
        one: (await coll.findOne({ n: 2 })).k,
        count: await coll.countDocuments({}),
        estimated: await coll.estimatedDocumentCount(),
        keys: (await coll.distinct('k')).sort(),
        sum: (await coll.aggregate([{ $group: { _id: null, s: { $sum: '$n' } } }]).toArray())[0].s,
      };
    });
    expect(got).toEqual({ mirror: true, found: [1, 2], one: 'b', count: 2, estimated: 2, keys: ['a', 'b'], sum: 3 });
  });

  test('countDocuments and findOne carry the mirror preference in a public GET, primary outside', async () => {
    const modes = [];
    const orig = Collection.prototype.countDocuments;
    jest.spyOn(Collection.prototype, 'countDocuments').mockImplementation(function spy(...args) {
      modes.push(this.readPreference.mode);
      return orig.apply(this, args);
    });
    routing.setActive(true);
    await routedDb().collection('things').countDocuments({});
    await inMirrorRequest(() => routedDb().collection('things').countDocuments({}));
    expect(modes).toEqual(['primary', 'secondaryPreferred']);
  });

  test('an aggregation that writes ($merge / $out) runs on the primary and counts as a write', async () => {
    await db().collection('things').insertOne({ n: 1 });
    const prefs = await inMirrorRequest(async () => {
      const coll = routedDb().collection('things');
      const cur = coll.aggregate([{ $match: {} }, { $merge: { into: 'things_copy' } }]);
      const mode = cur.readPreference.mode;
      await cur.toArray();
      return [mode, coll.find({}).readPreference.mode];
    });
    expect(prefs).toEqual(['primary', 'primary']);
    expect(await db().collection('things_copy').countDocuments({})).toBe(1);
  });

  test('a collection kept in a variable follows each request, not the one that made it', async () => {
    const kept = await inMirrorRequest(async () => routedDb().collection('things'));
    routing.setActive(true);
    expect(kept.find({}).readPreference.mode).toBe('primary'); // outside any request
    expect(await inMirrorRequest(async () => kept.find({}).readPreference.mode)).toBe('secondaryPreferred');
  });

  test('onPrimary reads from the primary inside a public GET', async () => {
    const got = await inMirrorRequest(() => routing.onPrimary(async () => routing.readsFromMirror()));
    expect(got).toBe(false);
  });

  test('the routed Db passes everything else straight to the primary Db', async () => {
    const r = routedDb();
    expect(r.databaseName).toBe(db().databaseName);
    expect((await r.command({ ping: 1 })).ok).toBe(1);
    await r.collection('things').insertOne({ n: 5 });
    expect(await db().collection('things').countDocuments({ n: 5 })).toBe(1);
  });

  test('feed caches load from the primary, even when a public GET triggers the load', async () => {
    invalidate('mirror-test');
    const loaded = await inMirrorRequest(() => getCached('mirror-test', 60000, async () => routing.readsFromMirror()));
    expect(loaded).toBe(false);
  });

  test('asking the podcast worker counts as a write (it writes through its own connection)', async () => {
    const podcastFeeds = require('../services/podcastFeeds');
    const got = await inMirrorRequest(async () => {
      const before = routing.readsFromMirror();
      await podcastFeeds.ask('probe', { url: 'https://example.invalid/feed' }, 10);
      return [before, routing.readsFromMirror()];
    });
    expect(got).toEqual([true, false]);
  });
});

describe('connectToMongo with MONGO_READ_TAGS', () => {
  afterEach(() => { delete process.env.MONGO_READ_TAGS; delete process.env.MONGO_READ_MAX_STALENESS_S; });

  async function fresh(env) {
    Object.assign(process.env, env);
    let mod;
    let rt;
    jest.isolateModules(() => {
      mod = require('../utils/db');
      rt = require('../utils/dbRouting');
    });
    await mod.connectToMongo();
    return { mod, rt };
  }

  test('builds the mirror read preference and routes getDb() reads through it', async () => {
    const { mod, rt } = await fresh({ MONGO_READ_TAGS: 'dc:test', MONGO_READ_MAX_STALENESS_S: '120' });
    try {
      const pref = mod.mirrorReadPreference();
      expect(pref.mode).toBe('secondaryPreferred');
      expect(pref.tags).toEqual([{ dc: 'test' }]);
      expect(pref.maxStalenessSeconds).toBe(120);
      expect(mod.getDb().collection('things').find({}).readPreference.mode).toBe('primary');
      const app = express();
      app.use(rt.mirrorReads);
      app.get('/feeds/new', (req, res) => res.json({ mode: mod.getDb().collection('things').find({}).readPreference.mode }));
      expect((await request(app).get('/feeds/new')).body.mode).toBe('secondaryPreferred');
    } finally {
      await mod.closeMongo();
    }
    expect(mod.mirrorReadPreference()).toBeNull();
  });

  test('unset or malformed: plain primary Db, no mirror', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { mod, rt } = await fresh({ MONGO_READ_TAGS: 'just-a-word' });
    try {
      expect(mod.mirrorReadPreference()).toBeNull();
      const app = express();
      app.use(rt.mirrorReads);
      app.get('/feeds/new', (req, res) => res.json({ mirror: rt.readsFromMirror() }));
      expect((await request(app).get('/feeds/new')).body.mirror).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('MONGO_READ_TAGS'));
    } finally {
      await mod.closeMongo();
    }
  });
});

test('server.js puts the mirror middleware before every route', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const mw = src.indexOf("require('./utils/dbRouting').mirrorReads");
  const firstRoute = src.indexOf("app.use('/feeds', slimFeed)");
  expect(mw).toBeGreaterThan(0);
  expect(mw).toBeLessThan(firstRoute);
});
