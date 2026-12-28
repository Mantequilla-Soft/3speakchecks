/**
 * Ideas (routes/ideaShorts.js): the live idea shorts for the feed, the unseen list
 * for the Ideas tab, and seen marks. Mongo and the vouch check are stand-ins;
 * nothing leaves the process.
 */
jest.mock('../utils/db', () => ({ getDb: jest.fn() }));
jest.mock('../utils/hiveAuth', () => ({
  verifyHiveAuthority: jest.fn(async () => ({ ok: false })),
  verifyDelegateVouch: jest.fn(async ({ signature }) => ({ ok: signature === 'good' })),
}));
const request = require('supertest');
const { getDb } = require('../utils/db');
const { buildApp } = require('./helpers/app');
const router = require('../routes/ideaShorts');

const get = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
function matches(doc, q) {
  return Object.entries(q).every(([k, v]) => {
    const d = get(doc, k);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      return Object.entries(v).every(([op, x]) => {
        if (op === '$type') return typeof d === x;
        throw new Error(`unsupported ${op}`);
      });
    }
    return d === v;
  });
}

let DATA;
let indexes;
function fakeDb() {
  const col = (name) => {
    const rows = () => (DATA[name] = DATA[name] || []);
    return {
      createIndex: async (spec, opts) => { indexes.push({ name, spec, opts }); return 'ok'; },
      findOne: async (q) => rows().find((d) => matches(d, q)) || null,
      find: (q) => {
        let out = rows().filter((d) => matches(d, q));
        const cur = {
          sort: (s) => {
            const [[k, dir]] = Object.entries(s);
            out = [...out].sort((a, b) => (get(a, k) > get(b, k) ? 1 : get(a, k) < get(b, k) ? -1 : 0) * dir);
            return cur;
          },
          limit: (n) => { out = out.slice(0, n); return cur; },
          toArray: async () => out,
        };
        return cur;
      },
      updateOne: async (q, u, opts = {}) => {
        let doc = rows().find((d) => matches(d, q));
        if (!doc && opts.upsert) { doc = { ...q }; rows().push(doc); }
        if (!doc) return { matchedCount: 0 };
        Object.assign(doc, u.$set || {});
        return { matchedCount: 1 };
      },
    };
  };
  return { collection: col };
}

const day = (n) => new Date(Date.UTC(2026, 11, n));
const idea = (id, n, interests, extra = {}) => ({
  _id: id, status: 'live', title: `Title ${id}`, kind: 'how_to', kicker: 'HOW TO', interests,
  video: { manifestCid: `Qm${id.replace(/[^a-z]/g, '')}`, durationSec: 90 },
  source: { type: 'wikipedia', title: 'Five whys', url: 'https://en.wikipedia.org/wiki/Five_whys', permalink: 'https://en.wikipedia.org/w/index.php?oldid=1', license: 'CC BY-SA 4.0' },
  license: 'CC BY-SA 4.0', credit: ['Based on the Wikipedia article "Five whys"'], publishedAt: day(n), ...extra,
});

const vouch = (user = 'alice') => ({ user, signature: 'good', timestamp: Date.now() });
let app;

beforeEach(() => {
  DATA = {
    'idea-shorts': [
      idea('idea-old-aaa', 1, ['gardening']),
      idea('idea-mid-bbb', 2, ['education', 'technology']),
      idea('idea-new-ccc', 3, ['food']),
      idea('idea-draft-ddd', 4, ['education'], { status: 'draft' }),
      idea('idea-nocid-eee', 5, ['education'], { video: { durationSec: 80 } }),
    ],
  };
  indexes = [];
  getDb.mockReturnValue(fakeDb());
  router._resetPool();
  app = buildApp(['/', router]);
});

describe('GET /idea-shorts', () => {
  test('only live ideas with a CID, newest first, with urls built on the ideas gateway', async () => {
    const res = await request(app).get('/idea-shorts').expect(200);
    expect(res.body.ideas.map((i) => i.id)).toEqual(['idea-new-ccc', 'idea-mid-bbb', 'idea-old-aaa']);
    const one = res.body.ideas[0];
    expect(one.manifestUrl).toBe('https://ipfs-audio.3speak.tv/ipfs/Qmideanewccc/manifest.m3u8');
    expect(one.posterUrl).toBe('https://ipfs-audio.3speak.tv/ipfs/Qmideanewccc/poster.jpg');
    expect(one.subtitlesUrl).toMatch(/subtitles\.vtt$/);
    expect(one).not.toHaveProperty('aiGenerated'); // not AI-flagged content
    expect(one.source).toEqual({ title: 'Five whys', url: 'https://en.wikipedia.org/w/index.php?oldid=1', license: 'CC BY-SA 4.0' });
    expect(res.headers['cache-control']).toMatch(/max-age=60/);
  });

  test('interests come first, exclude and limit apply, junk in the query is ignored', async () => {
    const res = await request(app).get('/idea-shorts?interests=education,EVIL<script>&exclude=idea-new-ccc,../etc&limit=1').expect(200);
    expect(res.body.ideas.map((i) => i.id)).toEqual(['idea-mid-bbb']);
    const all = await request(app).get('/idea-shorts?limit=999').expect(200);
    expect(all.body.ideas).toHaveLength(3);
  });

  test('one read of the collection serves later requests', async () => {
    await request(app).get('/idea-shorts').expect(200);
    DATA['idea-shorts'].push(idea('idea-newer-fff', 9, []));
    const res = await request(app).get('/idea-shorts').expect(200);
    expect(res.body.ideas.map((i) => i.id)).not.toContain('idea-newer-fff');
  });
});

describe('GET /idea-shorts/:id', () => {
  test('one live idea, from the cached list or read on its own', async () => {
    const res = await request(app).get('/idea-shorts/idea-mid-bbb').expect(200);
    expect(res.body.idea).toMatchObject({ id: 'idea-mid-bbb', title: 'Title idea-mid-bbb' });
    expect(res.body.idea.manifestUrl).toMatch(/manifest\.m3u8$/);
    expect(res.headers['cache-control']).toMatch(/max-age=300/);
    // Older than the cached pool: read on its own.
    DATA['idea-shorts'].push(idea('idea-older-fff', 0, ['food']));
    await request(app).get('/idea-shorts/idea-older-fff').expect(200);
  });

  test('drafts, ideas without a video, unknown and malformed ids are not served', async () => {
    await request(app).get('/idea-shorts/idea-draft-ddd').expect(404);
    await request(app).get('/idea-shorts/idea-nocid-eee').expect(404);
    await request(app).get('/idea-shorts/idea-nothere-zzz').expect(404);
    await request(app).get('/idea-shorts/unseen').expect(400);
    await request(app).get('/idea-shorts/IDEA-BAD').expect(400);
  });
});

describe('POST /idea-shorts/seen and /unseen', () => {
  test('a seen mark needs the session vouch and a live idea', async () => {
    await request(app).post('/idea-shorts/seen').send({ user: 'alice', signature: 'bad', timestamp: Date.now(), id: 'idea-mid-bbb' }).expect(401);
    await request(app).post('/idea-shorts/seen').send({ ...vouch(), id: 'not an id' }).expect(400);
    await request(app).post('/idea-shorts/seen').send({ ...vouch(), id: 'idea-draft-ddd' }).expect(404);
    await request(app).post('/idea-shorts/seen').send({ ...vouch(), id: 'idea-mid-bbb' }).expect(200);
    await request(app).post('/idea-shorts/seen').send({ ...vouch(), id: 'idea-mid-bbb' }).expect(200);
    expect(DATA['idea-short-seen']).toEqual([expect.objectContaining({ _id: 'alice:idea-mid-bbb', user: 'alice', idea: 'idea-mid-bbb' })]);
    // Seen marks expire after a year.
    expect(indexes).toContainEqual(expect.objectContaining({ name: 'idea-short-seen', spec: { at: 1 }, opts: { expireAfterSeconds: 365 * 24 * 3600 } }));
  });

  test('unseen leaves out what this account saw, on any device', async () => {
    await request(app).post('/idea-shorts/seen').send({ ...vouch(), id: 'idea-new-ccc' }).expect(200);
    const mine = await request(app).post('/idea-shorts/unseen').send({ ...vouch(), limit: 10 }).expect(200);
    expect(mine.body.synced).toBe(true);
    expect(mine.body.ideas.map((i) => i.id)).toEqual(['idea-mid-bbb', 'idea-old-aaa']);
    expect(mine.headers['cache-control']).toBe('no-store');
    // Someone else's marks are not mine.
    const bob = await request(app).post('/idea-shorts/unseen').send({ ...vouch('bob') }).expect(200);
    expect(bob.body.ideas).toHaveLength(3);
  });

  test('without a valid vouch only the page\'s own list counts', async () => {
    await request(app).post('/idea-shorts/seen').send({ ...vouch(), id: 'idea-new-ccc' }).expect(200);
    const anon = await request(app).post('/idea-shorts/unseen').send({ exclude: ['idea-old-aaa'], limit: 1 }).expect(200);
    expect(anon.body.synced).toBe(false);
    expect(anon.body.ideas.map((i) => i.id)).toEqual(['idea-new-ccc']);
    expect(anon.body.more).toBe(true);
    const forged = await request(app).post('/idea-shorts/unseen').send({ user: 'alice', signature: 'bad', timestamp: Date.now() }).expect(200);
    expect(forged.body.synced).toBe(false);
    expect(forged.body.ideas).toHaveLength(3);
  });

  test('too many seen marks in an hour are refused', async () => {
    for (let i = 0; i < 600; i++) await request(app).post('/idea-shorts/seen').send({ ...vouch('carol'), id: 'idea-old-aaa' });
    await request(app).post('/idea-shorts/seen').send({ ...vouch('carol'), id: 'idea-old-aaa' }).expect(429);
  });
});
