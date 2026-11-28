/**
 * Channel memberships routes (routes/memberships.js) against a real MongoDB, with
 * real Hive signatures against a fake chain: the public reads (check, looks, by,
 * events, entitled, settings, members wall) and the signed settings / paid playlist
 * PUTs.
 */
process.env.MEMBERSHIPS_ENABLED = 'true';

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { hiveAccount, fakeHiveChain } = require('../helpers/hive');
const { NOW, pinClock } = require('./_fixtures');
const M = require('../../utils/memberships');

const app = buildApp(['/', require('../../routes/memberships')]);
const db = testDb.use();
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms) => new Date(NOW.getTime() - ms);

const alice = hiveAccount('alice', { postingDelegates: ['threespeak', 'peakd'] });
const bob = hiveAccount('bob');
const threespeak = hiveAccount('threespeak');
const peakd = hiveAccount('peakd');
const mallory = hiveAccount('mallory');

const TOKEN = 'token:vsc1BjSH1ed6mATyc9gCeJSuHW9PERd2x1Bv7p';
const SETTINGS = {
  enabled: true,
  offers: [
    { offerId: 10, asset: 'hbd', intervals: [{ interval: 'monthly', price: 5 }, { interval: 'yearly', price: 50 }] },
    { offerId: 11, asset: TOKEN, intervals: [{ interval: 'monthly', price: 500 }] },
  ],
  color: '#FF0055',
  badgeName: 'Fox Den',
  perks: { chatOnly: true, wall: true, stories: true },
  shopDiscountPct: 20,
};

const member = (channel, who, extra = {}) => ({
  channel, member: who, offerId: 10, asset: 'hbd', interval: 'monthly', since: ago(40 * DAY), paidUntil: new Date(NOW.getTime() + 20 * DAY),
  active: true, months: 1, source: 'subs', activatedAt: ago(40 * DAY), updatedAt: NOW, ...extra,
});

beforeEach(async () => {
  pinClock(NOW);
  fakeHiveChain([alice, bob, threespeak, peakd, mallory]);
  await db().collection('channel-membership-settings').insertOne({ channel: 'alice', ...SETTINGS, color: '#ff0055', updatedAt: ago(DAY) });
  await db().collection('channel-memberships').insertMany([
    member('alice', 'bob'),
    member('alice', 'carl', { since: ago(400 * DAY) }),
    member('alice', 'dora', { active: false }),
    member('erin', 'bob', { since: ago(10 * DAY) }),
  ]);
});
afterEach(() => jest.useRealTimers());

describe('switched off', () => {
  test('every route is a 404 while MEMBERSHIPS_ENABLED is not true', async () => {
    process.env.MEMBERSHIPS_ENABLED = 'false';
    try {
      await request(app).get('/memberships/alice').expect(404);
      await request(app).get('/memberships/check?channel=alice&user=bob').expect(404);
      await request(app).put('/memberships/alice/settings').send({}).expect(404);
    } finally {
      process.env.MEMBERSHIPS_ENABLED = 'true';
    }
  });
});

describe('GET /memberships/:channel', () => {
  test('the settings, no member list, cached for a minute', async () => {
    const res = await request(app).get('/memberships/alice').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.body).toEqual({
      success: true, channel: 'alice', enabled: true, offers: SETTINGS.offers, color: '#ff0055', badgeName: 'Fox Den',
      perks: { chatOnly: true, earlyAccess: false, polls: false, stories: true, emotes: false, newMemberAlert: false, wall: true },
      shopDiscountPct: 20, updatedAt: ago(DAY).toISOString(), paidPlaylists: [],
    });
  });

  test('a channel that never set anything gets the defaults', async () => {
    const res = await request(app).get('/memberships/zoe').expect(200);
    expect(res.body).toMatchObject({ channel: 'zoe', enabled: false, offers: [], color: null, badgeName: 'Member', shopDiscountPct: 0 });
  });

  test('an invalid channel is a 400', async () => {
    await request(app).get('/memberships/X!').expect(400);
  });
});

describe('GET /memberships/:channel/members (the wall)', () => {
  test('active members, longest first, with their months', async () => {
    const res = await request(app).get('/memberships/alice/members').expect(200);
    expect(res.body).toEqual({
      success: true, channel: 'alice', wall: true,
      members: [
        { member: 'carl', since: ago(400 * DAY).toISOString(), months: 13 },
        { member: 'bob', since: ago(40 * DAY).toISOString(), months: 1 },
      ],
    });
  });

  test('empty when the creator did not turn the wall on', async () => {
    await db().collection('channel-membership-settings').updateOne({ channel: 'alice' }, { $set: { 'perks.wall': false } });
    expect((await request(app).get('/memberships/alice/members').expect(200)).body).toEqual({ success: true, channel: 'alice', wall: false, members: [] });
  });
});

describe('GET /memberships/check', () => {
  test('a member: since, months, paid until, the channel\'s colour and badge', async () => {
    const res = await request(app).get('/memberships/check').query({ channel: 'alice', user: 'bob' }).expect(200);
    expect(res.body).toEqual({
      success: true, channel: 'alice', user: 'bob', member: true, since: ago(40 * DAY).toISOString(), months: 1,
      paidUntil: new Date(NOW.getTime() + 20 * DAY).toISOString(), color: '#ff0055', badgeName: 'Fox Den',
    });
  });

  test.each([['an inactive membership', 'dora'], ['no membership at all', 'zed']])('%s is not a member', async (_l, user) => {
    const res = await request(app).get('/memberships/check').query({ channel: 'alice', user }).expect(200);
    expect(res.body).toMatchObject({ member: false, since: null, months: 0, color: null, badgeName: null });
  });

  test('channel and user are required', async () => {
    await request(app).get('/memberships/check').query({ channel: 'alice' }).expect(400);
  });
});

describe('GET /memberships/looks', () => {
  test('only the members among the names, with colour, badge and months', async () => {
    const res = await request(app).get('/memberships/looks').query({ channel: 'alice', users: 'bob,carl,dora,zed,@BOB' }).expect(200);
    expect(res.body).toEqual({
      success: true, channel: 'alice',
      users: { bob: { color: '#ff0055', badgeName: 'Fox Den', months: 1 }, carl: { color: '#ff0055', badgeName: 'Fox Den', months: 13 } },
    });
  });

  test('100 names is fine, 101 is a 400', async () => {
    const names = (n) => Array.from({ length: n }, (_, i) => `user${i}`).join(',');
    await request(app).get('/memberships/looks').query({ channel: 'alice', users: names(100) }).expect(200);
    const res = await request(app).get('/memberships/looks').query({ channel: 'alice', users: names(101) }).expect(400);
    expect(res.body.error).toBe('at most 100 users');
  });
});

describe('GET /memberships/by/:user', () => {
  test('every channel the user is an active member of', async () => {
    const res = await request(app).get('/memberships/by/bob').expect(200);
    expect(res.body.channels).toEqual([
      expect.objectContaining({ channel: 'alice', months: 1, color: '#ff0055', badgeName: 'Fox Den' }),
      expect.objectContaining({ channel: 'erin', months: 0, color: null, badgeName: 'Member' }),
    ]);
  });
});

describe('GET /memberships/events', () => {
  test('members who joined after `since`, oldest first; old members seen for the first time are no alert', async () => {
    await db().collection('channel-memberships').insertMany([
      member('alice', 'newbie', { since: ago(5 * 60 * 1000), activatedAt: ago(60 * 1000) }),
      member('alice', 'oldtimer', { since: ago(300 * DAY), activatedAt: ago(30 * 1000) }),
      member('erin', 'fresh', { since: ago(2 * 60 * 1000), activatedAt: ago(90 * 1000) }),
    ]);
    const res = await request(app).get('/memberships/events').query({ since: ago(10 * 60 * 1000).toISOString() }).expect(200);
    expect(res.body.events).toEqual([
      { channel: 'erin', member: 'fresh', at: ago(90 * 1000).toISOString() },
      { channel: 'alice', member: 'newbie', at: ago(60 * 1000).toISOString() },
    ]);
    expect(res.body.next).toBe(ago(30 * 1000).toISOString());

    const one = await request(app).get('/memberships/events').query({ since: ago(10 * 60 * 1000).toISOString(), channel: 'alice' }).expect(200);
    expect(one.body.events.map((e) => e.member)).toEqual(['newbie']);
  });

  test('a bad since is a 400', async () => {
    await request(app).get('/memberships/events').query({ since: 'yesterday-ish' }).expect(400);
  });
});

describe('GET /memberships/entitled (the gate)', () => {
  const entitled = (q) => request(app).get('/memberships/entitled').query(q);
  beforeEach(async () => {
    await db().collection('embed-video').insertOne({ owner: 'alice', permlink: 'asset01', hive_permlink: 'my-hive-post' });
    await db().collection('playlists').insertMany([
      { _id: 'playlist-0001', owner: 'alice', items: [{ author: 'alice', permlink: 'my-hive-post' }, { author: 'erin', permlink: 'erins-video' }] },
      { _id: 'playlist-0002', owner: 'alice', items: [] },
    ]);
    await db().collection('paid-playlists').insertMany([
      { playlistId: 'playlist-0001', channel: 'alice', offerId: 20, asset: 'hbd', price: 3 },
      { playlistId: 'playlist-0002', channel: 'alice', offerId: 21, asset: 'hbd', price: 3 },
    ]);
    await db().collection('playlist-purchases').insertMany([
      { playlistId: 'playlist-0001', buyer: 'pat', channel: 'alice', offerId: 20, trxId: 't1', at: ago(DAY) },
      { playlistId: 'playlist-0002', buyer: 'quin', channel: 'alice', offerId: 21, trxId: 't2', at: ago(DAY) },
    ]);
  });

  test('an active member: allowed via member', async () => {
    const res = await entitled({ user: 'bob', channel: 'alice', video: 'asset01' }).expect(200);
    expect(res.body).toEqual({ success: true, allowed: true, via: 'member' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test.each([
    ['by the gate videoId (embed asset permlink)', 'asset01'],
    ['by the Hive permlink', 'my-hive-post'],
    ['by author/permlink', 'alice/my-hive-post'],
  ])('a buyer of a paid playlist holding the video, %s: allowed via playlist', async (_l, video) => {
    expect((await entitled({ user: 'pat', channel: 'alice', video }).expect(200)).body).toEqual({ success: true, allowed: true, via: 'playlist' });
  });

  test('the gate\'s playlist hint (comma list) counts for a paid playlist of that channel the user bought', async () => {
    expect((await entitled({ user: 'quin', channel: 'alice', video: 'asset01', playlist: 'nope-0000x,playlist-0002' })).body.via).toBe('playlist');
  });

  test.each([
    ['nobody in particular', { user: 'zed', channel: 'alice', video: 'asset01' }],
    ['a lapsed member', { user: 'dora', channel: 'alice', video: 'asset01' }],
    ['a buyer of a playlist that does not hold the video', { user: 'quin', channel: 'alice', video: 'asset01' }],
    ['a buyer asking about another creator\'s video in that playlist', { user: 'pat', channel: 'erin', video: 'erins-video' }],
    ['a buyer naming another channel in the video', { user: 'pat', channel: 'alice', video: 'erin/erins-video' }],
    ['a member of another channel', { user: 'bob', channel: 'zoe', video: 'x' }],
  ])('%s: not allowed', async (_l, q) => {
    expect((await entitled(q).expect(200)).body).toEqual({ success: true, allowed: false, via: null });
  });

  test('user and channel are required', async () => {
    await entitled({ user: 'bob' }).expect(400);
  });

  test('with MEMBERSHIPS_INTERNAL_KEY set, x-api-key is required', async () => {
    process.env.MEMBERSHIPS_INTERNAL_KEY = 'test-memberships-key';
    try {
      await entitled({ user: 'bob', channel: 'alice' }).expect(401);
      await entitled({ user: 'bob', channel: 'alice' }).set('x-api-key', 'wrong').expect(401);
      await entitled({ user: 'bob', channel: 'alice' }).set('x-api-key', 'test-memberships-key').expect(200);
    } finally {
      delete process.env.MEMBERSHIPS_INTERNAL_KEY;
    }
  });
});

describe('PUT /memberships/:channel/settings (signed by the creator)', () => {
  const NEW = { ...SETTINGS, color: '#00aa33', badgeName: 'Pack', shopDiscountPct: 10 };
  const signed = (signer, { channel = 'alice', settings = NEW, ts = Date.now() } = {}) => ({
    settings, timestamp: ts, signature: signer.sign(M.signedMessage('settings', channel, M.bodyHash(settings), ts)),
  });
  const put = (body, channel = 'alice') => request(app).put(`/memberships/${channel}/settings`).send(body);
  const saved = () => db().collection('channel-membership-settings').findOne({ channel: 'alice' });
  beforeEach(() => db().collection('embed-users').insertOne({ username: 'alice', premium: true }));

  test('no signature is a 401 that names the message to sign', async () => {
    const res = await put({ settings: NEW }).expect(401);
    expect(res.body.expected_message).toBe(`3speak-memberships|settings|alice|${M.bodyHash(NEW)}|<ms>`);
  });

  test('the creator saves; key order in the body does not change the hash', async () => {
    const reordered = Object.fromEntries(Object.entries(NEW).reverse());
    const body = signed(alice);
    const res = await put({ ...body, settings: reordered }).expect(200);
    expect(res.body.settings).toMatchObject({ channel: 'alice', color: '#00aa33', badgeName: 'Pack', shopDiscountPct: 10 });
    expect(await saved()).toMatchObject({ color: '#00aa33', badgeName: 'Pack', updatedBy: 'alice', updatedAt: NOW });
  });

  test('@threespeak may sign for a creator who granted it posting authority', async () => {
    await put(signed(threespeak)).expect(200);
    expect(await saved()).toMatchObject({ badgeName: 'Pack', updatedBy: 'threespeak' });
  });

  test.each([
    ['a stranger', () => signed(mallory)],
    ['a delegate we do not sign with', () => signed(peakd)],
    ['a signature over other settings', () => ({ ...signed(alice), settings: { ...NEW, shopDiscountPct: 50 } })],
    ['a signature for another channel', () => signed(bob, { channel: 'bob' })],
    ['a signature over another timestamp', () => ({ ...signed(alice), timestamp: Date.now() - 1000 })],
    ['a signature that is not one', () => ({ ...signed(alice), signature: 'nonsense' })],
  ])('%s is a 401 and nothing changes', async (_l, body) => {
    await put(body()).expect(401);
    expect(await saved()).toMatchObject({ badgeName: 'Fox Den' });
  });

  test.each([
    ['five minutes old and more', -6 * 60 * 1000],
    ['from the future', 6 * 60 * 1000],
  ])('a signature %s is a 401', async (_l, skew) => {
    const res = await put(signed(alice, { ts: Date.now() + skew })).expect(401);
    expect(res.body.error).toBe('timestamp out of tolerance');
  });

  test.each([
    ['no enabled flag', { ...NEW, enabled: undefined }],
    ['a bad colour', { ...NEW, color: 'red' }],
    ['a discount over 50', { ...NEW, shopDiscountPct: 60 }],
    ['an unknown asset', { ...NEW, offers: [{ offerId: 3, asset: 'btc', intervals: [] }] }],
    ['an offer listed twice', { ...NEW, offers: [{ offerId: 3, asset: 'hbd' }, { offerId: 3, asset: 'hive' }] }],
    ['a perk that is not a boolean', { ...NEW, perks: { wall: 'yes' } }],
    ['a badge name too long', { ...NEW, badgeName: 'x'.repeat(25) }],
  ])('%s is a 400', async (_l, settings) => {
    await put(signed(alice, { settings })).expect(400);
  });

  test('turning memberships ON needs 3Speak Pro; turning them off does not', async () => {
    await db().collection('embed-users').updateOne({ username: 'alice' }, { $set: { premium: false } });
    expect((await put(signed(alice)).expect(403)).body.error).toBe('pro_required');
    await put(signed(alice, { settings: { ...NEW, enabled: false } })).expect(200);
    expect((await saved()).enabled).toBe(false);
  });
});

describe('PUT /memberships/:channel/playlists/:playlistId (signed by the creator)', () => {
  const PL = { playlistId: 'playlist-0001', offerId: 20, asset: 'hbd', price: 3 };
  const signed = (signer, playlist = PL, ts = Date.now()) => ({
    playlist, timestamp: ts, signature: signer.sign(M.signedMessage('playlist', 'alice', M.bodyHash(playlist), ts)),
  });
  const put = (body, id = 'playlist-0001') => request(app).put(`/memberships/alice/playlists/${id}`).send(body);
  beforeEach(() => db().collection('playlists').insertMany([
    { _id: 'playlist-0001', owner: 'alice', items: [] },
    { _id: 'playlist-0003', owner: 'alice', items: [] },
    { _id: 'playlist-0009', owner: 'bob', items: [] },
  ]));

  test('the creator puts their own playlist up for sale', async () => {
    const res = await put(signed(alice)).expect(200);
    expect(res.body.playlist).toEqual({ ...PL, enabled: true, channel: 'alice' });
    expect(await db().collection('paid-playlists').findOne({ playlistId: 'playlist-0001' })).toMatchObject({ channel: 'alice', offerId: 20, price: 3 });
    expect((await request(app).get('/memberships/alice').expect(200)).body.paidPlaylists).toEqual([{ playlistId: 'playlist-0001', offerId: 20, asset: 'hbd', price: 3 }]);
  });

  test('a playlist of someone else is a 404', async () => {
    const pl = { ...PL, playlistId: 'playlist-0009' };
    await put(signed(alice, pl), 'playlist-0009').expect(404);
  });

  test('one offer sells one playlist', async () => {
    await put(signed(alice)).expect(200);
    const pl = { ...PL, playlistId: 'playlist-0003' };
    await put(signed(alice, pl), 'playlist-0003').expect(409);
  });

  test('the path and the signed body must name the same playlist', async () => {
    await put(signed(alice), 'playlist-0003').expect(400);
  });

  test('a bad or old signature is a 401', async () => {
    await put(signed(mallory)).expect(401);
    await put(signed(alice, PL, Date.now() - 10 * 60 * 1000)).expect(401);
  });
});

describe('one-time unlock of a single post', () => {
  const POST = { permlink: 'my-hive-post', offerId: 30, asset: TOKEN, price: 250 };
  const signed = (signer, post = POST, ts = Date.now(), channel = 'alice') => ({
    post, timestamp: ts, signature: signer.sign(M.signedMessage('post', channel, M.bodyHash(post), ts)),
  });
  const put = (body, permlink = POST.permlink, channel = 'alice') => request(app).put(`/memberships/${channel}/posts/${permlink}`).send(body);
  const paidPost = () => db().collection('paid-posts').findOne({ videoId: 'asset01' });
  beforeEach(async () => {
    await db().collection('embed-users').insertOne({ username: 'alice', premium: true });
    await db().collection('embed-video').insertMany([
      { owner: 'alice', permlink: 'asset01', hive_permlink: 'my-hive-post' },
      { owner: 'alice', permlink: 'asset02', hive_permlink: 'second-post' },
      { owner: 'bob', permlink: 'bobasset', hive_permlink: 'bobs-post' },
    ]);
  });

  describe('PUT /memberships/:channel/posts/:permlink (signed by the author)', () => {
    test('the author sets a one-time price, stored under the gate videoId', async () => {
      const res = await put(signed(alice)).expect(200);
      expect(res.body.post).toEqual({
        videoId: 'asset01', author: 'alice', permlink: 'my-hive-post', channel: 'alice', offerId: 30, asset: TOKEN, price: 250, enabled: true,
      });
      expect(await paidPost()).toMatchObject({ updatedBy: 'alice', updatedAt: NOW });
    });

    test('the embed asset permlink works as well, and @threespeak may sign', async () => {
      const post = { ...POST, permlink: 'asset01' };
      await put(signed(threespeak, post), 'asset01').expect(200);
      expect(await paidPost()).toMatchObject({ permlink: 'my-hive-post', updatedBy: 'threespeak' });
    });

    test('a post of another author is a 404: only the post\'s own author sells it', async () => {
      const post = { ...POST, permlink: 'bobs-post' };
      await put(signed(alice, post), 'bobs-post').expect(404);
      expect(await db().collection('paid-posts').countDocuments()).toBe(0);
    });

    test('one offer sells one post (and never a playlist as well)', async () => {
      await put(signed(alice)).expect(200);
      await put(signed(alice)).expect(200);   // the same post again is an update
      const second = { ...POST, permlink: 'second-post' };
      expect((await put(signed(alice, second), 'second-post').expect(409)).body.error).toBe('offer already sells another playlist or post');
      await db().collection('playlists').insertOne({ _id: 'playlist-0005', owner: 'alice', items: [] });
      const pl = { playlistId: 'playlist-0005', offerId: 30, asset: 'hbd', price: 3 };
      const ts = Date.now();
      await request(app).put('/memberships/alice/playlists/playlist-0005').send({
        playlist: pl, timestamp: ts, signature: alice.sign(M.signedMessage('playlist', 'alice', M.bodyHash(pl), ts)),
      }).expect(409);
    });

    test('pricing a post needs 3Speak Pro; taking it off sale does not', async () => {
      await db().collection('embed-users').updateOne({ username: 'alice' }, { $set: { premium: false } });
      expect((await put(signed(alice)).expect(403)).body.error).toBe('pro_required');
      await put(signed(alice, { ...POST, enabled: false })).expect(200);
    });

    test.each([
      ['a stranger', () => signed(mallory)],
      ['a playlist signature', () => ({ ...signed(alice), signature: alice.sign(M.signedMessage('playlist', 'alice', M.bodyHash(POST), Date.now())) })],
      ['a signature over another price', () => ({ ...signed(alice), post: { ...POST, price: 1 } })],
      ['an old signature', () => signed(alice, POST, Date.now() - 10 * 60 * 1000)],
    ])('%s is a 401', async (_l, body) => {
      await put(body()).expect(401);
      expect(await db().collection('paid-posts').countDocuments()).toBe(0);
    });

    test('the path and the signed body must name the same post; bad fields are a 400', async () => {
      await put(signed(alice), 'second-post').expect(400);
      await put(signed(alice, { ...POST, price: 0 })).expect(400);
      await put(signed(alice, { ...POST, asset: 'eth' })).expect(400);
    });
  });

  describe('GET /memberships/posts/:author/:permlink', () => {
    test('the price, by Hive permlink or by asset permlink', async () => {
      await put(signed(alice)).expect(200);
      const want = { success: true, oneTime: true, author: 'alice', permlink: 'my-hive-post', videoId: 'asset01', offerId: 30, asset: TOKEN, price: 250 };
      expect((await request(app).get('/memberships/posts/alice/my-hive-post').expect(200)).body).toEqual(want);
      expect((await request(app).get('/memberships/posts/alice/asset01').expect(200)).body).toEqual(want);
    });

    test('not for sale, off sale, or another author: oneTime false', async () => {
      expect((await request(app).get('/memberships/posts/alice/second-post').expect(200)).body).toEqual({ success: true, oneTime: false });
      await put(signed(alice)).expect(200);
      expect((await request(app).get('/memberships/posts/bob/my-hive-post').expect(200)).body.oneTime).toBe(false);
      await put(signed(alice, { ...POST, enabled: false })).expect(200);
      expect((await request(app).get('/memberships/posts/alice/my-hive-post').expect(200)).body.oneTime).toBe(false);
    });
  });

  describe('GET /memberships/entitled via post', () => {
    beforeEach(() => db().collection('post-purchases').insertOne({ videoId: 'asset01', buyer: 'walkin', channel: 'alice', offerId: 30, trxId: 't9', at: ago(DAY) }));
    const entitled = (q) => request(app).get('/memberships/entitled').query(q);

    test.each([['asset01'], ['my-hive-post'], ['alice/my-hive-post']])('a buyer who is no member watches THAT post (video=%s)', async (video) => {
      expect((await entitled({ user: 'walkin', channel: 'alice', video }).expect(200)).body).toEqual({ success: true, allowed: true, via: 'post' });
    });

    test('but no other post of the channel', async () => {
      expect((await entitled({ user: 'walkin', channel: 'alice', video: 'asset02' }).expect(200)).body).toEqual({ success: true, allowed: false, via: null });
    });

    test('a member still gets in as a member', async () => {
      expect((await entitled({ user: 'bob', channel: 'alice', video: 'asset01' }).expect(200)).body.via).toBe('member');
    });
  });
});

describe('GET /memberships/purchases', () => {
  const purchasesOf = (q) => request(app).get('/memberships/purchases').query(q);
  beforeEach(async () => {
    await db().collection('paid-posts').insertOne({ videoId: 'asset01', author: 'alice', permlink: 'my-hive-post', channel: 'alice', offerId: 30, asset: 'hbd', price: 1 });
    await db().collection('post-purchases').insertMany([
      { videoId: 'asset01', buyer: 'walkin', channel: 'alice', offerId: 30, trxId: 't1', at: ago(DAY) },
      { videoId: 'gone01', buyer: 'walkin', channel: 'erin', offerId: 40, trxId: 't2', at: ago(2 * DAY) },
      { videoId: 'asset01', buyer: 'other', channel: 'alice', offerId: 30, trxId: 't3', at: ago(DAY) },
    ]);
    await db().collection('playlist-purchases').insertOne({ playlistId: 'playlist-0001', buyer: 'walkin', channel: 'alice', offerId: 20, trxId: 't4', at: ago(3 * DAY) });
  });

  test('everything the user bought once, newest first, never cached', async () => {
    const res = await purchasesOf({ user: 'walkin' }).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      user: 'walkin',
      posts: [
        { videoId: 'asset01', author: 'alice', permlink: 'my-hive-post', channel: 'alice', at: ago(DAY).toISOString() },
        // a post whose price row is gone still shows as bought
        { videoId: 'gone01', author: 'erin', permlink: null, channel: 'erin', at: ago(2 * DAY).toISOString() },
      ],
      playlists: [{ playlistId: 'playlist-0001', channel: 'alice', at: ago(3 * DAY).toISOString() }],
    });
  });

  test('for one channel only', async () => {
    const res = await purchasesOf({ user: 'walkin', channel: 'erin' }).expect(200);
    expect(res.body.posts.map((p) => p.videoId)).toEqual(['gone01']);
    expect(res.body.playlists).toEqual([]);
  });

  test('nothing bought is empty lists; a bad user or channel is a 400', async () => {
    expect((await purchasesOf({ user: 'zed' }).expect(200)).body).toEqual({ success: true, user: 'zed', posts: [], playlists: [] });
    await purchasesOf({}).expect(400);
    await purchasesOf({ user: 'walkin', channel: 'X!' }).expect(400);
  });

  test('a 404 while memberships are off', async () => {
    process.env.MEMBERSHIPS_ENABLED = 'false';
    try {
      await purchasesOf({ user: 'walkin' }).expect(404);
    } finally {
      process.env.MEMBERSHIPS_ENABLED = 'true';
    }
  });
});

describe('GET /memberships/channels (the collect keeper)', () => {
  test('every enabled channel with its subscription offers, by name; disabled ones left out', async () => {
    await db().collection('channel-membership-settings').insertMany([
      { channel: 'zara', enabled: true, offers: [{ offerId: 50, asset: 'hive', intervals: [{ interval: 'monthly', price: 1 }] }] },
      { channel: 'mute', enabled: false, offers: [{ offerId: 60, asset: 'hbd', intervals: [] }] },
      { channel: 'bare', enabled: true },
    ]);
    await db().collection('paid-posts').insertOne({ videoId: 'asset01', author: 'alice', channel: 'alice', offerId: 30, asset: 'hbd', price: 1 });
    const res = await request(app).get('/memberships/channels').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.body).toEqual({
      success: true,
      channels: [
        { channel: 'alice', offers: [{ offerId: 10, asset: 'hbd' }, { offerId: 11, asset: TOKEN }] },
        { channel: 'bare', offers: [] },
        { channel: 'zara', offers: [{ offerId: 50, asset: 'hive' }] },
      ],
    });
  });

  test('a 404 while memberships are off', async () => {
    process.env.MEMBERSHIPS_ENABLED = 'false';
    try {
      await request(app).get('/memberships/channels').expect(404);
    } finally {
      process.env.MEMBERSHIPS_ENABLED = 'true';
    }
  });
});
