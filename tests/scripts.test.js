/**
 * Scripts (routes/scripts.js over services/scripts.js) against the real test
 * database: projects, the three saved parts with their revs, versions, presence,
 * collaborators and their roles, comments, limits, and what GDPR export/erase do.
 * Also the content plan: a project's plan day and time, and /script-plan (the
 * posting rhythm), and warm-up `~handle` accounts signing in.
 */
jest.mock('../utils/progressVouch', () => ({ proveProgressUser: jest.fn(async (b) => (b && b.signature === 'ok' ? b.user : null)) }));
jest.mock('../utils/hive', () => ({ ...jest.requireActual('../utils/hive'), hiveRpcCall: jest.fn() }));

const request = require('supertest');
const { ObjectId } = require('mongodb');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const hive = require('../utils/hive');
const scripts = require('../services/scripts');
const router = require('../routes/scripts');
const gdpr = require('../utils/gdprAdmin');

const db = testDb.use();
const app = buildApp(['/', router]);

const as = (user) => ({ 'X-Points-User': user, 'X-Points-Signature': 'ok', 'X-Points-Timestamp': String(Date.now()) });
const api = (method, path, user = 'badadib') => request(app)[method](path).set(as(user));
const create = async (body = {}, user = 'badadib') => (await api('post', '/scripts', user).send({ title: 'My plan', ...body }).expect(201)).body;
const share = (id, user, role, owner = 'badadib') => api('put', `/scripts/${id}/collaborators`, owner).send({ user, role }).expect(200);
const projects = () => db().collection(scripts.PROJECTS);
const versions = () => db().collection(scripts.VERSIONS);
const comments = () => db().collection(scripts.COMMENTS);
const block = (id, extra = {}) => ({ id, kind: 'section', title: '', text: 'one two three', visual: '', ...extra });

beforeEach(() => {
  scripts._test.reset();
  scripts._test.setAccountCheck(async () => true);
  router._test.reset();
  hive.hiveRpcCall.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('signing in', () => {
  test('every route needs the session vouch', async () => {
    const res = await request(app).get('/scripts').expect(401);
    expect(res.body).toEqual({ message: expect.any(String), code: 'session' });
    await request(app).get('/scripts').set({ ...as('badadib'), 'X-Points-Signature': 'bad' }).expect(401);
    await request(app).post('/scripts').send({ title: 'x' }).expect(401);
    await request(app).put('/scripts/0123456789abcdef01234567/script').send({ rev: 0 }).expect(401);
    await request(app).get('/script-plan').expect(401);
    await request(app).put('/script-plan').send({ cadence: {}, weekStart: 1 }).expect(401);
  });

  test('a warm-up account comes in as its ~handle with its own vouch', async () => {
    const p = await create({ title: 'warm-up plan' }, '~mishu');
    expect(p).toMatchObject({ owner: '~mishu', role: 'owner' });
    expect((await api('get', '/scripts', '~mishu').expect(200)).body.mine.map((x) => x.id)).toEqual([p.id]);
    await api('put', '/script-plan', '~mishu').send({ cadence: { short: 3 }, weekStart: 1 }).expect(200);
    expect((await api('get', '/script-plan', '~mishu').expect(200)).body.plan.cadence.short).toBe(3);
    await request(app).get('/script-plan').set({ ...as('~mishu'), 'X-Points-Signature': 'bad' }).expect(401);
  });

  test('the site may send PUT /script-plan with the X-Points-* headers from another origin', async () => {
    const res = await request(app).options('/script-plan')
      .set('Origin', 'https://3speak.tv')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'content-type,x-points-user,x-points-signature,x-points-timestamp')
      .expect(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-methods']).toMatch(/PUT/);
    expect(res.headers['access-control-allow-headers']).toMatch(/x-points-user/);
  });
});

describe('POST /scripts and GET /scripts/:id', () => {
  test('a new idea gets the defaults', async () => {
    const p = await create({ title: '  How I edit  ' });
    expect(p).toMatchObject({
      owner: 'badadib', role: 'owner', title: 'How I edit', stage: 'idea', kind: 'video', color: '', planDate: '', planTime: '', metaRev: 0,
      idea: { note: '', hook: '', titles: [], tags: [], links: [], score: 0 },
      script: { format: 'single', wpm: 150, blocks: [], rev: 0, updatedAt: null, updatedBy: '' },
      shots: { items: [], rev: 0 }, frames: { items: [], rev: 0 }, mood: { items: [], rev: 0 }, collaborators: [], video: null,
    });
    expect(p.id).toMatch(/^[0-9a-f]{24}$/);
    const got = (await api('get', `/scripts/${p.id}`).expect(200)).body;
    expect(got).toEqual(p);
  });

  test('stage, kind and the idea are taken and tidied', async () => {
    const p = await create({
      stage: 'research', kind: 'short',
      idea: {
        note: 'n', hook: 'h', score: 4, tags: ['#Hive', 'hive', ' Video-Tips '],
        titles: [{ id: 't1', text: 'A', picked: true }, { id: 't2', text: 'B', picked: true }],
        links: [{ id: 'l1', url: 'https://3speak.tv/watch?v=badadib/test-177', note: 'mine', extra: 1 }],
      },
    });
    expect(p.stage).toBe('research');
    expect(p.kind).toBe('short');
    expect(p.idea.tags).toEqual(['hive', 'video-tips']);
    expect(p.idea.titles.map((t) => t.picked)).toEqual([true, false]);
    expect(p.idea.links).toEqual([{ id: 'l1', url: 'https://3speak.tv/watch?v=badadib/test-177', note: 'mine' }]);
  });

  test.each([
    [{ title: '' }, 'title'],
    [{ title: 5 }, 'title'],
    [{ title: 'x'.repeat(141) }, 'title'],
    [{ stage: 'nope' }, 'stage'],
    [{ kind: 'film' }, 'kind'],
    [{ idea: 'text' }, 'idea'],
    [{ idea: { note: 'x'.repeat(10001) } }, 'idea.note'],
    [{ idea: { hook: 7 } }, 'idea.hook'],
    [{ idea: { score: 6 } }, 'idea.score'],
    [{ idea: { score: 2.5 } }, 'idea.score'],
    [{ idea: { tags: 'hive' } }, 'idea.tags'],
    [{ idea: { tags: ['no spaces'] } }, 'idea.tags[0]'],
    [{ idea: { titles: ['x'] } }, 'idea.titles[0]'],
    [{ idea: { titles: [{ id: 'bad id', text: 'x' }] } }, 'idea.titles[0].id'],
    [{ idea: { titles: [{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }] } }, 'idea.titles[1].id'],
    [{ idea: { links: [{ id: 'l', url: 'ftp://x.y/z' }] } }, 'idea.links[0].url'],
    [{ idea: { links: [{ id: 'l', url: 'not a link' }] } }, 'idea.links[0].url'],
  ])('refuses %j (field %s)', async (body, field) => {
    const res = await api('post', '/scripts').send({ title: 'ok', ...body }).expect(400);
    expect(res.body).toMatchObject({ code: 'invalid', field });
  });

  test('a new project can be planned for a day, with or without a time', async () => {
    const p = await create({ planDate: ' 2027-01-15 ', planTime: '18:30' });
    expect(p).toMatchObject({ planDate: '2027-01-15', planTime: '18:30', metaRev: 0 });
    expect((await api('get', `/scripts/${p.id}`).expect(200)).body).toMatchObject({ planDate: '2027-01-15', planTime: '18:30' });
    expect(await create({ planDate: '2028-02-29' })).toMatchObject({ planDate: '2028-02-29', planTime: '' });
    expect(await create({ planDate: '2000-01-01', planTime: '00:00' })).toMatchObject({ planDate: '2000-01-01', planTime: '00:00' });
    expect(await create({ planDate: '2100-12-31', planTime: '23:59' })).toMatchObject({ planDate: '2100-12-31', planTime: '23:59' });
    expect(await create({ planDate: '', planTime: '' })).toMatchObject({ planDate: '', planTime: '' });
    expect(await create({ planDate: null, planTime: null })).toMatchObject({ planDate: '', planTime: '' });
  });

  test.each([
    [{ planDate: '2027-02-30' }, 'planDate'],
    [{ planDate: '2027-02-29' }, 'planDate'],
    [{ planDate: '2027-04-31' }, 'planDate'],
    [{ planDate: '2027-13-01' }, 'planDate'],
    [{ planDate: '2027-00-10' }, 'planDate'],
    [{ planDate: '2027-01-00' }, 'planDate'],
    [{ planDate: '2027-1-5' }, 'planDate'],
    [{ planDate: '15.01.2027' }, 'planDate'],
    [{ planDate: '2027-01-15T10:00' }, 'planDate'],
    [{ planDate: '1999-12-31' }, 'planDate'],
    [{ planDate: '2101-01-01' }, 'planDate'],
    [{ planDate: 20270115 }, 'planDate'],
    [{ planDate: { $gt: '' } }, 'planDate'],
    [{ planDate: '2027-01-15', planTime: '24:00' }, 'planTime'],
    [{ planDate: '2027-01-15', planTime: '12:60' }, 'planTime'],
    [{ planDate: '2027-01-15', planTime: '7:30' }, 'planTime'],
    [{ planDate: '2027-01-15', planTime: '07:30:00' }, 'planTime'],
    [{ planDate: '2027-01-15', planTime: 730 }, 'planTime'],
    [{ planTime: '18:30' }, 'planTime'],
    [{ planDate: '', planTime: '18:30' }, 'planTime'],
  ])('refuses the plan %j (field %s)', async (body, field) => {
    const res = await api('post', '/scripts').send({ title: 'ok', ...body }).expect(400);
    expect(res.body).toMatchObject({ code: 'invalid', field, message: expect.any(String) });
    expect(await projects().countDocuments()).toBe(0);
  });

  test('a list over its count is a limit, not invalid', async () => {
    const titles = Array.from({ length: 13 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    const res = await api('post', '/scripts').send({ title: 'ok', idea: { titles } }).expect(409);
    expect(res.body).toMatchObject({ code: 'limit', limit: 12 });
  });

  test('a body that is not an object needs a title like any other', async () => {
    await api('post', '/scripts').send([1, 2]).expect(400);
  });

  test('at most 500 projects an account', async () => {
    const now = new Date();
    await projects().insertMany(Array.from({ length: 500 }, (_, i) => ({ owner: 'badadib', title: `p${i}`, updatedAt: now })));
    const res = await api('post', '/scripts').send({ title: 'one more' }).expect(409);
    expect(res.body).toMatchObject({ code: 'limit', limit: 500 });
    await create({}, 'someone');
  });

  test('a project nobody shared with you, or a malformed id, is 404', async () => {
    const p = await create();
    await api('get', `/scripts/${p.id}`, 'stranger').expect(404, { message: 'No such project.', code: 'not_found' });
    await api('get', '/scripts/nope').expect(404);
    await api('get', `/scripts/${new ObjectId()}`).expect(404);
  });
});

describe('GET /scripts', () => {
  test('mine and shared with me, newest first, with what the cards show', async () => {
    const a = await create({ title: 'A', idea: { score: 3, tags: ['hive'] } });
    const b = await create({ title: 'B' });
    const c = await create({ title: 'C' }, 'carol');
    await share(c.id, 'badadib', 'comment', 'carol');
    await api('put', `/scripts/${a.id}/script`).send({ rev: 0, blocks: [block('b1', { text: 'one two three four' }), block('b2')] }).expect(200);
    await api('put', `/scripts/${a.id}/shots`).send({ rev: 0, items: [{ id: 's1', done: true }, { id: 's2' }] }).expect(200);
    await api('put', `/scripts/${a.id}/frames`).send({ rev: 0, items: [{ id: 'f1' }, { id: 'f2', image: 'https://images.3speak.tv/x.jpg' }] }).expect(200);
    await api('post', `/scripts/${a.id}/comments`).send({ target: { kind: 'project', id: '' }, text: 'look' }).expect(201);
    await share(a.id, 'alice', 'view');

    const res = (await api('get', '/scripts').expect(200)).body;
    expect(res.mine.map((p) => p.title)).toEqual(['A', 'B']);
    expect(res.mine[0]).toMatchObject({
      id: a.id, owner: 'badadib', role: 'owner', score: 3, tags: ['hive'], words: 7, blocks: 2, shots: 2, shotsDone: 1,
      frames: 2, mood: 0, cover: 'https://images.3speak.tv/x.jpg', openComments: 1, collaborators: ['alice'],
    });
    expect(res.mine[1]).toMatchObject({ id: b.id, words: 0, openComments: 0, cover: '' });
    expect(res.shared).toEqual([expect.objectContaining({ id: c.id, owner: 'carol', role: 'comment' })]);
    expect((await api('get', '/scripts', 'nobody').expect(200)).body).toEqual({ mine: [], shared: [] });
  });

  test('cards carry the planned day and time, also for projects shared with me', async () => {
    const a = await create({ title: 'planned', planDate: '2027-01-20', planTime: '09:05' });
    const b = await create({ title: 'not planned' });
    const c = await create({ title: 'theirs', planDate: '2027-02-01' }, 'carol');
    await share(c.id, 'badadib', 'view', 'carol');
    const res = (await api('get', '/scripts').expect(200)).body;
    expect(res.mine.find((p) => p.id === a.id)).toMatchObject({ planDate: '2027-01-20', planTime: '09:05' });
    expect(res.mine.find((p) => p.id === b.id)).toMatchObject({ planDate: '', planTime: '' });
    expect(res.shared).toEqual([expect.objectContaining({ id: c.id, planDate: '2027-02-01', planTime: '' })]);
  });

  test('a project from before the content plan shows no date, and a time never shows without its day', async () => {
    const now = new Date();
    const { insertedId: old } = await projects().insertOne({ owner: 'badadib', title: 'old', stage: 'idea', kind: 'video', updatedAt: now, createdAt: now });
    const { insertedId: odd } = await projects().insertOne({ owner: 'badadib', title: 'odd', stage: 'idea', kind: 'video', planDate: '', planTime: '10:00', updatedAt: now, createdAt: now });
    const mine = (await api('get', '/scripts').expect(200)).body.mine;
    expect(mine.find((p) => p.id === String(old))).toMatchObject({ planDate: '', planTime: '' });
    expect(mine.find((p) => p.id === String(odd))).toMatchObject({ planDate: '', planTime: '' });
    expect((await api('get', `/scripts/${odd}`).expect(200)).body).toMatchObject({ planDate: '', planTime: '' });
  });
});

describe('PATCH /scripts/:id', () => {
  test('changes only what is sent and counts metaRev', async () => {
    const p = await create({ idea: { note: 'keep', hook: 'old' } });
    const res = (await api('patch', `/scripts/${p.id}`).send({ title: 'New', stage: 'filming', kind: 'audio', color: 'cyan', idea: { hook: 'new' } }).expect(200)).body;
    expect(res).toMatchObject({ title: 'New', stage: 'filming', kind: 'audio', color: 'cyan', metaRev: 1, idea: { note: 'keep', hook: 'new' } });
    const v = (await api('patch', `/scripts/${p.id}`).send({ video: { author: 'badadib', permlink: 'test-177' } }).expect(200)).body;
    expect(v.video).toEqual({ author: 'badadib', permlink: 'test-177' });
    expect(v.metaRev).toBe(2);
    expect((await api('patch', `/scripts/${p.id}`).send({ video: null }).expect(200)).body.video).toBeNull();
  });

  test('an empty patch changes nothing', async () => {
    const p = await create();
    expect((await api('patch', `/scripts/${p.id}`).send({}).expect(200)).body.metaRev).toBe(0);
  });

  test.each([
    [{ title: ' ' }, 'title'], [{ color: 'gold' }, 'color'], [{ idea: [] }, 'idea'],
    [{ video: { author: 'X', permlink: 'p' } }, 'video'], [{ video: 'x' }, 'video'], [{ idea: { links: [{ id: 'l' }] } }, 'idea.links[0].url'],
  ])('refuses %j', async (body, field) => {
    const p = await create();
    expect((await api('patch', `/scripts/${p.id}`).send(body).expect(400)).body.field).toBe(field);
  });

  test('viewers and commenters cannot change it; editors can', async () => {
    const p = await create();
    await share(p.id, 'alice', 'view');
    await share(p.id, 'bob', 'comment');
    await share(p.id, 'carol', 'edit');
    expect((await api('patch', `/scripts/${p.id}`, 'alice').send({ title: 'x' }).expect(403)).body).toEqual({ message: expect.any(String), code: 'forbidden' });
    await api('patch', `/scripts/${p.id}`, 'bob').send({ title: 'x' }).expect(403);
    await api('patch', `/scripts/${p.id}`, 'carol').send({ title: 'by carol' }).expect(200);
    await api('patch', `/scripts/${p.id}`, 'stranger').send({ title: 'x' }).expect(404);
  });
});

describe('PATCH /scripts/:id planDate and planTime', () => {
  const patch = (id, body, user) => api('patch', `/scripts/${id}`, user).send(body);

  test('plan a day, add a time, move the day (the time stays), take it off the plan (both go)', async () => {
    const p = await create();
    expect((await patch(p.id, { planDate: '2027-03-10' }).expect(200)).body).toMatchObject({ planDate: '2027-03-10', planTime: '', metaRev: 1 });
    expect((await patch(p.id, { planTime: '20:15' }).expect(200)).body).toMatchObject({ planDate: '2027-03-10', planTime: '20:15', metaRev: 2 });
    expect((await patch(p.id, { planDate: '2027-03-12' }).expect(200)).body).toMatchObject({ planDate: '2027-03-12', planTime: '20:15', metaRev: 3 });
    expect((await patch(p.id, { planDate: '2027-03-13', planTime: '08:00' }).expect(200)).body).toMatchObject({ planDate: '2027-03-13', planTime: '08:00', metaRev: 4 });
    expect((await patch(p.id, { planTime: '' }).expect(200)).body).toMatchObject({ planDate: '2027-03-13', planTime: '', metaRev: 5 });
    await patch(p.id, { planTime: '21:00' }).expect(200);
    const off = (await patch(p.id, { planDate: '' }).expect(200)).body;
    expect(off).toMatchObject({ planDate: '', planTime: '', metaRev: 7 });
    const stored = await projects().findOne({ _id: new ObjectId(p.id) });
    expect(stored).toMatchObject({ planDate: '', planTime: '' });
    expect((await api('get', '/scripts').expect(200)).body.mine[0]).toMatchObject({ planDate: '', planTime: '' });
  });

  test('null clears like an empty string', async () => {
    const p = await create({ planDate: '2027-03-10', planTime: '10:00' });
    expect((await patch(p.id, { planDate: null }).expect(200)).body).toMatchObject({ planDate: '', planTime: '' });
  });

  test.each([
    [{ planDate: '2027-02-30' }, 'planDate'],
    [{ planDate: '2027/03/10' }, 'planDate'],
    [{ planDate: '1999-12-31' }, 'planDate'],
    [{ planDate: 5 }, 'planDate'],
    [{ planTime: '24:00' }, 'planTime'],
    [{ planTime: '9:00' }, 'planTime'],
    [{ planTime: ['10:00'] }, 'planTime'],
  ])('refuses %j on a planned project', async (body, field) => {
    const p = await create({ planDate: '2027-03-10', planTime: '10:00' });
    expect((await patch(p.id, body).expect(400)).body).toMatchObject({ code: 'invalid', field });
    expect((await api('get', `/scripts/${p.id}`).expect(200)).body).toMatchObject({ planDate: '2027-03-10', planTime: '10:00', metaRev: 0 });
  });

  test('a time without a day is refused, also when the same patch clears the day', async () => {
    const p = await create();
    expect((await patch(p.id, { planTime: '10:00' }).expect(400)).body).toMatchObject({ code: 'invalid', field: 'planTime' });
    const q = await create({ planDate: '2027-03-10' });
    expect((await patch(q.id, { planDate: '', planTime: '10:00' }).expect(400)).body).toMatchObject({ code: 'invalid', field: 'planTime' });
    expect((await api('get', `/scripts/${q.id}`).expect(200)).body).toMatchObject({ planDate: '2027-03-10', metaRev: 0 });
  });

  test('viewers and commenters cannot plan a project; editors can', async () => {
    const p = await create();
    await share(p.id, 'alice', 'view');
    await share(p.id, 'bob', 'comment');
    await share(p.id, 'carol', 'edit');
    expect((await patch(p.id, { planDate: '2027-03-10' }, 'alice').expect(403)).body).toEqual({ message: expect.any(String), code: 'forbidden' });
    await patch(p.id, { planDate: '2027-03-10', planTime: '10:00' }, 'bob').expect(403);
    await patch(p.id, { planTime: '' }, 'alice').expect(403);
    expect((await api('get', `/scripts/${p.id}`).expect(200)).body).toMatchObject({ planDate: '', planTime: '' });
    expect((await patch(p.id, { planDate: '2027-03-10', planTime: '10:00' }, 'carol').expect(200)).body).toMatchObject({ planDate: '2027-03-10', planTime: '10:00', role: 'edit' });
    expect((await api('get', '/scripts', 'alice').expect(200)).body.shared[0]).toMatchObject({ planDate: '2027-03-10', planTime: '10:00' });
  });
});

describe('GET and PUT /script-plan (the posting rhythm)', () => {
  const plans = () => db().collection(scripts.PLANS);

  test('an account that never saved one gets the defaults', async () => {
    expect((await api('get', '/script-plan').expect(200)).body).toEqual({
      plan: { cadence: { video: 0, short: 0, audio: 0, live: 0 }, period: { video: 'week', short: 'week', audio: 'week', live: 'week' }, weekStart: 1, updatedAt: null },
    });
    expect(await plans().countDocuments()).toBe(0);
  });

  test('a save is stored under the account and read back; a kind left out is 0; others keep theirs', async () => {
    const saved = (await api('put', '/script-plan').send({ cadence: { video: 2, short: 5, live: 0 }, weekStart: 0, extra: 'x' }).expect(200)).body;
    expect(saved).toEqual({ plan: { cadence: { video: 2, short: 5, audio: 0, live: 0 }, period: { video: 'week', short: 'week', audio: 'week', live: 'week' }, weekStart: 0, updatedAt: expect.any(String) } });
    expect((await api('get', '/script-plan').expect(200)).body).toEqual(saved);
    const row = await plans().findOne({ _id: 'badadib' });
    expect(row).toEqual({ _id: 'badadib', cadence: { video: 2, short: 5, audio: 0, live: 0 }, period: { video: 'week', short: 'week', audio: 'week', live: 'week' }, weekStart: 0, updatedAt: expect.any(Date) });
    expect((await api('get', '/script-plan', 'carol').expect(200)).body.plan.updatedAt).toBeNull();

    // A second save replaces the first (one row per account).
    const next = (await api('put', '/script-plan').send({ cadence: { audio: 21, video: null }, weekStart: 1 }).expect(200)).body;
    expect(next.plan).toMatchObject({ cadence: { video: 0, short: 0, audio: 21, live: 0 }, weekStart: 1 });
    expect(await plans().countDocuments()).toBe(1);
  });

  test('a kind can count per month instead of per week, with room for more posts', async () => {
    const body = { cadence: { video: 40, short: 21 }, period: { video: 'month', short: 'week', audio: null }, weekStart: 1 };
    const saved = (await api('put', '/script-plan').send(body).expect(200)).body.plan;
    expect(saved).toMatchObject({
      cadence: { video: 40, short: 21, audio: 0, live: 0 },
      period: { video: 'month', short: 'week', audio: 'week', live: 'week' },
    });
    expect((await api('get', '/script-plan').expect(200)).body.plan.period.video).toBe('month');
    // Saving without a period puts every kind back to a week.
    const again = (await api('put', '/script-plan').send({ cadence: { video: 2 }, weekStart: 1 }).expect(200)).body.plan;
    expect(again.period).toEqual({ video: 'week', short: 'week', audio: 'week', live: 'week' });
  });

  test.each([
    [{ cadence: { video: 61 }, period: { video: 'month' }, weekStart: 1 }, 'cadence.video'],
    [{ cadence: { video: 22 }, period: { video: 'week' }, weekStart: 1 }, 'cadence.video'],
    [{ cadence: { video: 1 }, period: { video: 'year' }, weekStart: 1 }, 'period.video'],
    [{ cadence: { video: 1 }, period: { video: 'Month' }, weekStart: 1 }, 'period.video'],
    [{ cadence: { video: 1 }, period: { podcast: 'month' }, weekStart: 1 }, 'period.podcast'],
    [{ cadence: { video: 1 }, period: 'month', weekStart: 1 }, 'period'],
    [{ cadence: { video: 1 }, period: ['month'], weekStart: 1 }, 'period'],
    [{ cadence: { video: 22 }, weekStart: 1 }, 'cadence.video'],
    [{ cadence: { short: -1 }, weekStart: 1 }, 'cadence.short'],
    [{ cadence: { audio: 2.5 }, weekStart: 1 }, 'cadence.audio'],
    [{ cadence: { live: '3' }, weekStart: 1 }, 'cadence.live'],
    [{ cadence: { video: 1, podcast: 1 }, weekStart: 1 }, 'cadence.podcast'],
    [{ cadence: { video: 1 }, weekStart: 2 }, 'weekStart'],
    [{ cadence: { video: 1 }, weekStart: '1' }, 'weekStart'],
    [{ cadence: { video: 1 } }, 'weekStart'],
    [{ weekStart: 1 }, 'cadence'],
    [{ cadence: [1, 2], weekStart: 1 }, 'cadence'],
    [{ cadence: 3, weekStart: 1 }, 'cadence'],
    [[], 'cadence'],
  ])('refuses %j (field %s)', async (body, field) => {
    await api('put', '/script-plan').send({ cadence: { video: 1 }, weekStart: 1 }).expect(200);
    const res = await api('put', '/script-plan').send(body).expect(400);
    expect(res.body).toMatchObject({ code: 'invalid', field, message: expect.any(String) });
    expect((await api('get', '/script-plan').expect(200)).body.plan).toMatchObject({ cadence: { video: 1 }, weekStart: 1 });
  });

  test('a save counts as a write', async () => {
    for (let i = 0; i < 120; i += 1) await api('put', '/script-plan').send({ cadence: {}, weekStart: 1 }).expect(200);
    expect((await api('put', '/script-plan').send({ cadence: {}, weekStart: 1 }).expect(429)).body.code).toBe('too_many');
    await api('get', '/script-plan').expect(200);
  });

  test('a stored row with odd values reads back as a valid plan', async () => {
    await plans().insertOne({ _id: 'badadib', cadence: { video: 3, short: 'x', other: 9 }, period: { video: 'month', short: 'day', x: 'week' }, weekStart: 5 });
    expect((await api('get', '/script-plan').expect(200)).body).toEqual({
      plan: { cadence: { video: 3, short: 0, audio: 0, live: 0 }, period: { video: 'month', short: 'week', audio: 'week', live: 'week' }, weekStart: 1, updatedAt: null },
    });
  });
});

describe('PUT script, shots and frames', () => {
  test('a save on the loaded rev goes through; one on an old rev is 409 with the part as stored', async () => {
    const p = await create();
    await share(p.id, 'carol', 'edit');
    const one = (await api('put', `/scripts/${p.id}/script`).send({ rev: 0, format: 'av', wpm: 140, blocks: [block('b1', { visual: 'B-roll', extra: 'x' })] }).expect(200)).body;
    expect(one).toEqual({ rev: 1, updatedAt: expect.any(String), updatedBy: 'badadib' });
    const stale = await api('put', `/scripts/${p.id}/script`, 'carol').send({ rev: 0, blocks: [] }).expect(409);
    expect(stale.body).toMatchObject({
      code: 'stale', message: '@badadib saved this in the meantime.',
      current: { format: 'av', wpm: 140, blocks: [{ id: 'b1', kind: 'section', title: '', text: 'one two three', visual: 'B-roll' }], rev: 1, updatedBy: 'badadib' },
    });
    expect((await api('put', `/scripts/${p.id}/script`, 'carol').send({ rev: 1, blocks: [] }).expect(200)).body).toEqual({ rev: 2, updatedAt: expect.any(String), updatedBy: 'carol' });
    const got = (await api('get', `/scripts/${p.id}`).expect(200)).body;
    expect(got.script).toMatchObject({ rev: 2, blocks: [], format: 'single', wpm: 150, updatedBy: 'carol' });
  });

  test('a stale answer for a project that just went away is 404', async () => {
    const p = await create();
    const spy = jest.spyOn(require('mongodb').Collection.prototype, 'updateOne').mockImplementationOnce(async function gone() {
      await projects().deleteOne({ _id: new ObjectId(p.id) });
      return { matchedCount: 0 };
    });
    await api('put', `/scripts/${p.id}/shots`).send({ rev: 0, items: [] }).expect(404);
    spy.mockRestore();
  });

  test('shots keep their kinds, frames their image and seconds', async () => {
    const p = await create();
    await api('put', `/scripts/${p.id}/shots`).send({ rev: 0, items: [{ id: 's1', blockId: 'b1', size: 'cu', angle: 'low', move: 'push', lens: '35mm', location: 'Desk', desc: 'd', notes: 'n', done: 'yes' }] }).expect(200);
    await api('put', `/scripts/${p.id}/frames`).send({ rev: 0, items: [{ id: 'f1', shotId: 's1', image: ' https://files.peakd.com/a.png ', caption: 'c', dialogue: 'd', duration: 2.345 }, { id: 'f2' }] }).expect(200);
    const got = (await api('get', `/scripts/${p.id}`).expect(200)).body;
    expect(got.shots.items).toEqual([{ id: 's1', blockId: 'b1', size: 'cu', angle: 'low', move: 'push', lens: '35mm', location: 'Desk', desc: 'd', notes: 'n', done: false }]);
    expect(got.frames.items).toEqual([
      { id: 'f1', shotId: 's1', blockId: '', image: 'https://files.peakd.com/a.png', caption: 'c', dialogue: 'd', duration: 2.3 },
      { id: 'f2', shotId: '', blockId: '', image: '', caption: '', dialogue: '', duration: 3 },
    ]);
  });

  test.each([
    ['script', { rev: -1 }, 'rev'],
    ['script', { rev: '0' }, 'rev'],
    ['script', { rev: 0, format: 'three' }, 'format'],
    ['script', { rev: 0, wpm: 300 }, 'wpm'],
    ['script', { rev: 0, blocks: {} }, 'blocks'],
    ['script', { rev: 0, blocks: ['x'] }, 'blocks[0]'],
    ['script', { rev: 0, blocks: [{ id: 'a', kind: 'scene' }] }, 'blocks[0].kind'],
    ['script', { rev: 0, blocks: [{ id: 'a', text: 'x'.repeat(20001) }] }, 'blocks[0].text'],
    ['script', { rev: 0, blocks: Array.from({ length: 16 }, (_, i) => ({ id: `b${i}`, text: 'x'.repeat(19999) })) }, 'blocks'],
    ['shots', { rev: 0, items: [{ id: 's', size: 'huge' }] }, 'items[0].size'],
    ['shots', { rev: 0, items: [{ id: 's', blockId: 'no way' }] }, 'items[0].blockId'],
    ['shots', { rev: 0, items: [3] }, 'items[0]'],
    ['frames', { rev: 0, items: [{ id: 'f', image: 'http://images.3speak.tv/x.jpg' }] }, 'items[0].image'],
    ['frames', { rev: 0, items: [{ id: 'f', image: 'https://evil.example/x.jpg' }] }, 'items[0].image'],
    ['frames', { rev: 0, items: [{ id: 'f', image: 'nope' }] }, 'items[0].image'],
    ['frames', { rev: 0, items: [{ id: 'f', duration: 0.1 }] }, 'items[0].duration'],
    ['frames', { rev: 0, items: [{ id: 'f', duration: '3' }] }, 'items[0].duration'],
    ['frames', { rev: 0, items: [null] }, 'items[0]'],
  ])('%s refuses %j', async (part, body, field) => {
    const p = await create();
    expect((await api('put', `/scripts/${p.id}/${part}`).send(body).expect(400)).body).toMatchObject({ code: 'invalid', field });
  });

  test.each([['script', 'blocks', 400], ['shots', 'items', 600], ['frames', 'items', 400]])('%s holds at most its count', async (part, key, n) => {
    const p = await create();
    const items = Array.from({ length: n + 1 }, (_, i) => ({ id: `i${i}` }));
    expect((await api('put', `/scripts/${p.id}/${part}`).send({ rev: 0, [key]: items }).expect(409)).body).toMatchObject({ code: 'limit', limit: n });
  });

  test('a long script fits (its own 1 MB body limit, past the app-wide 100 kB)', async () => {
    const p = await create();
    const blocks = Array.from({ length: 12 }, (_, i) => block(`b${i}`, { text: 'word '.repeat(3000) }));
    await api('put', `/scripts/${p.id}/script`).send({ rev: 0, blocks }).expect(200);
    expect((await api('get', '/scripts').expect(200)).body.mine[0].words).toBe(36000);
  });

  test('only editors save', async () => {
    const p = await create();
    await share(p.id, 'bob', 'comment');
    await api('put', `/scripts/${p.id}/frames`, 'bob').send({ rev: 0, items: [] }).expect(403);
  });
});

describe('PUT mood (the mood board)', () => {
  const COMMONS = 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d7/Film_noir.jpg/960px-Film_noir.jpg';
  const COMMONS_THUMB = 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d7/Film_noir.jpg/500px-Film_noir.jpg';
  const PLAIN = 'https://upload.wikimedia.org/wikipedia/commons/a/a1/Moons.jpg';
  const commons = (extra = {}) => ({
    id: 'm1', kind: 'image', image: COMMONS, thumb: COMMONS_THUMB, w: 960, h: 640.4, palette: ['#1A1A1A', '#c0ffee'], note: 'the light',
    source: { provider: 'commons', title: ' Film noir ', credit: 'madras91', license: 'CC BY 2.0', licenseUrl: 'https://creativecommons.org/licenses/by/2.0', page: 'https://commons.wikimedia.org/wiki/File:Film_noir.jpg' },
    ...extra,
  });

  test('images, colours and notes keep their fields; what a kind does not use is stored empty', async () => {
    const p = await create();
    const saved = (await api('put', `/scripts/${p.id}/mood`).send({ rev: 0, items: [
      commons(),
      { id: 'm2', kind: 'image', image: PLAIN, source: { provider: 'commons', title: 'Moons', license: 'Public domain', page: 'https://commons.wikimedia.org/wiki/File:Moons.jpg' } },
      { id: 'm3', kind: 'image', image: 'https://images.3speak.tv/own.jpg' },
      { id: 'm4', kind: 'color', color: ' #FF8800 ', note: 'warm', image: COMMONS, palette: ['#000000'], source: { provider: 'commons', title: 'x' } },
      { id: 'm5', kind: 'note', note: 'Rain on neon, slow pushes', color: '#ffffff', w: 3 },
    ] }).expect(200)).body;
    expect(saved).toEqual({ rev: 1, updatedAt: expect.any(String), updatedBy: 'badadib' });
    const empty = { provider: 'upload', title: '', credit: '', license: '', licenseUrl: '', page: '' };
    const got = (await api('get', `/scripts/${p.id}`).expect(200)).body;
    expect(got.mood).toMatchObject({ rev: 1, updatedBy: 'badadib' });
    expect(got.mood.items).toEqual([
      { id: 'm1', kind: 'image', image: COMMONS, thumb: COMMONS_THUMB, w: 960, h: 640, color: '', palette: ['#1a1a1a', '#c0ffee'], note: 'the light',
        source: { provider: 'commons', title: 'Film noir', credit: 'madras91', license: 'CC BY 2.0', licenseUrl: 'https://creativecommons.org/licenses/by/2.0', page: 'https://commons.wikimedia.org/wiki/File:Film_noir.jpg' } },
      { id: 'm2', kind: 'image', image: PLAIN, thumb: '', w: 0, h: 0, color: '', palette: [], note: '',
        source: { ...empty, provider: 'commons', title: 'Moons', license: 'Public domain', page: 'https://commons.wikimedia.org/wiki/File:Moons.jpg' } },
      { id: 'm3', kind: 'image', image: 'https://images.3speak.tv/own.jpg', thumb: '', w: 0, h: 0, color: '', palette: [], note: '', source: empty },
      { id: 'm4', kind: 'color', image: '', thumb: '', w: 0, h: 0, color: '#ff8800', palette: [], note: 'warm', source: empty },
      { id: 'm5', kind: 'note', image: '', thumb: '', w: 0, h: 0, color: '', palette: [], note: 'Rain on neon, slow pushes', source: empty },
    ]);
  });

  test('the list card counts the board and, with no storyboard picture, shows its first image', async () => {
    const a = await create({ title: 'A' });
    await api('put', `/scripts/${a.id}/mood`).send({ rev: 0, items: [{ id: 'c', kind: 'color', color: '#000000' }, commons({ id: 'i' })] }).expect(200);
    expect((await api('get', '/scripts').expect(200)).body.mine[0]).toMatchObject({ mood: 2, frames: 0, cover: COMMONS_THUMB });
    // An image without a small copy is the cover itself; a storyboard picture wins.
    await api('put', `/scripts/${a.id}/mood`).send({ rev: 1, items: [{ id: 'i', kind: 'image', image: PLAIN }] }).expect(200);
    expect((await api('get', '/scripts').expect(200)).body.mine[0].cover).toBe(PLAIN);
    await api('put', `/scripts/${a.id}/frames`).send({ rev: 0, items: [{ id: 'f', image: 'https://images.3speak.tv/x.jpg' }] }).expect(200);
    expect((await api('get', '/scripts').expect(200)).body.mine[0]).toMatchObject({ mood: 1, cover: 'https://images.3speak.tv/x.jpg' });
    await api('put', `/scripts/${a.id}/mood`).send({ rev: 2, items: [] }).expect(200);
    await api('put', `/scripts/${a.id}/frames`).send({ rev: 1, items: [] }).expect(200);
    expect((await api('get', '/scripts').expect(200)).body.mine[0]).toMatchObject({ mood: 0, cover: '' });
  });

  test('a project made before the mood board saves its first board on rev 0, and the next rev-0 save is stale', async () => {
    const p = await create();
    await share(p.id, 'carol', 'edit');
    await projects().updateOne({ _id: new ObjectId(p.id) }, { $unset: { mood: '', 'stats.mood': '', 'stats.moodCover': '' } });
    const old = (await api('get', `/scripts/${p.id}`).expect(200)).body;
    expect(old.mood).toEqual({ items: [], rev: 0, updatedAt: null, updatedBy: '' });
    expect((await api('post', `/scripts/${p.id}/ping`).send({ part: 'mood' }).expect(200)).body.mood).toBe(0);
    expect((await api('get', '/scripts').expect(200)).body.mine[0]).toMatchObject({ mood: 0, cover: '' });

    const first = (await api('put', `/scripts/${p.id}/mood`).send({ rev: 0, items: [{ id: 'n', kind: 'note', note: 'first' }] }).expect(200)).body;
    expect(first).toEqual({ rev: 1, updatedAt: expect.any(String), updatedBy: 'badadib' });
    const stale = (await api('put', `/scripts/${p.id}/mood`, 'carol').send({ rev: 0, items: [] }).expect(409)).body;
    expect(stale).toMatchObject({ code: 'stale', message: '@badadib saved this in the meantime.', current: { rev: 1, items: [expect.objectContaining({ id: 'n', note: 'first' })] } });
    expect((await api('post', `/scripts/${p.id}/ping`, 'carol').send({ part: 'mood' }).expect(200)).body.mood).toBe(1);
  });

  test.each([
    [{ id: 'm', kind: 'picture', image: COMMONS }, 'items[0].kind'],
    [{ id: 'm', image: COMMONS }, 'items[0].kind'],
    [{ id: 'm', kind: 'image' }, 'items[0].image'],
    [{ id: 'm', kind: 'image', image: 'https://evil.example/x.jpg' }, 'items[0].image'],
    [{ id: 'm', kind: 'image', image: 'http://upload.wikimedia.org/x.jpg' }, 'items[0].image'],
    [{ id: 'm', kind: 'image', image: COMMONS, thumb: 'https://evil.example/t.jpg' }, 'items[0].thumb'],
    [{ id: 'm', kind: 'image', image: COMMONS, w: -1 }, 'items[0].w'],
    [{ id: 'm', kind: 'image', image: COMMONS, h: '640' }, 'items[0].h'],
    [{ id: 'm', kind: 'image', image: COMMONS, w: 20001 }, 'items[0].w'],
    [{ id: 'm', kind: 'image', image: COMMONS, palette: ['#000000', '#111111', '#222222', '#333333', '#444444', '#555555', '#666666'] }, 'items[0].palette'],
    [{ id: 'm', kind: 'image', image: COMMONS, palette: '#000000' }, 'items[0].palette'],
    [{ id: 'm', kind: 'image', image: COMMONS, palette: ['red'] }, 'items[0].palette[0]'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: 'commons' }, 'items[0].source'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { provider: 'flickr' } }, 'items[0].source.provider'],
    // NASA's library was taken out of the board's search: its provider, image host and pages are refused.
    [{ id: 'm', kind: 'image', image: COMMONS, source: { provider: 'nasa' } }, 'items[0].source.provider'],
    [{ id: 'm', kind: 'image', image: 'https://images-assets.nasa.gov/image/PIA09897/PIA09897~large.jpg' }, 'items[0].image'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { page: 'https://images.nasa.gov/details/PIA09897' } }, 'items[0].source.page'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { page: 'https://evil.example/wiki/File:x.jpg' } }, 'items[0].source.page'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { page: 'http://commons.wikimedia.org/wiki/File:x.jpg' } }, 'items[0].source.page'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { licenseUrl: 'javascript:alert(1)' } }, 'items[0].source.licenseUrl'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { credit: 'x'.repeat(201) } }, 'items[0].source.credit'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { license: 'x'.repeat(81) } }, 'items[0].source.license'],
    [{ id: 'm', kind: 'image', image: COMMONS, source: { title: 7 } }, 'items[0].source.title'],
    [{ id: 'm', kind: 'color' }, 'items[0].color'],
    [{ id: 'm', kind: 'color', color: '#fff' }, 'items[0].color'],
    [{ id: 'm', kind: 'color', color: 'orange' }, 'items[0].color'],
    [{ id: 'm', kind: 'note', note: 'x'.repeat(1001) }, 'items[0].note'],
    [{ kind: 'note' }, 'items[0].id'],
    ['note', 'items[0]'],
  ])('refuses %j', async (item, field) => {
    const p = await create();
    expect((await api('put', `/scripts/${p.id}/mood`).send({ rev: 0, items: [item] }).expect(400)).body).toMatchObject({ code: 'invalid', field });
  });

  test('ids are unique, and a board holds at most 200 items', async () => {
    const p = await create();
    const note = (id) => ({ id, kind: 'note' });
    expect((await api('put', `/scripts/${p.id}/mood`).send({ rev: 0, items: [note('a'), note('a')] }).expect(400)).body).toMatchObject({ field: 'items[1].id' });
    await api('put', `/scripts/${p.id}/mood`).send({ rev: 0, items: Array.from({ length: 200 }, (_, i) => note(`n${i}`)) }).expect(200);
    expect((await api('put', `/scripts/${p.id}/mood`).send({ rev: 1, items: Array.from({ length: 201 }, (_, i) => note(`n${i}`)) }).expect(409)).body).toMatchObject({ code: 'limit', limit: 200 });
  });

  test('only editors save it; a comment can point at a board item', async () => {
    const p = await create();
    await share(p.id, 'bob', 'comment');
    await api('put', `/scripts/${p.id}/mood`, 'bob').send({ rev: 0, items: [] }).expect(403);
    const c = (await api('post', `/scripts/${p.id}/comments`, 'bob').send({ target: { kind: 'mood', id: 'm1' }, text: 'Too dark?' }).expect(201)).body;
    expect(c.target).toEqual({ kind: 'mood', id: 'm1' });
    await api('post', `/scripts/${p.id}/comments`, 'bob').send({ target: { kind: 'mood', id: 'no way' }, text: 'x' }).expect(400);
  });
});

describe('versions', () => {
  test('the first script save stores one, the next within 15 minutes does not, a later one does', async () => {
    const p = await create();
    await api('put', `/scripts/${p.id}/script`).send({ rev: 0, blocks: [block('b1')] }).expect(200);
    await api('put', `/scripts/${p.id}/script`).send({ rev: 1, blocks: [block('b1'), block('b2')] }).expect(200);
    expect(await versions().countDocuments()).toBe(1);
    await versions().updateMany({}, { $set: { at: new Date(Date.now() - 16 * 60 * 1000) } });
    await api('put', `/scripts/${p.id}/script`).send({ rev: 2, blocks: [block('b1'), block('b2'), block('b3')] }).expect(200);
    const list = (await api('get', `/scripts/${p.id}/versions`).expect(200)).body;
    expect(list).toEqual([
      { id: expect.any(String), at: expect.any(String), by: 'badadib', label: '', words: 9 },
      { id: expect.any(String), at: expect.any(String), by: 'badadib', label: '', words: 3 },
    ]);
    const one = (await api('get', `/scripts/${p.id}/versions/${list[1].id}`).expect(200)).body;
    expect(one.script).toEqual({ format: 'single', wpm: 150, blocks: [block('b1')] });
  });

  test('editors save a named one; viewers cannot; labels have a length', async () => {
    const p = await create();
    await share(p.id, 'alice', 'view');
    const v = (await api('post', `/scripts/${p.id}/versions`).send({ label: ' First cut ' }).expect(201)).body;
    expect(v).toMatchObject({ by: 'badadib', label: 'First cut', words: 0 });
    await api('post', `/scripts/${p.id}/versions`).send({}).expect(201);
    await api('post', `/scripts/${p.id}/versions`).send({ label: 'x'.repeat(81) }).expect(400);
    await api('post', `/scripts/${p.id}/versions`, 'alice').send({ label: 'x' }).expect(403);
    expect((await api('get', `/scripts/${p.id}/versions`, 'alice').expect(200)).body).toHaveLength(2);
  });

  test('an unknown version, or one of another project, is 404', async () => {
    const p = await create();
    const q = await create({ title: 'other' });
    const v = (await api('post', `/scripts/${q.id}/versions`).send({ label: 'q' }).expect(201)).body;
    await api('get', `/scripts/${p.id}/versions/${v.id}`).expect(404);
    await api('get', `/scripts/${p.id}/versions/nope`).expect(404);
  });

  test('keeps the newest 60 unnamed and 30 named', async () => {
    const p = await create();
    const projectId = new ObjectId(p.id);
    const old = (i) => new Date(Date.now() - (1000 - i) * 60000);
    await versions().insertMany([
      ...Array.from({ length: 65 }, (_, i) => ({ projectId, owner: 'badadib', at: old(i), by: 'badadib', label: '', words: i, script: {} })),
      ...Array.from({ length: 31 }, (_, i) => ({ projectId, owner: 'badadib', at: old(i), by: 'badadib', label: `v${i}`, words: i, script: {} })),
    ]);
    await api('post', `/scripts/${p.id}/versions`).send({ label: 'newest' }).expect(201);
    expect(await versions().countDocuments({ label: '' })).toBe(60);
    expect(await versions().countDocuments({ label: { $ne: '' } })).toBe(30);
    expect(await versions().countDocuments({ label: '', words: { $lt: 5 } })).toBe(0);
    expect(await versions().countDocuments({ label: 'newest' })).toBe(1);
  });
});

describe('POST /scripts/:id/ping', () => {
  test('answers the revs and who else is here in the last 45 seconds', async () => {
    const p = await create();
    await share(p.id, 'carol', 'edit');
    await share(p.id, 'alice', 'view');
    await api('put', `/scripts/${p.id}/shots`).send({ rev: 0, items: [] }).expect(200);
    await api('post', `/scripts/${p.id}/comments`).send({ target: { kind: 'project' }, text: 'a' }).expect(201);
    await api('post', `/scripts/${p.id}/ping`, 'carol').send({ part: 'script' }).expect(200);
    await api('post', `/scripts/${p.id}/ping`, 'alice').send({}).expect(200);
    await projects().updateOne({ _id: new ObjectId(p.id), 'here.user': 'alice' }, { $set: { 'here.$.at': new Date(Date.now() - 60000) } });
    const revs = (await api('post', `/scripts/${p.id}/ping`).send({ part: 'board' }).expect(200)).body;
    expect(revs).toEqual({
      metaRev: 2, script: 0, shots: 1, frames: 0, mood: 0, comments: 1, openComments: 1,
      here: [{ user: 'carol', part: 'script', at: expect.any(String) }],
    });
    // A second ping replaces the first; the expired entry is gone.
    await api('post', `/scripts/${p.id}/ping`, 'carol').send({ part: 'mood' }).expect(200);
    const here = (await projects().findOne({ _id: new ObjectId(p.id) })).here;
    expect(here.map((h) => `${h.user}:${h.part}`).sort()).toEqual(['badadib:board', 'carol:mood']);
    expect((await api('get', `/scripts/${p.id}`).expect(200)).body.here).toBeUndefined();
  });

  test('an unknown part is refused', async () => {
    const p = await create();
    await api('post', `/scripts/${p.id}/ping`).send({ part: 'kitchen' }).expect(400);
  });
});

describe('collaborators', () => {
  test('the owner adds, changes and removes; a collaborator can leave', async () => {
    const p = await create();
    const added = (await share(p.id, '@Alice', 'view')).body;
    expect(added).toEqual({ collaborators: [{ user: 'alice', role: 'view', addedAt: expect.any(String) }] });
    expect((await share(p.id, 'alice', 'edit')).body.collaborators).toEqual([expect.objectContaining({ user: 'alice', role: 'edit' })]);
    await share(p.id, 'bob', 'comment');
    expect((await api('get', `/scripts/${p.id}`, 'alice').expect(200)).body.role).toBe('edit');
    // Editors do not manage the list, nor remove others.
    await api('put', `/scripts/${p.id}/collaborators`, 'alice').send({ user: 'carol', role: 'view' }).expect(403);
    await api('delete', `/scripts/${p.id}/collaborators/bob`, 'alice').expect(403);
    expect((await api('delete', `/scripts/${p.id}/collaborators/alice`, 'alice').expect(200)).body.collaborators.map((c) => c.user)).toEqual(['bob']);
    await api('get', `/scripts/${p.id}`, 'alice').expect(404);
    expect((await api('delete', `/scripts/${p.id}/collaborators/bob`).expect(200)).body.collaborators).toEqual([]);
  });

  test('names are checked; the owner is not a collaborator; roles are three', async () => {
    const p = await create();
    expect((await api('put', `/scripts/${p.id}/collaborators`).send({ user: 'X Y', role: 'view' }).expect(400)).body.field).toBe('user');
    expect((await api('put', `/scripts/${p.id}/collaborators`).send({ user: 'badadib', role: 'view' }).expect(400)).body.field).toBe('user');
    expect((await api('put', `/scripts/${p.id}/collaborators`).send({ user: 'alice', role: 'admin' }).expect(400)).body.field).toBe('role');
    expect((await api('put', `/scripts/${p.id}/collaborators`).send({ user: 'alice' }).expect(400)).body.field).toBe('role');
    expect((await api('put', `/scripts/${p.id}/collaborators`).send([]).expect(400)).body.field).toBe('user');
  });

  test('an account that does not exist is refused; when no node answers it is let in', async () => {
    const p = await create();
    scripts._test.setAccountCheck(async () => false);
    expect((await api('put', `/scripts/${p.id}/collaborators`).send({ user: 'ghost', role: 'view' }).expect(400)).body.message).toBe('No such Hive account.');
    scripts._test.setAccountCheck(async () => null);
    await share(p.id, 'maybe', 'view');
    scripts._test.setAccountCheck(async () => { throw new Error('down'); });
    await share(p.id, 'maybe2', 'view');
  });

  test('at most ten', async () => {
    const p = await create();
    for (let i = 0; i < 10; i += 1) await share(p.id, `user${i}x`, 'view');
    expect((await api('put', `/scripts/${p.id}/collaborators`).send({ user: 'onemore', role: 'view' }).expect(409)).body).toMatchObject({ code: 'limit', limit: 10 });
    await share(p.id, 'user0x', 'edit'); // changing a role is not adding
  });

  test('the account check asks a node once and remembers the answer', async () => {
    scripts._test.setAccountCheck(null);
    const check = scripts._test.defaultAccountExists;
    hive.hiveRpcCall.mockResolvedValueOnce([{ name: 'alice' }]);
    expect(await check('alice')).toBe(true);
    expect(await check('alice')).toBe(true);
    hive.hiveRpcCall.mockResolvedValueOnce([]);
    expect(await check('ghost')).toBe(false);
    hive.hiveRpcCall.mockResolvedValueOnce(null);
    expect(await check('unknown')).toBeNull();
    hive.hiveRpcCall.mockRejectedValueOnce(new Error('down'));
    expect(await check('unknown')).toBeNull();
    expect(hive.hiveRpcCall).toHaveBeenCalledTimes(4);
    expect(hive.hiveRpcCall).toHaveBeenCalledWith('condenser_api.get_accounts', [['alice']]);
  });
});

describe('comments', () => {
  test('commenters write and resolve their own; editors resolve any; viewers only read', async () => {
    const p = await create();
    await share(p.id, 'alice', 'view');
    await share(p.id, 'bob', 'comment');
    await share(p.id, 'carol', 'edit');
    const c1 = (await api('post', `/scripts/${p.id}/comments`, 'bob').send({ target: { kind: 'block', id: 'b1' }, text: '  Shorter?  ' }).expect(201)).body;
    expect(c1).toEqual({ id: expect.any(String), target: { kind: 'block', id: 'b1' }, author: 'bob', text: 'Shorter?', createdAt: expect.any(String), resolved: false, resolvedBy: '', resolvedAt: null });
    const c2 = (await api('post', `/scripts/${p.id}/comments`).send({ target: { kind: 'project', id: 'ignored' }, text: 'Nice' }).expect(201)).body;
    expect(c2.target).toEqual({ kind: 'project', id: '' });
    await api('post', `/scripts/${p.id}/comments`, 'alice').send({ target: { kind: 'project' }, text: 'x' }).expect(403);

    expect((await api('get', `/scripts/${p.id}/comments`, 'alice').expect(200)).body.map((c) => c.text)).toEqual(['Shorter?', 'Nice']);
    await api('patch', `/scripts/${p.id}/comments/${c2.id}`, 'bob').send({ resolved: true }).expect(403);
    const done = (await api('patch', `/scripts/${p.id}/comments/${c1.id}`, 'bob').send({ resolved: true }).expect(200)).body;
    expect(done).toMatchObject({ resolved: true, resolvedBy: 'bob', resolvedAt: expect.any(String) });
    const again = (await api('patch', `/scripts/${p.id}/comments/${c1.id}`, 'carol').send({ resolved: false }).expect(200)).body;
    expect(again).toMatchObject({ resolved: false, resolvedBy: '', resolvedAt: null });
    await api('patch', `/scripts/${p.id}/comments/${c2.id}`, 'carol').send({ resolved: 'yes' }).expect(400);
    await api('patch', `/scripts/${p.id}/comments/${c2.id}`, 'alice').send({ resolved: true }).expect(403);
  });

  test('authors and the owner delete; others cannot', async () => {
    const p = await create();
    await share(p.id, 'bob', 'comment');
    await share(p.id, 'carol', 'edit');
    const c1 = (await api('post', `/scripts/${p.id}/comments`, 'bob').send({ target: { kind: 'shot', id: 's1' }, text: 'a' }).expect(201)).body;
    const c2 = (await api('post', `/scripts/${p.id}/comments`, 'bob').send({ target: { kind: 'frame', id: 'f1' }, text: 'b' }).expect(201)).body;
    await api('delete', `/scripts/${p.id}/comments/${c1.id}`, 'carol').expect(403);
    await api('delete', `/scripts/${p.id}/comments/${c1.id}`, 'bob').expect(200, { ok: true });
    await api('delete', `/scripts/${p.id}/comments/${c2.id}`).expect(200);
    await api('delete', `/scripts/${p.id}/comments/${c2.id}`).expect(404, { message: 'No such comment.', code: 'not_found' });
    await api('delete', `/scripts/${p.id}/comments/nope`).expect(404);
  });

  test.each([
    [{ target: { kind: 'scene', id: 'x' }, text: 'a' }, 'target.kind'],
    [{ text: 'a' }, 'target.kind'],
    [{ target: { kind: 'block', id: '' }, text: 'a' }, 'target.id'],
    [{ target: { kind: 'project' }, text: '   ' }, 'text'],
    [{ target: { kind: 'project' }, text: 'x'.repeat(2001) }, 'text'],
  ])('refuses %j', async (body, field) => {
    const p = await create();
    expect((await api('post', `/scripts/${p.id}/comments`).send(body).expect(400)).body.field).toBe(field);
  });

  test('at most 2000 a project', async () => {
    const p = await create();
    const projectId = new ObjectId(p.id);
    await comments().insertMany(Array.from({ length: 2000 }, () => ({ projectId, owner: 'badadib', author: 'badadib', text: 'x', createdAt: new Date(), resolved: true })));
    expect((await api('post', `/scripts/${p.id}/comments`).send({ target: { kind: 'project' }, text: 'x' }).expect(409)).body).toMatchObject({ code: 'limit', limit: 2000 });
  });
});

describe('DELETE /scripts/:id', () => {
  test('only the owner; its versions and comments go with it', async () => {
    const p = await create();
    const q = await create({ title: 'stays' });
    await share(p.id, 'carol', 'edit');
    await api('put', `/scripts/${p.id}/script`).send({ rev: 0, blocks: [block('b1')] }).expect(200);
    await api('post', `/scripts/${p.id}/comments`).send({ target: { kind: 'project' }, text: 'x' }).expect(201);
    await api('post', `/scripts/${q.id}/versions`).send({ label: 'q' }).expect(201);
    await api('delete', `/scripts/${p.id}`, 'carol').expect(403);
    await api('delete', `/scripts/${p.id}`).expect(200, { ok: true });
    await api('get', `/scripts/${p.id}`).expect(404);
    expect(await versions().countDocuments({ projectId: new ObjectId(p.id) })).toBe(0);
    expect(await comments().countDocuments({ projectId: new ObjectId(p.id) })).toBe(0);
    expect(await versions().countDocuments({ projectId: new ObjectId(q.id) })).toBe(1);
  });
});

describe('limits per account', () => {
  test('60 comments in 10 minutes', async () => {
    const p = await create();
    for (let i = 0; i < 60; i += 1) await api('post', `/scripts/${p.id}/comments`).send({ target: { kind: 'project' }, text: `c${i}` }).expect(201);
    expect((await api('post', `/scripts/${p.id}/comments`).send({ target: { kind: 'project' }, text: 'more' }).expect(429)).body.code).toBe('too_many');
    // Another account is not held back.
    await share(p.id, 'bob', 'comment');
    await api('post', `/scripts/${p.id}/comments`, 'bob').send({ target: { kind: 'project' }, text: 'mine' }).expect(201);
  });

  test('30 new projects an hour', async () => {
    for (let i = 0; i < 30; i += 1) await create({ title: `p${i}` });
    expect((await api('post', '/scripts').send({ title: 'p30' }).expect(429)).body.code).toBe('too_many');
  });

  test('120 writes a minute', async () => {
    const p = await create();
    for (let i = 0; i < 119; i += 1) await api('post', `/scripts/${p.id}/ping`).send({}).expect(200);
    await api('post', `/scripts/${p.id}/ping`).send({}).expect(429);
    await api('get', `/scripts/${p.id}`).expect(200); // reads are not counted
  });

  test('the window forgets old hits', async () => {
    const p = await create();
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    for (let i = 0; i < 119; i += 1) await api('post', `/scripts/${p.id}/ping`).send({}).expect(200);
    await api('post', `/scripts/${p.id}/ping`).send({}).expect(429);
    spy.mockReturnValue(now + 61 * 1000);
    await api('post', `/scripts/${p.id}/ping`).send({}).expect(200);
    spy.mockRestore();
  });
});

describe('when something breaks', () => {
  test('an unexpected error is a 500 with code internal', async () => {
    jest.spyOn(scripts, 'listProjects').mockRejectedValueOnce(new Error('db gone'));
    expect((await api('get', '/scripts').expect(500)).body).toEqual({ message: 'internal', code: 'internal' });
  });

  test('a failed index setup is logged and tried again next time', async () => {
    const bad = { collection: () => ({ createIndex: async () => { throw new Error('no'); } }) };
    await scripts.ensureIndexes(bad);
    expect(console.error).toHaveBeenCalledWith('[scripts] index setup failed:', 'no');
    await scripts.ensureIndexes(db());
    expect((await projects().indexes()).map((i) => i.name)).toEqual(expect.arrayContaining(['owner_1_updatedAt_-1', 'collaborators.user_1_updatedAt_-1', 'owner_1_planDate_1']));
  });
});

describe('GDPR', () => {
  async function world() {
    const own = await create({ title: 'alice plan' }, 'alice');
    await api('put', `/scripts/${own.id}/script`, 'alice').send({ rev: 0, blocks: [block('b1')] }).expect(200);
    await share(own.id, 'carol', 'edit', 'alice');
    await api('post', `/scripts/${own.id}/comments`, 'carol').send({ target: { kind: 'project' }, text: 'carol on alice' }).expect(201);
    const theirs = await create({ title: 'carol plan' }, 'carol');
    await share(theirs.id, 'alice', 'edit', 'carol');
    await api('put', `/scripts/${theirs.id}/script`, 'alice').send({ rev: 0, blocks: [block('b1')] }).expect(200);
    await api('post', `/scripts/${theirs.id}/comments`, 'alice').send({ target: { kind: 'project' }, text: 'alice on carol' }).expect(201);
    await api('post', `/scripts/${theirs.id}/comments`, 'carol').send({ target: { kind: 'project' }, text: 'carol on carol' }).expect(201);
    await api('post', `/scripts/${theirs.id}/ping`, 'alice').send({ part: 'script' }).expect(200);
    await api('put', '/script-plan', 'alice').send({ cadence: { video: 2 }, weekStart: 0 }).expect(200);
    await api('put', '/script-plan', 'carol').send({ cadence: { short: 4 }, weekStart: 1 }).expect(200);
    return { own, theirs };
  }

  test('the export holds her projects, versions and comments, and the projects she is in', async () => {
    const { own, theirs } = await world();
    const out = await gdpr.exportUser(db(), 'alice');
    const ids = (out.data.script_projects || []).map((p) => String(p._id)).sort();
    expect(ids).toEqual([own.id, theirs.id].sort());
    expect(out.data.script_versions).toHaveLength(2);
    expect(out.data.script_comments.map((c) => c.text).sort()).toEqual(['alice on carol', 'carol on alice']);
    expect(out.data.script_plans).toEqual([expect.objectContaining({ _id: 'alice', cadence: { video: 2, short: 0, audio: 0, live: 0 }, weekStart: 0 })]);
  });

  test('erase: her projects go with their versions and comments; in others she is taken off', async () => {
    const { own, theirs } = await world();
    const res = await gdpr.deleteUser(db(), 'alice', { dryRun: false });
    expect(res.breakdown).toMatchObject({ script_projects: 3, script_versions: 2, script_comments: 2, script_plans: 1 });
    expect(await projects().findOne({ _id: new ObjectId(own.id) })).toBeNull();
    const left = await projects().findOne({ _id: new ObjectId(theirs.id) });
    expect(left.collaborators).toEqual([]);
    expect(left.here).toEqual([]);
    expect(await comments().find({}).map((c) => c.text).toArray()).toEqual(['carol on carol']);
    expect(await versions().countDocuments({})).toBe(0);
    expect(await db().collection(scripts.PLANS).find({}).map((p) => p._id).toArray()).toEqual(['carol']);
    expect((await api('get', '/script-plan', 'alice').expect(200)).body.plan.updatedAt).toBeNull();
  });
});
