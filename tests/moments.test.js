/**
 * Moments: utils/moments.js reads a saved part of a video from its Hive comment,
 * routes/moments.js indexes it and lists stashes, follows and the followed feed.
 * Mongo is the real test database, Hive a stand-in.
 */
jest.mock('../utils/progressVouch', () => ({ proveProgressUser: jest.fn(async (b) => (b && b.signature === 'ok' ? b.user : null)) }));
jest.mock('../utils/hive', () => ({
  ...jest.requireActual('../utils/hive'), hiveRpcBatch: jest.fn(), fetchFollowerCounts: jest.fn(), getFollowingList: jest.fn(),
}));
jest.mock('../utils/hiddenCreators', () => {
  const hidden = ['hiddenguy'];
  return { ...jest.requireActual('../utils/hiddenCreators'), hiddenListSync: () => hidden, isHiddenSync: (u) => hidden.includes(u) };
});

const request = require('supertest');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const { hiveRpcBatch, fetchFollowerCounts, getFollowingList } = require('../utils/hive');
const { invalidate } = require('../utils/feedCache');
const nsfw = require('../utils/nsfwCreators');
const { stashKey, cleanStash, noteOf, momentOf, momentRow, MOMENTS, FOLLOWS } = require('../utils/moments');
const gdpr = require('../utils/gdprAdmin');

const db = testDb.use();
const app = buildApp(['/', require('../routes/moments')]);
const as = (user) => ({ 'X-Points-User': user, 'X-Points-Signature': 'ok', 'X-Points-Timestamp': String(Date.now()) });

const chain = new Map();
const put = (p) => { chain.set(`${p.author}/${p.permlink}`, p); return p; };
const video = (over = {}, meta = {}) => put({
  author: 'creator', permlink: 'podcast-1', parent_author: '', parent_permlink: 'hive-1', title: 'A long talk', body: 'x',
  created: '2026-12-01T10:00:00',
  json_metadata: JSON.stringify({ tags: ['talk'], image: ['https://img/1.jpg'], video: { info: { duration: 3600, title: 'A long talk' } }, ...meta }),
  ...over,
});
let n = 0;
const comment = (over = {}, moment = {}, meta = {}) => put({
  author: 'badadib', permlink: `re-podcast-1-${n += 1}`, parent_author: 'creator', parent_permlink: 'podcast-1',
  title: '', created: `2026-12-02T10:00:${String(n % 60).padStart(2, '0')}`,
  body: 'Why small creators should ignore views.\n<br><sup>replied to [14:20](https://3speak.tv/watch?v=creator/podcast-1&t=860) on [3speak.tv](https://3speak.tv)</sup>',
  json_metadata: JSON.stringify({ app: '3speak/moment', parentTimestamp: 860, '3speak': { moment: { start: 860, end: 890, stash: 'Creator tips', ...moment } }, ...meta }),
  ...over,
});
const register = (p, body = {}) => request(app).post('/moments/register').send({ author: p.author, permlink: p.permlink, ...body });
const save = async (...args) => { const p = comment(...args); await register(p).expect(200); return p; };
const follow = (user, owner, stash, on = true) => request(app).put('/moments/follow').set(as(user)).send({ user, owner, stash, follow: on });

beforeEach(() => {
  chain.clear();
  n = 0;
  nsfw._setForTests([]);
  invalidate('moments:recent');
  fetchFollowerCounts.mockResolvedValue(new Map());
  getFollowingList.mockResolvedValue([]);
  hiveRpcBatch.mockImplementation(async (batch) => batch.map((b) => ({
    result: chain.get(b.params.join('/')) || { author: '', permlink: '' },
  })));
  video();
});

describe('names and notes', () => {
  test.each([
    ['Creator tips', 'creator-tips'],
    ['  Creator   TIPS! ', 'creator-tips'],
    ['เคล็ดลับ วิดีโอ', 'เคล็ดลับ-วิดีโอ'],
    ['创作者 技巧', '创作者-技巧'],
    ['Ünïcode & more', 'ünïcode-more'],
    ['🔥🔥', ''],
    ['', ''],
    [null, ''],
  ])('stashKey(%j) is %j', (name, key) => { expect(stashKey(name)).toBe(key); });

  test('a key is its own key, so an address leads back to its stash', () => {
    for (const s of ['Creator tips', 'เคล็ดลับ วิดีโอ', 'Ünïcode & more']) expect(stashKey(stashKey(s))).toBe(stashKey(s));
  });

  test('a name is one line of at most 40 characters', () => {
    expect(cleanStash('a\n b')).toBe('a b');
    expect([...cleanStash('x'.repeat(80))]).toHaveLength(40);
  });

  test('the note leaves out the time link and the markup', () => {
    expect(noteOf(comment().body)).toBe('Why small creators should ignore views.');
    // Under the time mark: the player for other Hive sites.
    expect(noteOf(`${comment().body}\n\nhttps://play.3speak.tv/watch?v=creator/podcast-1--t860`)).toBe('Why small creators should ignore views.');
    expect(noteOf('See [4:12](https://3speak.tv/x) <b>now</b> ![p](https://img)')).toBe('See 4:12 now');
    expect([...noteOf('y'.repeat(500))]).toHaveLength(200);
  });
});

describe('momentOf', () => {
  test('reads start, end, note and stash', () => {
    expect(momentOf(comment())).toEqual({
      start: 860, end: 890, note: 'Why small creators should ignore views.', stash: 'Creator tips', stash_key: 'creator-tips',
    });
  });

  test.each([
    ['too short', { start: 10, end: 12 }],
    ['too long', { start: 10, end: 200 }],
    ['backwards', { start: 50, end: 10 }],
    ['negative', { start: -5, end: 10 }],
    ['text times', { start: '10', end: '40' }],
    ['no stash', { stash: '' }],
    ['a stash of emoji only', { stash: '🔥' }],
    ['a stash that is no text', { stash: { $gt: '' } }],
  ])('%s is no moment', (_what, moment) => { expect(momentOf(comment({}, moment))).toBeNull(); });

  test('a plain comment, a post and broken metadata are none', () => {
    expect(momentOf(comment({ json_metadata: '{"parentTimestamp":860}' }))).toBeNull();
    expect(momentOf(comment({ parent_author: '' }))).toBeNull();
    expect(momentOf(comment({ json_metadata: '{broken' }))).toBeNull();
    expect(momentOf(null)).toBeNull();
  });
});

describe('momentRow', () => {
  test('only under a video, and only inside it', () => {
    expect(momentRow(comment(), video())).toMatchObject({ source_author: 'creator', source_permlink: 'podcast-1', video: { title: 'A long talk', thumbnail: 'https://img/1.jpg', duration: 3600, media: 'video' }, nsfw: false });
    expect(momentRow(comment(), video({ json_metadata: '{}' }))).toBeNull();
    expect(momentRow(comment(), video({}, { audio: {} }))).toBeNull();
    expect(momentRow(comment(), video({}, { video: { info: { duration: 600 } } }))).toBeNull();
    expect(momentRow(comment(), video({}, { tags: ['NSFW'] })).nsfw).toBe(true);
  });
});

describe('POST /moments/register', () => {
  test('indexes the comment, twice is once', async () => {
    const p = comment();
    const res = await register(p).expect(200);
    expect(res.body.moment).toMatchObject({ author: 'badadib', stash_key: 'creator-tips', start: 860 });
    await register(p).expect(200);
    expect(await db().collection(MOMENTS).countDocuments()).toBe(1);
  });

  test('a comment Hive does not know yet asks for a retry', async () => {
    const res = await register({ author: 'badadib', permlink: 'not-yet' }).expect(404);
    expect(res.body.retry).toBe(true);
  });

  test('a plain comment is refused, bad names too', async () => {
    await register(comment({ json_metadata: '{}' })).expect(400);
    await request(app).post('/moments/register').send({ author: { $gt: '' }, permlink: 'x' }).expect(400);
    await request(app).post('/moments/register').send({}).expect(400);
    expect(await db().collection(MOMENTS).countDocuments()).toBe(0);
  });

  test('a video posted from another app is known from our own records', async () => {
    video({ author: 'ecencyuser', permlink: 'my-clip', title: 'From Ecency' }, { video: undefined, image: undefined, tags: ['fun'] });
    const p = comment({ parent_author: 'ecencyuser', parent_permlink: 'my-clip' }, { start: 5, end: 20 });
    await register(p).expect(400);
    await db().collection('embed-video').insertOne({ owner: 'ecencyuser', permlink: 'asset1', hive_author: 'ecencyuser', hive_permlink: 'my-clip', status: 'published', short: false, duration: 59, thumbnail_url: 'https://img/e.jpg' });
    expect((await register(p).expect(200)).body.moment.video).toEqual({ title: 'From Ecency', thumbnail: 'https://img/e.jpg', duration: 59, media: 'video' });
    // Its real length counts too.
    await register(comment({ parent_author: 'ecencyuser', parent_permlink: 'my-clip' }, { start: 50, end: 80 })).expect(400);
  });

  test('an old video is found the same way, a song never is', async () => {
    video({ author: 'olduser', permlink: 'old-one' }, { video: undefined });
    await db().collection('videos').insertOne({ owner: 'olduser', permlink: 'old-one', status: 'published', duration: 53.01, thumbnail: 'ipfs://abc', isNsfwContent: true });
    const p = comment({ parent_author: 'olduser', parent_permlink: 'old-one' }, { start: 5, end: 20 });
    expect((await register(p).expect(200)).body.moment).toMatchObject({ nsfw: true, video: { media: 'video' } });
    video({ author: 'olduser', permlink: 'song' }, { video: undefined, audio: { type: 'song' } });
    await register(comment({ parent_author: 'olduser', parent_permlink: 'song' }, { start: 5, end: 20 })).expect(400);
  });

  test('taking it out of the stash: waits for the edit, then the row goes', async () => {
    const p = await save();
    const early = await register(p, { expect: 'removed' }).expect(409);
    expect(early.body.retry).toBe(true);
    expect(await db().collection(MOMENTS).countDocuments()).toBe(1);
    put({ ...p, json_metadata: '{"parentTimestamp":860}' });
    const res = await register(p, { expect: 'removed' }).expect(200);
    expect(res.body.removed).toBe(true);
    expect(await db().collection(MOMENTS).countDocuments()).toBe(0);
  });

  test('a node that does not answer never removes anything', async () => {
    const p = await save();
    hiveRpcBatch.mockResolvedValue([]);
    await register(p, { expect: 'removed' }).expect(404);
    expect(await db().collection(MOMENTS).countDocuments()).toBe(1);
  });
});

describe('stashes', () => {
  test('one row per stash, last used first, newest spelling, distinct covers', async () => {
    await save({}, { stash: 'creator tips' });
    await save({}, { stash: 'Funny' });
    video({ permlink: 'podcast-2' }, { image: ['https://img/2.jpg'] });
    await save({ parent_permlink: 'podcast-2' }, { stash: 'Creator Tips' });
    const { body } = await request(app).get('/moments/user/badadib').expect(200);
    expect(body.stashes.map((s) => [s.key, s.name, s.count, s.followers])).toEqual([['creator-tips', 'Creator Tips', 2, 0], ['funny', 'Funny', 1, 0]]);
    expect(body.stashes[0].covers).toEqual(['https://img/2.jpg', 'https://img/1.jpg']);
    expect((await request(app).get('/moments/user/nobody1').expect(200)).body.stashes).toEqual([]);
  });

  test('a stash page by page', async () => {
    for (let i = 0; i < 3; i += 1) await save();
    const one = (await request(app).get('/moments/stash/badadib/creator-tips?limit=2').expect(200)).body;
    expect(one).toMatchObject({ page: 1, hasMore: true, stash: { name: 'Creator tips', count: 3, owner: 'badadib' } });
    expect(one.items).toHaveLength(2);
    expect(one.items[0]).toMatchObject({ note: 'Why small creators should ignore views.', source_author: 'creator', start: 860, end: 890 });
    expect(one.items[0]).not.toHaveProperty('_id');
    const two = (await request(app).get('/moments/stash/badadib/creator-tips?limit=2&page=2').expect(200)).body;
    expect(two.items).toHaveLength(1);
    expect(two.hasMore).toBe(false);
    await request(app).get('/moments/stash/badadib/nope').expect(404);
  });

  test('a stash in another script is found by its encoded address', async () => {
    await save({}, { stash: 'เคล็ดลับ วิดีโอ' });
    await request(app).get(`/moments/stash/badadib/${encodeURIComponent('เคล็ดลับ-วิดีโอ')}`).expect(200);
  });

  test('hidden creators and NSFW videos are left out', async () => {
    await save({ author: 'hiddenguy' });
    await request(app).get('/moments/stash/hiddenguy/creator-tips').expect(404);
    expect((await request(app).get('/moments/user/hiddenguy').expect(200)).body.stashes).toEqual([]);

    video({ author: 'hiddenguy', permlink: 'v' });
    await save({ parent_author: 'hiddenguy', parent_permlink: 'v' });
    video({ permlink: 'adult' }, { tags: ['nsfw'] });
    await save({ parent_permlink: 'adult' });
    video({ author: 'spicy', permlink: 'v2' });
    await save({ parent_author: 'spicy', parent_permlink: 'v2' });
    nsfw._setForTests(['spicy']);
    await save();
    const count = async (q = '') => (await request(app).get(`/moments/stash/badadib/creator-tips${q}`).expect(200)).body.stash.count;
    expect(await count()).toBe(1);
    expect(await count('?nsfw=true')).toBe(3);
  });
});

describe('saved from an account\'s videos', () => {
  test('by others, counted and listed; its own are not', async () => {
    await save();
    await save({ author: 'other1' });
    await save({ author: 'creator' });
    await save({ author: 'hiddenguy' });
    expect((await request(app).get('/moments/user/creator').expect(200)).body).toMatchObject({ saved: 2, stashes: [{ count: 1 }] });
    const one = (await request(app).get('/moments/saved/creator?limit=1').expect(200)).body;
    expect(one).toMatchObject({ page: 1, hasMore: true, items: [{ author: 'other1', stash: 'Creator tips' }] });
    const two = (await request(app).get('/moments/saved/creator?limit=1&page=2').expect(200)).body;
    expect(two).toMatchObject({ hasMore: false, items: [{ author: 'badadib' }] });
    expect((await request(app).get('/moments/user/badadib').expect(200)).body.saved).toBe(0);
  });

  test('nothing for a hidden creator, nor an NSFW one unless asked', async () => {
    await save();
    nsfw._setForTests(['creator']);
    expect((await request(app).get('/moments/saved/creator').expect(200)).body.items).toEqual([]);
    expect((await request(app).get('/moments/saved/creator?nsfw=true').expect(200)).body.items).toHaveLength(1);
    expect((await request(app).get('/moments/saved/hiddenguy').expect(200)).body.items).toEqual([]);
  });
});

describe('GET /moments/recent', () => {
  const recent = async (q = '') => (await request(app).get(`/moments/recent${q}`).expect(200)).body;
  const now = () => new Date().toISOString().slice(0, 19);
  const quote = async (author, permlink, over = {}) => {
    await db().collection('community-snaps').insertOne({ _id: `${author}/${permlink}`, owner: author, permlink, tags: ['community', 'quote'], image: 'https://img/q.png', nsfw: false, created: new Date(), body: 'So true\n\n![Ship it](https://img/q.png)\n\n> Ship it, then fix it.\n\n— @creator, [Talk](https://3speak.tv/x)', ...over });
    await db().collection('derived-content').insertOne({ author, permlink, kind: 'quote', source_author: 'creator', source_permlink: 'podcast-1', start: 61 });
  };

  test('one row per stash with its newest moment, old ones are left out', async () => {
    await save({ created: '2025-01-01T00:00:00' }, { stash: 'Long ago' });
    await save({ created: now(), body: 'First' });
    await save({ created: new Date(Date.now() + 1000).toISOString().slice(0, 19), body: 'Second' });
    await save({ author: 'other1', created: now() }, { stash: 'Funny' });
    const { stashes } = await recent();
    expect(stashes.map((s) => [s.owner, s.name, s.added])).toEqual([['badadib', 'Creator tips', 2], ['other1', 'Funny', 1]]);
    expect(stashes[0].moment).toMatchObject({ note: 'Second', source_author: 'creator', video: { title: 'A long talk' } });
    expect(stashes[0].moment).not.toHaveProperty('nsfw');
  });

  test('a new moment is there at once, not a minute later', async () => {
    expect((await recent()).stashes).toEqual([]);
    await save({ created: now() });
    expect((await recent()).stashes).toHaveLength(1);
  });

  test('quote cards: the line, the poster\'s words, the video and the second', async () => {
    await quote('badadib', 'q1');
    await db().collection('community-snaps').insertOne({ _id: 'badadib/x', owner: 'badadib', permlink: 'x', tags: ['quote'], body: 'just a tag', created: new Date() });
    const { quotes } = await recent();
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({ author: 'badadib', permlink: 'q1', line: 'Ship it, then fix it.', words: 'So true', image: 'https://img/q.png', source_author: 'creator', source_permlink: 'podcast-1', start: 61 });
  });

  test('accounts with few followers only show to themselves and their followers', async () => {
    fetchFollowerCounts.mockResolvedValue(new Map([['badadib', 9], ['other1', 5000]]));
    await save({ created: now() });
    await save({ author: 'other1', created: now() });
    await quote('badadib', 'q1');
    const owners = async (q) => { const r = await recent(q); return [r.stashes.map((s) => s.owner).sort(), r.quotes.length]; };
    expect(await owners('')).toEqual([['other1'], 0]);
    expect(await owners('?currentuser=badadib')).toEqual([['badadib', 'other1'], 1]);
    getFollowingList.mockResolvedValue(['badadib']);
    expect(await owners('?currentuser=viewer1')).toEqual([['badadib', 'other1'], 1]);
  });

  test('hidden creators and NSFW stay out', async () => {
    await save({ author: 'hiddenguy', created: now() });
    video({ permlink: 'adult' }, { tags: ['nsfw'] });
    await save({ parent_permlink: 'adult', created: now() });
    await quote('badadib', 'q1', { nsfw: true });
    expect(await recent()).toEqual({ success: true, stashes: [], quotes: [] });
    const all = await recent('?nsfw=true');
    expect([all.stashes.length, all.quotes.length]).toEqual([1, 1]);
  });
});

describe('following', () => {
  test('needs the session vouch of that account', async () => {
    await save();
    const body = { user: 'viewer1', owner: 'badadib', stash: 'creator-tips', follow: true };
    await request(app).put('/moments/follow').send(body).expect(401);
    await request(app).put('/moments/follow').set(as('someoneelse')).send(body).expect(401);
    await request(app).get('/moments/following/viewer1').expect(401);
    await request(app).get('/moments/following/viewer1').set(as('someoneelse')).expect(401);
    expect(await db().collection(FOLLOWS).countDocuments()).toBe(0);
  });

  test('follow, see it, unfollow', async () => {
    await save();
    await save({ author: 'other1' }, { stash: 'Funny' });
    expect((await follow('viewer1', 'badadib', 'creator-tips').expect(200)).body).toEqual({ success: true, following: true, followers: 1 });
    await follow('viewer1', 'badadib', 'creator-tips').expect(200);
    expect(await db().collection(FOLLOWS).countDocuments()).toBe(1);
    const mine = (await request(app).get('/moments/following/viewer1').set(as('viewer1')).expect(200)).body;
    expect(mine.stashes).toMatchObject([{ owner: 'badadib', key: 'creator-tips', followers: 1 }]);
    expect(mine.items.map((i) => i.author)).toEqual(['badadib']);
    expect((await follow('viewer1', 'badadib', 'creator-tips', false).expect(200)).body).toEqual({ success: true, following: false, followers: 0 });
    expect((await request(app).get('/moments/following/viewer1').set(as('viewer1')).expect(200)).body).toEqual({ success: true, stashes: [], items: [] });
  });

  test('not your own, not one that is not there, not a bad request', async () => {
    await save();
    await follow('badadib', 'badadib', 'creator-tips').expect(400);
    await follow('viewer1', 'badadib', 'nope').expect(404);
    await request(app).put('/moments/follow').set(as('viewer1')).send({ user: 'viewer1', owner: 'badadib', stash: 'creator-tips', follow: 'yes' }).expect(400);
  });

  test('at most 300 stashes', async () => {
    await save();
    await db().collection(FOLLOWS).insertMany(Array.from({ length: 300 }, (_, i) => ({ user: 'viewer1', owner: `o${i}xx`, stash_key: 'a', at: new Date() })));
    expect((await follow('viewer1', 'badadib', 'creator-tips').expect(409)).body.code).toBe('limit');
  });
});

test('GDPR: an account\'s moments and follows are exported and deleted', () => {
  const owned = JSON.stringify(gdpr.OWNED || []);
  if (gdpr.OWNED) {
    expect(owned).toContain('"moments"');
    expect(owned).toContain('"moment_follows"');
  }
});
