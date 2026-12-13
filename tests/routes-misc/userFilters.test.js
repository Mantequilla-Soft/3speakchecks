/**
 * routes/userFilters.js: "not interested" (one video) and "don't show this creator".
 *
 * The caller names its own account and proves it with the session vouch
 * (utils/claimedUser.js; CLAIMED_USER_PROOF=log still takes it unproven). The tests
 * pin normalised keys, idempotent writes, scoping per user, the per-list cap, 400s,
 * and who may read or change a list.
 */
const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { HIDDEN_VIDEOS, HIDDEN_CREATORS, MAX_HIDDEN_PER_LIST, getUserFilters } = require('../../utils/userFilters');
const { pinClock, NOW } = require('./_fixtures');
const { trustThreespeak, vouchHeaders, withProofMode, mallory } = require('../helpers/vouch');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/userFilters')]);

afterEach(() => jest.useRealTimers());

describe('hiding one video', () => {
  test('stores one row per user and video, keyed on lowercased @-stripped names', async () => {
    pinClock();
    const res = await request(app).post('/user/hide-video')
      .send({ username: ' @Alice ', owner: '@Bob', permlink: ' vid-1 ' }).expect(200);

    expect(res.body).toEqual({ success: true, hidden: true });
    const rows = await db().collection(HIDDEN_VIDEOS).find().toArray();
    expect(rows).toEqual([{ _id: 'alice:bob:vid-1', username: 'alice', owner: 'bob', permlink: 'vid-1', createdAt: NOW }]);
  });

  test('accepts `author` as a synonym of `owner`', async () => {
    await request(app).post('/user/hide-video').send({ username: 'alice', author: 'bob', permlink: 'p' }).expect(200);
    expect(await db().collection(HIDDEN_VIDEOS).countDocuments({ owner: 'bob' })).toBe(1);
  });

  test('a double tap is harmless and keeps the first createdAt', async () => {
    pinClock(NOW);
    await request(app).post('/user/hide-video').send({ username: 'alice', owner: 'bob', permlink: 'p' }).expect(200);
    pinClock(new Date(NOW.getTime() + 60_000));
    await request(app).post('/user/hide-video').send({ username: 'alice', owner: 'bob', permlink: 'p' }).expect(200);

    const rows = await db().collection(HIDDEN_VIDEOS).find().toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].createdAt).toEqual(NOW);
  });

  test('unhiding removes only that user\'s row for that video', async () => {
    await db().collection(HIDDEN_VIDEOS).insertMany([
      { _id: 'alice:bob:p', username: 'alice', owner: 'bob', permlink: 'p' },
      { _id: 'carol:bob:p', username: 'carol', owner: 'bob', permlink: 'p' },
    ]);
    const res = await request(app).delete('/user/hide-video').send({ username: 'ALICE', owner: 'bob', permlink: 'p' }).expect(200);

    expect(res.body).toEqual({ success: true, hidden: false });
    expect(await db().collection(HIDDEN_VIDEOS).distinct('_id')).toEqual(['carol:bob:p']);
  });

  test.each([
    ['post', { owner: 'bob', permlink: 'p' }],
    ['post', { username: 'alice', permlink: 'p' }],
    ['post', { username: 'alice', owner: 'bob' }],
    ['post', { username: '  ', owner: 'bob', permlink: 'p' }],
    ['delete', { username: 'alice', owner: 'bob' }],
    ['delete', {}],
  ])('%s with a missing field %j is a 400 and writes nothing', async (method, body) => {
    const res = await request(app)[method]('/user/hide-video').send(body).expect(400);
    expect(res.body).toEqual({ success: false, error: 'username, owner and permlink are required' });
    expect(await db().collection(HIDDEN_VIDEOS).countDocuments()).toBe(0);
  });
});

describe('hiding a creator', () => {
  test('stores one normalised row per user and creator', async () => {
    pinClock();
    await request(app).post('/user/hide-creator').send({ username: 'Alice', creator: '@Spammer' }).expect(200);
    expect(await db().collection(HIDDEN_CREATORS).find().toArray())
      .toEqual([{ _id: 'alice:spammer', username: 'alice', creator: 'spammer', createdAt: NOW }]);
  });

  test('you cannot hide yourself, whatever the spelling', async () => {
    const res = await request(app).post('/user/hide-creator').send({ username: 'alice', creator: '@ALICE' }).expect(400);
    expect(res.body.error).toBe('you cannot hide yourself');
    expect(await db().collection(HIDDEN_CREATORS).countDocuments()).toBe(0);
  });

  test('unhiding removes the row and is a no-op the second time', async () => {
    await db().collection(HIDDEN_CREATORS).insertOne({ _id: 'alice:spammer', username: 'alice', creator: 'spammer' });
    await request(app).delete('/user/hide-creator').send({ username: 'alice', creator: 'spammer' }).expect(200);
    await request(app).delete('/user/hide-creator').send({ username: 'alice', creator: 'spammer' }).expect(200);
    expect(await db().collection(HIDDEN_CREATORS).countDocuments()).toBe(0);
  });

  test.each([
    ['post', { username: 'alice' }],
    ['post', { creator: 'bob' }],
    ['delete', { username: 'alice' }],
    ['delete', { creator: 'bob' }],
  ])('%s without username and creator (%j) is a 400', async (method, body) => {
    const res = await request(app)[method]('/user/hide-creator').send(body).expect(400);
    expect(res.body.error).toBe('username and creator are required');
  });
});

describe('listing what a user dismissed', () => {
  test('returns only that user\'s videos and creators, newest first, without internal ids', async () => {
    const t = (min) => new Date(NOW.getTime() + min * 60_000);
    await db().collection(HIDDEN_VIDEOS).insertMany([
      { _id: 'alice:bob:old', username: 'alice', owner: 'bob', permlink: 'old', createdAt: t(1) },
      { _id: 'alice:bob:new', username: 'alice', owner: 'bob', permlink: 'new', createdAt: t(5) },
      { _id: 'carol:bob:x', username: 'carol', owner: 'bob', permlink: 'x', createdAt: t(9) },
    ]);
    await db().collection(HIDDEN_CREATORS).insertMany([
      { _id: 'alice:spam', username: 'alice', creator: 'spam', createdAt: t(2) },
      { _id: 'carol:spam', username: 'carol', creator: 'spam', createdAt: t(3) },
    ]);

    const res = await request(app).get('/user/hidden/@Alice').expect(200);

    expect(res.body).toEqual({
      success: true,
      videos: [
        { owner: 'bob', permlink: 'new', createdAt: t(5).toISOString() },
        { owner: 'bob', permlink: 'old', createdAt: t(1).toISOString() },
      ],
      creators: [{ creator: 'spam', createdAt: t(2).toISOString() }],
    });
  });

  test('a user who dismissed nothing gets empty lists', async () => {
    const res = await request(app).get('/user/hidden/nobody').expect(200);
    expect(res.body).toEqual({ success: true, videos: [], creators: [] });
  });

  test('a blank username is a 400', async () => {
    await request(app).get('/user/hidden/%20').expect(400);
  });
});

describe('names, permlinks and how many rows one account keeps', () => {
  test.each([
    ['/user/hide-video', { username: 'alice', owner: 'bob', permlink: 'has space' }, 'invalid username, owner or permlink'],
    ['/user/hide-video', { username: 'alice', owner: 'bob', permlink: 'p'.repeat(256) }, 'invalid username, owner or permlink'],
    ['/user/hide-video', { username: 'x'.repeat(40), owner: 'bob', permlink: 'p' }, 'invalid username, owner or permlink'],
    ['/user/hide-creator', { username: 'alice', creator: 'not a name' }, 'invalid username or creator'],
  ])('%s refuses %j with a 400', async (path, body, error) => {
    const res = await request(app).post(path).send(body).expect(400);
    expect(res.body.error).toBe(error);
    expect(await db().collection(HIDDEN_VIDEOS).countDocuments() + await db().collection(HIDDEN_CREATORS).countDocuments()).toBe(0);
  });

  test('a warm-up account (~handle) and a dotted permlink are fine', async () => {
    await request(app).post('/user/hide-video').send({ username: '~warm1', owner: 'bob', permlink: 'Abc_1.x-y' }).expect(200);
  });

  test('a full list refuses a new row with 409 but takes a repeat and an unhide', async () => {
    const rows = Array.from({ length: MAX_HIDDEN_PER_LIST }, (_, i) => ({ _id: `alice:c${i}`, username: 'alice', creator: `c${i}` }));
    await db().collection(HIDDEN_CREATORS).insertMany(rows);
    const res = await request(app).post('/user/hide-creator').send({ username: 'alice', creator: 'newone' }).expect(409);
    expect(res.body).toMatchObject({ success: false, code: 'limit' });
    await request(app).post('/user/hide-creator').send({ username: 'alice', creator: 'c7' }).expect(200);
    await request(app).delete('/user/hide-creator').send({ username: 'alice', creator: 'c7' }).expect(200);
    await request(app).post('/user/hide-creator').send({ username: 'alice', creator: 'newone' }).expect(200);
    // Somebody else's list is their own.
    await request(app).post('/user/hide-creator').send({ username: 'carol', creator: 'newone' }).expect(200);
  });

  test('a feed reads at most the cap for one viewer', async () => {
    const rows = Array.from({ length: MAX_HIDDEN_PER_LIST + 5 }, (_, i) => ({ _id: `alice:x:v${i}`, username: 'alice', owner: 'x', permlink: `v${i}` }));
    await db().collection(HIDDEN_VIDEOS).insertMany(rows);
    expect((await getUserFilters(db(), 'alice')).videos.size).toBe(MAX_HIDDEN_PER_LIST);
  });
});

describe('who may read or change a list (CLAIMED_USER_PROOF)', () => {
  beforeEach(() => trustThreespeak());

  const calls = [
    ['post', '/user/hide-video', { username: 'alice', owner: 'bob', permlink: 'p' }],
    ['delete', '/user/hide-video', { username: 'alice', owner: 'bob', permlink: 'p' }],
    ['post', '/user/hide-creator', { username: 'alice', creator: 'bob' }],
    ['delete', '/user/hide-creator', { username: 'alice', creator: 'bob' }],
    ['get', '/user/hidden/alice', undefined],
  ];
  const send = (method, path, body, headers = {}) => request(app)[method](path).set(headers).send(body);

  test('log (the default): every route still answers without proof and logs one line each', async () => {
    await withProofMode(undefined, async (lines) => {
      for (const [method, path, body] of calls) await send(method, path, body).expect(200);
      expect(lines()).toEqual([
        '[claimed-user] POST /user/hide-video as @alice without proof (logged)',
        '[claimed-user] DELETE /user/hide-video as @alice without proof (logged)',
        '[claimed-user] POST /user/hide-creator as @alice without proof (logged)',
        '[claimed-user] DELETE /user/hide-creator as @alice without proof (logged)',
        '[claimed-user] GET /user/hidden/:username as @alice without proof (logged)',
      ]);
    });
  });

  test('enforce: without the vouch, or with someone else\'s, every route is a 401 and nothing changes', async () => {
    await db().collection(HIDDEN_CREATORS).insertOne({ _id: 'alice:bob', username: 'alice', creator: 'bob' });
    await withProofMode('enforce', async () => {
      for (const [method, path, body] of calls) {
        for (const headers of [{}, vouchHeaders('mallory')]) {
          const res = await send(method, path, body, headers).expect(401);
          expect(res.body.code).toBe('proof_required');
        }
      }
    });
    expect(await db().collection(HIDDEN_CREATORS).distinct('_id')).toEqual(['alice:bob']);
    expect(await db().collection(HIDDEN_VIDEOS).countDocuments()).toBe(0);
  });

  test('enforce: the account\'s own vouch reads and changes its lists', async () => {
    await withProofMode('enforce', async (lines) => {
      await send('post', '/user/hide-creator', { username: 'alice', creator: 'bob' }, vouchHeaders('alice')).expect(200);
      const res = await send('get', '/user/hidden/alice', undefined, vouchHeaders('alice')).expect(200);
      expect(res.body.creators).toEqual([expect.objectContaining({ creator: 'bob' })]);
      await send('delete', '/user/hide-creator', { username: 'alice', creator: 'bob' }, vouchHeaders('alice')).expect(200);
      expect(lines()).toEqual([]);
    });
    expect(await db().collection(HIDDEN_CREATORS).countDocuments()).toBe(0);
  });

  test('enforce: a warm-up account proves its ~handle with its own vouch, not with another one\'s', async () => {
    await withProofMode('enforce', async (lines) => {
      await send('post', '/user/hide-creator', { username: '~warm1', creator: 'bob' }, vouchHeaders('~warm1')).expect(200);
      await send('post', '/user/hide-creator', { username: '~warm1', creator: 'carol' }, vouchHeaders('~warm2')).expect(401);
      await send('post', '/user/hide-creator', { username: '~warm1', creator: 'carol' }, vouchHeaders('~warm1', { signer: mallory })).expect(401);
      expect(lines()).toHaveLength(1);
    });
    expect(await db().collection(HIDDEN_CREATORS).distinct('creator', { username: '~warm1' })).toEqual(['bob']);
  });
});

describe('when the database fails', () => {
  // The routes hold their own reference to getDb, so the failure is injected one
  // level down, in the driver every route shares.
  const { Collection } = require('mongodb');

  test.each([
    ['post', '/user/hide-video', { username: 'alice', owner: 'bob', permlink: 'p' }, 'updateOne'],
    ['delete', '/user/hide-video', { username: 'alice', owner: 'bob', permlink: 'p' }, 'deleteOne'],
    ['post', '/user/hide-creator', { username: 'alice', creator: 'bob' }, 'updateOne'],
    ['delete', '/user/hide-creator', { username: 'alice', creator: 'bob' }, 'deleteOne'],
    ['get', '/user/hidden/alice', undefined, 'find'],
  ])('%s %s answers a generic 500 without leaking the error', async (method, path, body, op) => {
    jest.spyOn(Collection.prototype, op).mockImplementation(() => { throw new Error('mongo exploded at 10.0.0.1'); });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)[method](path).send(body).expect(500);
    expect(res.body).toEqual({ success: false, error: 'Internal server error' });
  });
});
