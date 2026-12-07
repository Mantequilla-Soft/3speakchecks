/**
 * NSFW creators (contentcreators.nsfwCreator): every video of theirs counts as
 * NSFW, whatever its own `isNsfwContent` flag or Hive tags say. Without the
 * viewer's ?nsfw=true opt-in they are off the query-built feeds, search, the
 * pool feeds (discover, interests, related) and the snaps feed; with it they show,
 * marked NSFW where a surface reports the flag.
 */
jest.mock('../../utils/hive', () => require('./_hiveMock').create());

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const F = require('./_fixtures');
const hive = require('../../utils/hive');
const { nsfwFilterHiveTags, nsfwFilterTags, nsfwFilter } = require('../../utils/filters');
const { isNsfwEntry } = require('../../utils/nsfwCreators');

const db = testDb.use();
const app = buildApp(
  ['/feeds', require('../../routes/feeds')],
  ['/search', require('../../routes/search')],
  ['/', require('../../routes/snaps')],
  ['/', require('../../routes/user')],
);
const get = (path, query = {}) => request(app).get(path).query(query);
const videos = () => db().collection('videos');
const embeds = () => db().collection('embed-video');

beforeEach(async () => {
  F.pinClock();
  hive.__reset();
  await F.resetFeedCaches(db());
});
afterEach(() => jest.useRealTimers());

describe('the filter helpers', () => {
  test('add nothing while no creator is flagged', () => {
    for (const fn of [nsfwFilter, nsfwFilterTags, nsfwFilterHiveTags]) {
      expect(fn({ query: {} })).not.toHaveProperty('$nor');
    }
  });

  test('exclude a flagged creator by owner or Hive author, lowercased, unless NSFW is allowed', async () => {
    await F.markNsfwCreator(db(), 'Spicy');
    for (const fn of [nsfwFilter, nsfwFilterTags, nsfwFilterHiveTags]) {
      expect(fn({ query: {} }).$nor).toEqual([{ owner: { $in: ['spicy'] } }, { hive_author: { $in: ['spicy'] } }]);
      expect(fn({ query: { nsfw: 'true' } })).not.toHaveProperty('$nor');
    }
  });

  test('isNsfwEntry: own flags, or a flagged creator under owner / author / hive_author', async () => {
    await F.markNsfwCreator(db(), 'spicy');
    expect(isNsfwEntry({ owner: 'mild' })).toBe(false);
    expect(isNsfwEntry({ owner: 'mild', nsfw: true })).toBe(true);
    expect(isNsfwEntry({ owner: 'mild', hive_tags: ['NSFW'] })).toBe(true);
    expect(isNsfwEntry({ owner: 'SPICY' })).toBe(true);
    expect(isNsfwEntry({ owner: 'app', author: 'spicy' })).toBe(true);
    expect(isNsfwEntry({ owner: 'app', hive_author: 'spicy' })).toBe(true);
    expect(isNsfwEntry({ owner: 'app', hive_author: 'spicy' }, ['owner'])).toBe(false);
  });

  test('a creator whose flag is cleared shows again after the reload', async () => {
    await F.markNsfwCreator(db(), 'spicy');
    await db().collection('contentcreators').updateOne({ username: 'spicy' }, { $set: { nsfwCreator: false } });
    await require('../../utils/nsfwCreators').refresh(db());
    expect(nsfwFilterHiveTags({ query: {} })).not.toHaveProperty('$nor');
  });
});

describe('query-built feeds and search', () => {
  test('/feeds/new drops an NSFW creator\'s clean legacy and embed videos unless opted in', async () => {
    await videos().insertMany([
      F.legacyVideo({ owner: 'spicy', permlink: 'l-spicy', created: F.hoursAgo(1) }),
      F.legacyVideo({ owner: 'mild', permlink: 'l-mild', created: F.hoursAgo(2) }),
    ]);
    await embeds().insertMany([
      F.embedVideo({ owner: 'spicy', permlink: 'e-spicy', createdAt: F.hoursAgo(3) }),
      // Uploaded through another app account, posted on Hive by the NSFW creator.
      F.embedVideo({ owner: 'someapp', hive_author: 'spicy', permlink: 'e-app', createdAt: F.hoursAgo(4) }),
    ]);
    await F.markNsfwCreator(db(), 'spicy');

    expect(F.permlinks((await get('/feeds/new').expect(200)).body.videos)).toEqual(['l-mild']);
    await F.resetFeedCaches(db());
    expect((await get('/feeds/new', { nsfw: 'true' }).expect(200)).body.total).toBe(4);
  });

  test('search leaves an NSFW creator out unless opted in', async () => {
    await embeds().insertMany([
      F.embedVideo({ owner: 'mild', permlink: 'ok', hive_title: 'Volcano tour' }),
      F.embedVideo({ owner: 'spicy', permlink: 'no', hive_title: 'Volcano eruption' }),
    ]);
    await F.markNsfwCreator(db(), 'spicy');

    const keys = (r) => r.body.results.map((x) => x.permlink).sort();
    expect(keys(await get('/search', { q: 'volcano' }).expect(200))).toEqual(['hive-ok']);
    expect(keys(await get('/search', { q: 'volcano', nsfw: 'true' }).expect(200))).toEqual(['hive-no', 'hive-ok']);
  });
});

describe('pool feeds', () => {
  beforeEach(async () => {
    await F.seedPooled(db(), { video: { owner: 'spicy', permlink: 'v-spicy' }, entry: { winnerTag: 'music' } });
    await F.seedPooled(db(), { video: { owner: 'mild', permlink: 'v-mild' }, entry: { winnerTag: 'music' } });
    for (const v of ['v-spicy', 'v-mild']) {
      await F.seedPooled(db(), { pool: 'interest-pool', video: { owner: v.slice(2), permlink: `${v}-i` }, entry: { winnerTag: 'music' } });
    }
    await F.markNsfwCreator(db(), 'spicy');
  });

  test('/feeds/discover treats the pool entry as NSFW', async () => {
    expect((await get('/feeds/discover').expect(200)).body.videos.map((v) => v.owner)).toEqual(['mild']);
    expect((await get('/feeds/discover', { nsfw: 'true' }).expect(200)).body.total).toBe(2);
  });

  test('/feeds/interests treats the pool entry as NSFW', async () => {
    expect((await get('/feeds/interests', { interests: 'music' }).expect(200)).body.videos.map((v) => v.owner)).toEqual(['mild']);
    expect((await get('/feeds/interests', { interests: 'music', nsfw: 'true' }).expect(200)).body.total).toBe(2);
  });

  test('/feeds/related leaves out the NSFW creator, from the pool and from their own uploads', async () => {
    await embeds().insertOne(F.embedVideo({ owner: 'mild', permlink: 'cur' }));
    await embeds().insertOne(F.embedVideo({ owner: 'spicy', permlink: 'spicy-new', createdAt: F.hoursAgo(1) }));
    const owners = (r) => r.body.videos.map((v) => v.owner);

    expect(owners(await get('/feeds/related/mild/hive-cur').expect(200))).not.toContain('spicy');
    // On the NSFW creator's own watch page, their other uploads stay out too.
    await embeds().insertOne(F.embedVideo({ owner: 'spicy', permlink: 'spicy-cur' }));
    expect(owners(await get('/feeds/related/spicy/hive-spicy-cur').expect(200))).not.toContain('spicy');
    expect(owners(await get('/feeds/related/mild/hive-cur', { nsfw: 'true' }).expect(200))).toContain('spicy');
  });
});

describe('snaps, profile and /check', () => {
  const snap = (owner, permlink) => ({ _id: `${owner}/${permlink}`, owner, permlink, title: '', body: `snap ${permlink}`, nsfw: false, community: null, created: F.hoursAgo(1) });

  test('snaps of an NSFW creator need the opt-in and come back marked nsfw', async () => {
    await db().collection('community-snaps').insertMany([snap('mild', 'safe'), snap('spicy', 'untagged')]);
    await F.markNsfwCreator(db(), 'spicy');

    expect((await get('/snaps-feed').expect(200)).body.snaps.map((s) => s.permlink)).toEqual(['safe']);
    const all = (await get('/snaps-feed', { nsfw: 'true' }).expect(200)).body.snaps;
    expect(Object.fromEntries(all.map((s) => [s.permlink, s.nsfw]))).toEqual({ safe: false, untagged: true });
  });

  test('the profile list marks every video of an NSFW creator, legacy and embed', async () => {
    await videos().insertOne(F.legacyVideo({ owner: 'spicy', permlink: 'old' }));
    await embeds().insertOne(F.embedVideo({ owner: 'spicy', permlink: 'clean' }));
    await embeds().insertOne(F.embedVideo({ owner: 'mild', permlink: 'other' }));
    await F.markNsfwCreator(db(), 'spicy');

    const flags = async (u) => Object.fromEntries((await get('/api/my-videos', { username: u }).expect(200)).body.data.videos.map((v) => [v.video_id, v.isNsfwContent]));
    expect(await flags('spicy')).toEqual({ old: true, clean: true });
    expect(await flags('mild')).toEqual({ other: false });
  });

  test('/check reports nsfwCreator only when it is set', async () => {
    await db().collection('contentcreators').insertMany([
      { username: 'spicy', canUpload: true, banned: false, nsfwCreator: true },
      { username: 'mild', canUpload: true, banned: false },
    ]);
    expect((await get('/check/spicy').expect(200)).body).toMatchObject({ canPost: true, nsfwCreator: true });
    expect((await get('/check/mild').expect(200)).body).not.toHaveProperty('nsfwCreator');
  });
});
