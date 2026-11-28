/**
 * routes/pointsGrant.js: the points shop items the checker fulfils for the points
 * server (hangouts). PUT /points/grant takes the shared secret only and must grant
 * once per spendId however often it is retried; GET /points/grant/check answers the
 * same rules without writing. Each item (services/pointsShop/*.js) is driven
 * through the route, with what it changes read back from the real collections and
 * from the routes that show it (publish quota, spotlight feed, premiere, points
 * quote).
 */
const request = require('supertest');
const { ObjectId, Collection } = require('mongodb');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { pinClock, NOW } = require('./_fixtures');
const hiddenCreators = require('../../utils/hiddenCreators');
const premieres = require('../../services/premieres');
const { AD_CAMPAIGNS_COLLECTION, AD_PAYMENTS_COLLECTION } = require('../../utils/config');

const db = testDb.use();
const spotlightRoutes = require('../../routes/spotlight');
const app = buildApp(
  ['/', require('../../routes/pointsGrant')],
  ['/', require('../../routes/publishQuota')],
  ['/feeds', spotlightRoutes],
  ['/premieres', require('../../routes/premieres')],
  ['/advertise', require('../../routes/adSelfPromo')],
);

const H = 3600 * 1000;
const DAY = 24 * H;
const SECRET = 'test-points-secret';
const at = (ms) => new Date(NOW.getTime() + ms);
const ENV = ['POINTS_AWARD_SECRET', 'PUBLISH_DAILY_LIMITS_ENABLED', 'AD_POINTS_PER_HBD', 'AD_POINTS_MAX_HBD_MONTH'];

beforeEach(async () => {
  pinClock();
  for (const k of ENV) delete process.env[k];
  process.env.POINTS_AWARD_SECRET = SECRET;
  spotlightRoutes._clearCache();
  await hiddenCreators.refresh(db());
});
afterEach(() => {
  jest.useRealTimers();
  for (const k of ENV) delete process.env[k];
});

let n = 0;
/** PUT /points/grant for badadib; `secret: null` sends no header. */
const grant = (body, { secret = SECRET } = {}) => {
  const req = request(app).put('/points/grant');
  if (secret !== null) req.set('x-points-award-secret', secret);
  n += 1;
  return req.send({ spendId: `s-${n}`, user: 'badadib', ...body });
};
const check = (query) => request(app).get('/points/grant/check').query({ user: 'badadib', ...query }).expect(200);
const coll = (name) => db().collection(name);
const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => {});

describe('access and input', () => {
  test('without POINTS_AWARD_SECRET the route does not exist; the check still answers', async () => {
    delete process.env.POINTS_AWARD_SECRET;
    expect((await grant({ item: 'publishslot', kind: 'video' }).expect(404)).body.error).toBe('not_found');
    expect((await check({ item: 'publishslot', kind: 'video' })).body).toEqual({ ok: true });
    expect(await coll('publish_slot_grants').countDocuments()).toBe(0);
  });

  test.each([
    ['no secret header', null],
    ['a wrong secret', 'wrong'],
    ['a longer secret', `${SECRET}x`],
  ])('%s is a 401 and grants nothing', async (_label, secret) => {
    expect((await grant({ item: 'publishslot', kind: 'video' }, { secret }).expect(401)).body.error).toBe('unauthorized');
    expect(await coll('publish_slot_grants').countDocuments()).toBe(0);
  });

  test.each([
    [{ spendId: '' }],
    [{ spendId: 'x'.repeat(65) }],
    [{ spendId: { $ne: null } }],
    [{ item: 'teleport' }],
    [{ item: 'toString' }],
    [{ user: 'X' }],
    [{ user: { $gt: '' } }],
    [{ kind: 'audio' }],
  ])('%j is a 400 bad_request', async (over) => {
    const res = await grant({ item: 'publishslot', kind: 'video', ...over }).expect(400);
    expect(res.body).toEqual({ error: 'bad_request', message: expect.any(String) });
  });

  test.each([
    ['story48', { permlink: 'p' }],
    ['story48', { author: 'badadib', permlink: 'Bad Permlink!' }],
    ['storyfreeze', { day: 'yesterday' }],
    ['storyfreeze', { day: '2026-02-30' }],
    ['spotlight', { author: 'badadib', permlink: 'p', week: '2026-W44' }],
    ['spotlight', { author: 'badadib', permlink: 'p', week: '2026-W44', bid: -1 }],
    ['spotlight', { author: 'badadib', permlink: 'p', week: '2026-W43', bid: 10 }],
    ['spotlight', { author: 'badadib', permlink: 'p', week: '2027-W10', bid: 10 }],
    ['spotlight', { author: 'badadib', permlink: 'p', week: '2026-W54', bid: 10 }],
    ['spotlight', { permlink: 'p', week: '2026-W44', bid: 10 }],
    ['adcredit', { campaignId: 'nope', hbd: 1 }],
    ['adcredit', { campaignId: String(new ObjectId()), hbd: 0 }],
    ['premierefront', { owner: 'badadib', permlink: 'bad permlink' }],
    ['encode', { author: 'badadib' }],
  ])('%s with %j is a 400', async (item, fields) => {
    expect((await grant({ item, ...fields }).expect(400)).body.error).toBe('bad_request');
  });

  test('the check answers a malformed request with ok: false, not an error status', async () => {
    expect((await check({ item: 'nothing' })).body).toEqual({ ok: false, error: 'bad_request', message: expect.any(String) });
    expect((await check({ item: 'publishslot', user: 'X', kind: 'video' })).body.error).toBe('bad_request');
  });

  test('a database error is a 500 on both routes, so the points server refunds', async () => {
    quiet();
    jest.spyOn(Collection.prototype, 'countDocuments').mockRejectedValue(new Error('down'));
    jest.spyOn(Collection.prototype, 'findOne').mockRejectedValue(new Error('down'));
    expect((await grant({ item: 'storyfreeze', day: '2026-10-31' }).expect(500)).body.error).toBe('internal');
    await request(app).get('/points/grant/check').query({ user: 'badadib', item: 'storyfreeze', day: '2026-10-31' }).expect(500);
  });
});

describe('publishslot', () => {
  /** A published upload of badadib's, `ago` ms before now. */
  const upload = (permlink, { short = false, ago = 3 * H } = {}) => coll('embed-video').insertOne({
    owner: 'badadib', permlink, short, status: 'published', createdAt: at(-ago), hive_permlink: `${permlink}-post`,
  });
  const quota = (kind, atMs = 0) => request(app).get('/publish-quota/badadib').query({ kind, at: at(atMs).toISOString() }).expect(200);

  test('one more publish of the kind for 24 hours, shown by the quota as extra', async () => {
    await upload('vid1');
    expect((await quota('video')).body).toMatchObject({ allowed: false, limit: 1, extra: 0 });

    const res = await grant({ item: 'publishslot', kind: 'video', spendId: 'slot-1' }).expect(200);

    expect(res.body).toEqual({ ok: true, kind: 'video', endsAt: at(DAY).toISOString() });
    expect(await coll('publish_slot_grants').find({}, { projection: { _id: 0 } }).toArray()).toEqual([{
      owner: 'badadib', kind: 'video', spendId: 'slot-1', startsAt: NOW, endsAt: at(DAY), createdAt: NOW,
    }]);
    expect((await quota('video')).body).toMatchObject({ allowed: true, limit: 2, extra: 1 });
    // Shorts keep their own limit, and the slot is gone after 24 hours.
    expect((await quota('short')).body).toMatchObject({ limit: 3, extra: 0 });
    expect((await quota('video', DAY)).body).toMatchObject({ limit: 1, extra: 0 });
  });

  test('the same spendId twice grants once', async () => {
    await grant({ item: 'publishslot', kind: 'short', spendId: 'twice' }).expect(200);
    expect((await grant({ item: 'publishslot', kind: 'short', spendId: 'twice' }).expect(200)).body).toEqual({ ok: true, already: true });
    expect(await coll('publish_slot_grants').countDocuments()).toBe(1);
  });

  test('two slots stack', async () => {
    await grant({ item: 'publishslot', kind: 'short' }).expect(200);
    await grant({ item: 'publishslot', kind: 'short' }).expect(200);
    expect((await quota('short')).body).toMatchObject({ limit: 5, extra: 2 });
  });

  test('not_needed with no limit on: switched off, or the account is Pro', async () => {
    expect((await check({ item: 'publishslot', kind: 'video' })).body).toEqual({ ok: true });
    process.env.PUBLISH_DAILY_LIMITS_ENABLED = 'false';
    expect((await grant({ item: 'publishslot', kind: 'video' }).expect(409)).body.error).toBe('not_needed');
    delete process.env.PUBLISH_DAILY_LIMITS_ENABLED;
    await coll('embed-users').insertOne({ username: 'badadib', premium: true });
    expect((await grant({ item: 'publishslot', kind: 'video' }).expect(409)).body).toEqual({ error: 'not_needed', message: expect.any(String) });
    expect((await check({ item: 'publishslot', kind: 'video' })).body).toMatchObject({ ok: false, error: 'not_needed' });
    expect(await coll('publish_slot_grants').countDocuments()).toBe(0);
  });
});

describe('story48', () => {
  const story = (over = {}) => coll('embed-video').insertOne({
    owner: 'badadib', permlink: 'clip', hive_permlink: 'my-story', short: true, status: 'published',
    story: true, story_posted_at: at(-2 * H), story_expires_at: at(22 * H), ...over,
  });
  const extend = (over = {}) => grant({ item: 'story48', author: 'badadib', permlink: 'my-story', ...over });
  const doc = () => coll('embed-video').findOne({ permlink: 'clip' });

  test('a live Story stays up 48 hours from its post time, by Hive permlink or asset id', async () => {
    await story();
    expect((await check({ item: 'story48', author: 'badadib', permlink: 'clip' })).body).toEqual({ ok: true });

    const res = await extend({ spendId: 'ext-1' }).expect(200);

    expect(res.body).toEqual({ ok: true, expiresAt: at(46 * H).toISOString() });
    expect(await doc()).toMatchObject({ story_ttl_hours: 48, story_expires_at: at(46 * H), story: true });
    expect(await coll('story_extensions').findOne({}, { projection: { _id: 0 } }))
      .toEqual({ spendId: 'ext-1', user: 'badadib', owner: 'badadib', permlink: 'clip', at: NOW });
    expect((await extend({ spendId: 'ext-1' }).expect(200)).body).toEqual({ ok: true, already: true });
    expect((await extend({ permlink: 'clip' }).expect(409)).body.error).toBe('already_extended');
  });

  test.each([
    ['somebody else\'s Story', { owner: 'meno' }, {}],
    ['an expired Story', { story_expires_at: at(-1) }, {}],
    ['a Short kept from a Story', { story: false, story_expires_at: undefined }, {}],
    ['a Story of another author, asked for by the user', {}, { author: 'meno' }],
    ['no such video', { permlink: 'other', hive_permlink: 'other-post' }, {}],
  ])('%s is not_a_live_story', async (_label, over, body) => {
    await story(over);
    expect((await extend(body).expect(409)).body.error).toBe('not_a_live_story');
    expect(await coll('story_extensions').countDocuments()).toBe(0);
  });

  test('two spends racing on one Story extend it once', async () => {
    await story();
    const results = await Promise.all([extend(), extend()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409).body.error).toBe('already_extended');
    expect(await coll('story_extensions').countDocuments()).toBe(1);
  });

  test('a failed write releases the ledger row, so the retry extends it', async () => {
    quiet();
    await story();
    jest.spyOn(Collection.prototype, 'updateOne').mockRejectedValueOnce(new Error('write conflict'));
    await extend({ spendId: 'retry' }).expect(500);
    expect(await coll('story_extensions').countDocuments()).toBe(0);
    await extend({ spendId: 'retry' }).expect(200);
    expect((await doc()).story_ttl_hours).toBe(48);
  });
});

describe('storyfreeze', () => {
  const freeze = (day, over = {}) => grant({ item: 'storyfreeze', day, ...over });
  const storyOn = (iso) => coll('embed-video').insertOne({ owner: 'badadib', permlink: `s-${iso}`, short: true, story_posted_at: new Date(iso) });

  test('a day without a Story in the last 14 is frozen once', async () => {
    await storyOn('2026-10-30T09:00:00Z');
    expect((await check({ item: 'storyfreeze', day: '2026-10-31' })).body).toEqual({ ok: true });

    expect((await freeze('2026-10-31', { spendId: 'f-1' }).expect(200)).body).toEqual({ ok: true, day: '2026-10-31' });
    expect(await coll('story_streak_freezes').find({}, { projection: { _id: 0 } }).toArray())
      .toEqual([{ user: 'badadib', day: '2026-10-31', spendId: 'f-1', at: NOW }]);
    expect((await freeze('2026-10-31', { spendId: 'f-1' }).expect(200)).body).toEqual({ ok: true, already: true });
    expect((await freeze('2026-10-31').expect(409)).body.error).toBe('not_needed');
  });

  test.each([
    ['today', '2026-11-01', 'not_needed'],
    ['a day to come', '2026-11-05', 'not_needed'],
    ['15 days back', '2026-10-17', 'too_old'],
  ])('%s is %s', async (_label, day, error) => {
    expect((await freeze(day).expect(409)).body.error).toBe(error);
  });

  test('14 days back still can be', async () => {
    await freeze('2026-10-18').expect(200);
  });

  test('a day with a Story is not_needed', async () => {
    await storyOn('2026-10-31T23:59:00Z');
    expect((await freeze('2026-10-31').expect(409)).body.error).toBe('not_needed');
  });

  test('two days a month at the most, counted by the frozen day\'s month', async () => {
    await freeze('2026-10-20').expect(200);
    await freeze('2026-10-22').expect(200);
    expect((await freeze('2026-10-25').expect(409)).body.error).toBe('monthly_limit');
    expect((await check({ item: 'storyfreeze', day: '2026-10-25' })).body.error).toBe('monthly_limit');
    // Another user, and another month, are not affected.
    await freeze('2026-10-25', { user: 'meno' }).expect(200);
    pinClock(new Date('2026-11-05T12:00:00Z'));
    await freeze('2026-11-02').expect(200);
  });

  test('two spends for one day at once: one freezes it, the other is not_needed', async () => {
    const results = await Promise.all([freeze('2026-10-31'), freeze('2026-10-31')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await coll('story_streak_freezes').countDocuments()).toBe(1);
  });
});

describe('spotlight', () => {
  const WEEK = '2026-W44';   // NOW is Sunday 2026-11-01, the last day of W44
  const video = (over = {}) => coll('embed-video').insertOne({
    owner: 'badadib', permlink: 'vid', hive_author: 'badadib', hive_permlink: 'hive-vid', hive_title: 'My video',
    status: 'published', short: false, listed_on_3speak: true, createdAt: at(-DAY), duration: 90,
    thumbnail_url: 'https://img.example/t.jpg', manifest_cid: 'QmVid', hive_tags: ['Life'], ...over,
  });
  const book = (over = {}) => grant({ item: 'spotlight', author: 'badadib', permlink: 'vid', week: WEEK, bid: 5000, ...over });
  const feed = (query = {}) => request(app).get('/feeds/spotlight').query(query).expect(200);

  test('the week goes to the video, by its Hive post, and the home feed shows it until the week ends', async () => {
    await video();
    expect((await feed()).body).toEqual({ success: true, spotlight: null });
    spotlightRoutes._clearCache();
    expect((await check({ item: 'spotlight', author: 'badadib', permlink: 'vid', week: WEEK, bid: '5000' })).body).toEqual({ ok: true });

    expect((await book({ spendId: 'sp-1' }).expect(200)).body).toEqual({ ok: true, week: WEEK, until: '2026-11-02T00:00:00.000Z' });
    expect(await coll('home_spotlight').findOne({}, { projection: { _id: 0 } })).toEqual({
      week: WEEK, author: 'badadib', permlink: 'hive-vid', owner: 'badadib', user: 'badadib', bid: 5000, spendId: 'sp-1', at: NOW,
    });
    expect((await book({ spendId: 'sp-1' }).expect(200)).body).toEqual({ ok: true, already: true });

    const res = await feed();
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(res.body.spotlight).toEqual(expect.objectContaining({
      author: 'badadib', permlink: 'hive-vid', week: WEEK, until: '2026-11-02T00:00:00.000Z', owner: 'badadib',
      title: 'My video', duration: 90, tags_v2: ['life'],
      images: { thumbnail: 'https://img.example/t.jpg', poster: 'https://img.example/t.jpg' },
      spkvideo: { duration: 90, video_v2: 'vid', play_url: 'https://ipfs.3speak.tv/ipfs/QmVid' },
    }));
    expect(res.body.spotlight).not.toHaveProperty('promoted');
  });

  test('a week is taken once', async () => {
    await video();
    await book().expect(200);
    expect((await book().expect(409)).body.error).toBe('week_taken');
    expect((await check({ item: 'spotlight', author: 'badadib', permlink: 'vid', week: WEEK, bid: 1 })).body.error).toBe('week_taken');
  });

  test('two winners racing for one week: one gets it', async () => {
    await video();
    const results = await Promise.all([book(), book({ user: 'meno' })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409).body.error).toBe('week_taken');
  });

  test.each([
    ['short', { short: true }],
    ['unlisted', { listed_on_3speak: false }],
    ['not_published', { status: 'encoding' }],
  ])('a video that can not be promoted is ineligible (%s)', async (reason, over) => {
    await video(over);
    expect((await book().expect(409)).body).toEqual({ error: 'ineligible', reason, message: expect.any(String) });
  });

  test('an unknown video is ineligible, not_found', async () => {
    expect((await book().expect(409)).body).toMatchObject({ error: 'ineligible', reason: 'not_found' });
  });

  test('a later week is booked, but the feed shows only the current week', async () => {
    await video();
    await book({ week: '2026-W45' }).expect(200);
    expect((await feed()).body.spotlight).toBeNull();
  });

  test('taken down after the sale, or NSFW for a viewer who did not opt in: no spotlight', async () => {
    await video({ hive_tags: ['nsfw'] });
    await book().expect(200);
    expect((await feed()).body.spotlight).toBeNull();
    expect((await feed({ nsfw: 'true' })).body.spotlight).toMatchObject({ permlink: 'hive-vid' });
    await coll('embed-video').updateOne({}, { $set: { banned: true } });
    spotlightRoutes._clearCache();
    expect((await feed({ nsfw: 'true' })).body.spotlight).toBeNull();
  });

  test('the feed is cached for 30 seconds, and a read error is a 500', async () => {
    await video();
    await book().expect(200);
    expect((await feed()).body.spotlight).toBeTruthy();
    await coll('home_spotlight').deleteMany({});
    expect((await feed()).body.spotlight).toBeTruthy();
    pinClock(at(31 * 1000));
    expect((await feed()).body.spotlight).toBeNull();
    quiet();
    spotlightRoutes._clearCache();
    jest.spyOn(Collection.prototype, 'findOne').mockRejectedValueOnce(new Error('down'));
    await request(app).get('/feeds/spotlight').expect(500);
  });
});

describe('adcredit', () => {
  const campaign = (over = {}) => {
    const doc = {
      _id: new ObjectId(), selfPromo: true, hiveAccount: 'badadib', status: 'awaiting_payment',
      totalHbd: 1.5, paidHbd: 0, days: 3, requestedStartAt: null, startAt: null, endAt: null, createdAt: NOW, ...over,
    };
    return coll(AD_CAMPAIGNS_COLLECTION).insertOne(doc).then(() => doc);
  };
  const pay = (c, over = {}) => grant({ item: 'adcredit', campaignId: String(c._id), hbd: 1.5, ...over });
  const quote = (query = {}) => request(app).get('/advertise/selfpromo/points-quote').query(query).expect(200);

  test('pays the booking like a claim: scheduled, paid in HBD, one ledger row', async () => {
    const c = await campaign();
    expect((await check({ item: 'adcredit', campaignId: String(c._id), hbd: '1.5' })).body).toEqual({ ok: true });

    const res = await pay(c, { spendId: 'ad-1' }).expect(200);

    expect(res.body).toEqual({
      ok: true, campaignId: String(c._id), status: 'scheduled', startAt: NOW.toISOString(), endAt: at(3 * DAY).toISOString(),
    });
    expect(await coll(AD_CAMPAIGNS_COLLECTION).findOne({ _id: c._id })).toMatchObject({
      status: 'scheduled', paidHbd: 1.5, paidAssets: { HBD: 1.5 }, paidPointsHbd: 1.5, startAt: NOW, endAt: at(3 * DAY),
    });
    expect(await coll(AD_PAYMENTS_COLLECTION).find({}, { projection: { _id: 0 } }).toArray()).toEqual([{
      trx_id: 'points:ad-1', campaignId: c._id, from: 'badadib', amount: '1.500 HBD', hbd: 1.5,
      method: 'points', status: 'credited', processedAt: NOW,
    }]);
    expect((await pay(c, { spendId: 'ad-1' }).expect(200)).body).toEqual({ ok: true, already: true });
    expect((await pay(c).expect(409)).body.error).toBe('not_payable');
  });

  test('a requested start later than now is kept', async () => {
    const c = await campaign({ requestedStartAt: at(2 * DAY) });
    await pay(c).expect(200);
    expect(await coll(AD_CAMPAIGNS_COLLECTION).findOne({ _id: c._id })).toMatchObject({ startAt: at(2 * DAY), endAt: at(5 * DAY) });
  });

  test.each([
    ['somebody else\'s booking', { hiveAccount: 'meno' }, {}],
    ['a booking from an advertiser, not a self-promotion', { selfPromo: undefined }, {}],
    ['a booking paid already', { status: 'scheduled' }, {}],
    ['a booking with nothing left to pay', { paidHbd: 1.5 }, {}],
    ['the wrong amount', {}, { hbd: 1 }],
    ['the unpaid rest of a part paid booking, but not all of it', { paidHbd: 0.5, totalHbd: 2 }, { hbd: 2 }],
  ])('%s is not_payable', async (_label, over, body) => {
    const c = await campaign(over);
    expect((await pay(c, body).expect(409)).body.error).toBe('not_payable');
    expect(await coll(AD_PAYMENTS_COLLECTION).countDocuments()).toBe(0);
  });

  test('the unpaid rest of a part paid booking is payable', async () => {
    const c = await campaign({ paidHbd: 0.5, totalHbd: 2, paidAssets: { HIVE: 2 } });
    await pay(c, { hbd: 1.5 }).expect(200);
    expect(await coll(AD_CAMPAIGNS_COLLECTION).findOne({ _id: c._id })).toMatchObject({ paidHbd: 2, paidAssets: { HIVE: 2, HBD: 1.5 } });
  });

  test('an unknown campaign is not_payable', async () => {
    expect((await grant({ item: 'adcredit', campaignId: String(new ObjectId()), hbd: 1 }).expect(409)).body.error).toBe('not_payable');
  });

  test('at most AD_POINTS_MAX_HBD_MONTH a month, shown by the points quote', async () => {
    expect((await quote({ user: 'badadib' })).body).toEqual({ success: true, enabled: true, perHbd: 10000, maxHbdMonth: 2, usedHbdMonth: 0 });
    await pay(await campaign()).expect(200);
    const second = await campaign({ totalHbd: 1 });
    expect((await pay(second, { hbd: 1 }).expect(409)).body.error).toBe('monthly_limit');
    expect((await quote({ user: 'badadib' })).body.usedHbdMonth).toBe(1.5);
    expect((await quote()).body.usedHbdMonth).toBe(0);

    process.env.AD_POINTS_MAX_HBD_MONTH = '3';
    process.env.AD_POINTS_PER_HBD = '5000';
    expect((await quote()).body).toMatchObject({ perHbd: 5000, maxHbdMonth: 3 });
    await pay(second, { hbd: 1 }).expect(200);
    // A new month starts from nothing.
    process.env.AD_POINTS_MAX_HBD_MONTH = 'junk';
    pinClock(new Date('2026-12-01T00:00:00Z'));
    expect((await quote({ user: 'badadib' })).body).toMatchObject({ maxHbdMonth: 2, usedHbdMonth: 0 });
  });

  test('the quote says disabled while the points route does not exist, and a read error is a 500', async () => {
    delete process.env.POINTS_AWARD_SECRET;
    expect((await quote()).body.enabled).toBe(false);
    quiet();
    jest.spyOn(Collection.prototype, 'aggregate').mockImplementationOnce(() => { throw new Error('down'); });
    await request(app).get('/advertise/selfpromo/points-quote').query({ user: 'badadib' }).expect(500);
  });

  test('two spends at once for one booking pay it once', async () => {
    const c = await campaign();
    const results = await Promise.all([pay(c), pay(c)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await coll(AD_PAYMENTS_COLLECTION).countDocuments()).toBe(1);
  });

  test('a failed campaign write releases the ledger row, so the retry pays it', async () => {
    quiet();
    const c = await campaign();
    jest.spyOn(Collection.prototype, 'updateOne').mockRejectedValueOnce(new Error('write conflict'));
    await pay(c, { spendId: 'retry' }).expect(500);
    expect(await coll(AD_PAYMENTS_COLLECTION).countDocuments()).toBe(0);
    await pay(c, { spendId: 'retry' }).expect(200);
  });
});

describe('premierefront', () => {
  const MIN = 60 * 1000;
  const seed = (permlink, extra = {}) => coll('scheduled-posts').insertOne({
    owner: 'badadib', permlink, status: 'scheduled', scheduledOn: at(60 * MIN), title: 'Premiere',
    embedPermlink: `asset-${permlink}`, premiere: true, createdAt: NOW, updatedAt: NOW, ...extra,
  });
  const seat = (user, over = {}) => grant({ item: 'premierefront', owner: 'badadib', permlink: 'p1', user, ...over });

  test('a seat each, listed with the premiere oldest first', async () => {
    await seed('p1');
    expect((await check({ item: 'premierefront', owner: 'badadib', permlink: 'p1', user: 'fan-one' })).body).toEqual({ ok: true });

    expect((await seat('fan-one', { spendId: 'pf-1' }).expect(200)).body).toEqual({ ok: true, owner: 'badadib', permlink: 'p1' });
    pinClock(at(MIN));
    await seat('fan-two').expect(200);

    expect((await seat('fan-one', { spendId: 'pf-1' }).expect(200)).body).toEqual({ ok: true, already: true });
    expect((await seat('fan-one').expect(409)).body.error).toBe('already');
    const res = await request(app).get('/premieres/badadib/p1').expect(200);
    expect(res.body.premiere.frontRow).toEqual(['fan-one', 'fan-two']);
    expect(await premieres.frontRowOf('badadib', 'other')).toEqual([]);
  });

  test('a live premiere still takes seats; an ended one does not', async () => {
    await seed('p1', { scheduledOn: at(-MIN) });
    await seat('fan-one').expect(200);
    await coll('scheduled-posts').updateOne({}, { $set: { scheduledOn: at(-30 * DAY) } });
    expect((await seat('fan-two').expect(409)).body.error).toBe('ended');
  });

  test('a scheduled post that is not a premiere, or none, is not_a_premiere', async () => {
    await seed('p1', { premiere: false });
    expect((await seat('fan-one').expect(409)).body.error).toBe('not_a_premiere');
    expect((await seat('fan-one', { permlink: 'none' }).expect(409)).body.error).toBe('not_a_premiere');
  });

  test('two spends of one viewer at once: one seat', async () => {
    await seed('p1');
    const results = await Promise.all([seat('fan-one'), seat('fan-one')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await coll('premiere_front_row').countDocuments()).toBe(1);
  });

  test('a write error other than a duplicate is a 500', async () => {
    quiet();
    await seed('p1');
    jest.spyOn(Collection.prototype, 'insertOne').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 1 }));
    await seat('fan-one').expect(500);
  });
});

describe('encode', () => {
  const job = (permlink, over = {}) => coll('embed-jobs').insertOne({
    owner: 'badadib', permlink, status: 'pending', createdAt: at(-H), updatedAt: at(-H), ...over,
  });
  const rush = (permlink, over = {}) => grant({ item: 'encode', author: 'badadib', permlink, ...over });
  const jobOf = (permlink) => coll('embed-jobs').findOne({ permlink });

  test('the user\'s pending job goes first in line', async () => {
    await job('asset-1');
    expect((await check({ item: 'encode', author: 'badadib', permlink: 'asset-1' })).body).toEqual({ ok: true });

    expect((await rush('asset-1', { spendId: 'enc-1' }).expect(200)).body).toEqual({ ok: true, owner: 'badadib', permlink: 'asset-1' });
    expect(await jobOf('asset-1')).toMatchObject({ status: 'pending', priority: 1, updatedAt: NOW });
    expect(await coll('encode_priority_grants').findOne({}, { projection: { _id: 0 } }))
      .toEqual({ spendId: 'enc-1', user: 'badadib', owner: 'badadib', permlink: 'asset-1', at: NOW });
    expect((await rush('asset-1', { spendId: 'enc-1' }).expect(200)).body).toEqual({ ok: true, already: true });
    expect((await rush('asset-1').expect(409)).body.error).toBe('already');
  });

  test('found through the Hive post of the upload too', async () => {
    await coll('embed-video').insertOne({ owner: 'badadib', permlink: 'asset-2', hive_author: 'badadib', hive_permlink: 'my-post' });
    await job('asset-2');
    await rush('my-post').expect(200);
    expect((await jobOf('asset-2')).priority).toBe(1);
  });

  test.each([
    ['a job being encoded', () => job('asset-1', { status: 'encoding' }), {}],
    ['a finished job', () => job('asset-1', { status: 'completed' }), {}],
    ['no job yet', async () => {}, {}],
    ['somebody else\'s job', () => job('asset-1', { owner: 'meno' }), { author: 'meno' }],
    ['a post that maps to no pending job', () => coll('embed-video').insertOne({ owner: 'badadib', permlink: 'asset-9', hive_author: 'badadib', hive_permlink: 'asset-1' }), {}],
  ])('%s is not_waiting', async (_label, setup, over) => {
    await setup();
    expect((await rush('asset-1', over).expect(409)).body.error).toBe('not_waiting');
    expect(await coll('encode_priority_grants').countDocuments()).toBe(0);
  });

  test('two spends at once raise it once', async () => {
    await job('asset-1');
    const results = await Promise.all([rush('asset-1'), rush('asset-1')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await coll('encode_priority_grants').countDocuments()).toBe(1);
  });

  test('taken by an encoder between the read and the write: not_waiting, nothing kept', async () => {
    await job('asset-1');
    const real = Collection.prototype.updateOne;
    jest.spyOn(Collection.prototype, 'updateOne').mockImplementationOnce(async function (...args) {
      await coll('embed-jobs').updateOne({ permlink: 'asset-1' }, { $set: { status: 'encoding' } });
      return real.apply(this, args);
    });
    expect((await rush('asset-1').expect(409)).body.error).toBe('not_waiting');
    expect(await coll('encode_priority_grants').countDocuments()).toBe(0);
  });

  test('a failed write releases the ledger row', async () => {
    quiet();
    await job('asset-1');
    jest.spyOn(Collection.prototype, 'updateOne').mockRejectedValueOnce(new Error('write conflict'));
    await rush('asset-1', { spendId: 'retry' }).expect(500);
    expect(await coll('encode_priority_grants').countDocuments()).toBe(0);
    await rush('asset-1', { spendId: 'retry' }).expect(200);
  });
});
