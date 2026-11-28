/**
 * The bell's server-side "seen until" (utils/notifySeen.js, POST /notify/seen and
 * /notify/seen/get in routes/notify.js): four cursors per account that only move
 * forward and never past now, behind the session vouch, and covered by the GDPR
 * export and erasure. The vouch check is a stand-in; Mongo is the test database.
 */
jest.mock('../../utils/hiveAuth', () => ({
  verifyHiveAuthority: jest.fn(async () => ({ ok: false })),
  verifyDelegateVouch: jest.fn(async ({ signature }) => ({ ok: signature === 'good' })),
}));
jest.mock('../../utils/hive', () => ({ getFollowingList: jest.fn(async () => null) }));

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const gdpr = require('../../utils/gdprAdmin');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/notify')]);
const vouch = (user) => ({ user, signature: 'good', timestamp: Date.now() });
const EMPTY = { stories: null, podcasts: null, checker: null, points: null };

const get = (user) => request(app).post('/notify/seen/get').send(vouch(user));
const mark = (user, sections) => request(app).post('/notify/seen').send({ ...vouch(user), sections });

describe('POST /notify/seen/get', () => {
  test('an account that never saved anything gets four nulls and no row is made', async () => {
    const res = await get('badadib').expect(200);
    expect(res.body).toEqual({ success: true, sections: EMPTY });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await db().collection('notify-seen').countDocuments()).toBe(0);
  });
});

describe('POST /notify/seen', () => {
  test('saves the named sections, returns all four, and get reads them back', async () => {
    const res = await mark('badadib', { stories: '2026-11-20T10:00:00.000Z', points: '2026-11-21T08:30:00Z' }).expect(200);
    const want = { ...EMPTY, stories: '2026-11-20T10:00:00.000Z', points: '2026-11-21T08:30:00.000Z' };
    expect(res.body).toEqual({ success: true, sections: want });
    expect((await get('badadib').expect(200)).body.sections).toEqual(want);
    // Another account sees nothing of it.
    expect((await get('someone').expect(200)).body.sections).toEqual(EMPTY);
  });

  test('moves forward only: an older time from a second device never moves a cursor back', async () => {
    await mark('badadib', { podcasts: '2026-11-25T12:00:00.000Z', checker: '2026-11-25T12:00:00.000Z' }).expect(200);
    const res = await mark('badadib', {
      podcasts: '2026-11-20T00:00:00.000Z', // older: ignored
      checker: '2026-11-26T09:00:00.000Z', // newer: taken
      stories: '2026-11-01T00:00:00.000Z', // first time: taken
    }).expect(200);
    expect(res.body.sections).toEqual({
      stories: '2026-11-01T00:00:00.000Z',
      podcasts: '2026-11-25T12:00:00.000Z',
      checker: '2026-11-26T09:00:00.000Z',
      points: null,
    });
  });

  test('a time in the future is clamped to now', async () => {
    const before = Date.now();
    const res = await mark('badadib', { stories: '2099-01-01T00:00:00.000Z' }).expect(200);
    const saved = Date.parse(res.body.sections.stories);
    expect(saved).toBeGreaterThanOrEqual(before);
    expect(saved).toBeLessThanOrEqual(Date.now());
  });

  test('null leaves a section as it is; an empty map changes nothing', async () => {
    await mark('badadib', { points: '2026-11-25T12:00:00.000Z' }).expect(200);
    let res = await mark('badadib', { points: null, stories: null }).expect(200);
    expect(res.body.sections).toEqual({ ...EMPTY, points: '2026-11-25T12:00:00.000Z' });
    res = await mark('badadib', {}).expect(200);
    expect(res.body.sections).toEqual({ ...EMPTY, points: '2026-11-25T12:00:00.000Z' });
  });

  test('an unknown section name is a 400 and nothing is saved', async () => {
    const res = await mark('badadib', { stories: '2026-11-25T12:00:00.000Z', watched: '2026-11-25T12:00:00.000Z' }).expect(400);
    expect(res.body).toMatchObject({ success: false, error: 'unknown section', unknown: ['watched'], allowed: ['stories', 'podcasts', 'checker', 'points'] });
    expect(await db().collection('notify-seen').countDocuments()).toBe(0);
  });

  test.each([
    ['a word', { stories: 'yesterday' }],
    ['an empty string', { stories: '' }],
    ['an object', { stories: { $gt: 1 } }],
    ['a boolean', { podcasts: true }],
    ['zero', { checker: 0 }],
  ])('a bad date (%s) is a 400 and nothing is saved', async (_label, sections) => {
    const res = await mark('badadib', sections).expect(400);
    expect(res.body).toMatchObject({ success: false, error: 'invalid date' });
    expect(await db().collection('notify-seen').countDocuments()).toBe(0);
  });

  test.each([['missing', undefined], ['a list', ['stories']], ['a string', 'stories']])('sections %s is a 400', async (_label, sections) => {
    await request(app).post('/notify/seen').send({ ...vouch('badadib'), sections }).expect(400);
  });

  test('a bad or missing vouch is a 401 on both routes', async () => {
    const bad = { user: 'badadib', signature: 'bad', timestamp: Date.now() };
    await request(app).post('/notify/seen').send({ ...bad, sections: { stories: '2026-11-25T12:00:00.000Z' } }).expect(401);
    await request(app).post('/notify/seen/get').send(bad).expect(401);
    await request(app).post('/notify/seen').send({ user: 'badadib', sections: { stories: '2026-11-25T12:00:00.000Z' } }).expect(401);
    await request(app).post('/notify/seen/get').send({ user: 'badadib' }).expect(401);
    // A day-old vouch is too old.
    await request(app).post('/notify/seen/get').send({ user: 'badadib', signature: 'good', timestamp: Date.now() - 25 * 3600 * 1000 }).expect(401);
    expect(await db().collection('notify-seen').countDocuments()).toBe(0);
  });

  test('the row holds only the cursors: no items, no viewing', async () => {
    await mark('@BadAdib', { stories: '2026-11-25T12:00:00.000Z', checker: '2026-11-24T12:00:00.000Z' }).expect(200);
    const row = await db().collection('notify-seen').findOne({ _id: 'badadib' });
    expect(Object.keys(row).sort()).toEqual(['_id', 'sections', 'updatedAt']);
    expect(Object.keys(row.sections).sort()).toEqual(['checker', 'stories']);
    expect(row.sections.stories).toBeInstanceOf(Date);
  });
});

describe('GDPR', () => {
  test('notify-seen is OWNED by the user (deleted, not kept)', () => {
    expect(gdpr.OWNED).toContainEqual({ coll: 'notify-seen', field: '_id', scope: 'social' });
    expect(gdpr.EXPORT_ONLY.find((e) => e.coll === 'notify-seen')).toBeUndefined();
  });

  test('the export holds the account row, and erasure deletes it and only it', async () => {
    await mark('badadib', { stories: '2026-11-25T12:00:00.000Z' }).expect(200);
    await mark('someone', { points: '2026-11-25T12:00:00.000Z' }).expect(200);

    const out = await gdpr.exportUser(db(), 'badadib');
    expect(out.data['notify-seen']).toEqual([expect.objectContaining({ _id: 'badadib', sections: { stories: expect.any(Date) } })]);

    const dry = await gdpr.deleteUser(db(), 'badadib');
    expect(dry.breakdown['notify-seen']).toBe(1);
    expect(await db().collection('notify-seen').countDocuments({ _id: 'badadib' })).toBe(1);

    const res = await gdpr.deleteUser(db(), 'badadib', { dryRun: false });
    expect(res.breakdown['notify-seen']).toBe(1);
    expect(await db().collection('notify-seen').countDocuments({ _id: 'badadib' })).toBe(0);
    expect(await db().collection('notify-seen').countDocuments({ _id: 'someone' })).toBe(1);
  });
});
