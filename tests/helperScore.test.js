/**
 * Helper score: creators who help OTHER creators (long comments, remixes, boosts,
 * tags) get a small lift in the feeds. The pure scoring, the background job against
 * a real test database with a stand-in Hive, the feed multiplier and the route.
 */
jest.mock('../utils/hive', () => ({ ...jest.requireActual('../utils/hive'), hiveRpcBatch: jest.fn() }));
const request = require('supertest');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const { hiveRpcBatch } = require('../utils/hive');
const {
  commentText, textLength, isLongComment, textKey, scoreOf, createCollector,
} = require('../utils/helperScore');
const helperBoost = require('../utils/helperBoost');
const { syncHelperScores } = require('../services/helperScore');
const { HELPER_MAX_LIFT, HELPER_EXCLUDE } = require('../utils/config');

const db = testDb.use();
const LONG = 'I watched the whole thing twice and the part where you explain the lighting setup really helped me fix my own videos, thank you so much for sharing it.';
const LONG2 = 'Your garden looks amazing this year, how did you keep the snails away from the lettuce? Mine got eaten in two days and I would love to try what worked for you.';
const hiveDate = (ms) => new Date(ms).toISOString().slice(0, 19);
// A reply as Hive returns it; written on 3Speak unless another app is named.
const reply = (author, body, ms, app = '3speak/new-version') => ({ author, body, created: hiveDate(ms), json_metadata: JSON.stringify({ app }) });

describe('long comments', () => {
  test('links, images, mentions and hashtags are not text', () => {
    const t = commentText('Nice ![img](https://x.y/a.png) @bob see https://3speak.tv/watch?v=a/b #hive <b>wow</b>');
    expect(t).toBe('Nice see wow');
  });

  test('a short comment is not help, a long one is', () => {
    expect(isLongComment('Great video!')).toBe(false);
    expect(isLongComment(LONG)).toBe(true);
    // Padding with a link does not make it long.
    expect(isLongComment(`Great video! ${'https://example.com/'.repeat(20)}`)).toBe(false);
  });

  test('Chinese, Japanese and Korean characters count three', () => {
    expect(textLength('你好')).toBe(6);
    expect(isLongComment('这个视频非常好'.repeat(8))).toBe(true);   // 56 characters
  });

  test('a template that only swaps names and numbers is one text', () => {
    const a = textKey('Congratulations @alice! You have completed the following achievement on the Hive blockchain: 100 upvotes');
    const b = textKey('Congratulations @bob! You have completed the following achievement on the Hive blockchain: 2000 replies');
    expect(a).toBe(b);
    expect(textKey(LONG)).not.toBe(textKey(LONG2));
  });
});

describe('scoreOf', () => {
  test('no help is no lift', () => {
    expect(scoreOf({})).toEqual({ raw: 0, lift: 0, percent: 0 });
  });

  test('more creators helped lifts more, never past the max', () => {
    const one = scoreOf({ comments: 1 }).lift;
    const ten = scoreOf({ comments: 10 }).lift;
    const lots = scoreOf({ comments: 500, remixes: 500, boosts: 500, tags: 500 }).lift;
    expect(one).toBeGreaterThan(0);
    expect(ten).toBeGreaterThan(one);
    expect(lots).toBeLessThanOrEqual(HELPER_MAX_LIFT);
    expect(lots).toBeGreaterThan(HELPER_MAX_LIFT * 0.95);
  });

  test('a remix weighs more than a boost, a boost more than a comment, a comment more than a tag', () => {
    const l = (k) => scoreOf({ [k]: 1 }).lift;
    expect(l('remixes')).toBeGreaterThan(l('boosts'));
    expect(l('boosts')).toBeGreaterThan(l('comments'));
    expect(l('comments')).toBeGreaterThan(l('tags'));
  });

  test('the max lift is the owner\'s 33%', () => {
    expect(HELPER_MAX_LIFT).toBeCloseTo(0.33);
  });
});

describe('createCollector', () => {
  test('counts distinct creators, never the helper\'s own posts', () => {
    const c = createCollector();
    c.add('tags', 'fan', 'alice');
    c.add('tags', 'fan', 'alice');
    c.add('tags', 'fan', 'bob');
    c.add('tags', 'fan', 'fan');
    c.add('boosts', 'fan', 'alice');
    const [row] = c.rows();
    expect(row).toMatchObject({ helper: 'fan', tags: 2, boosts: 1, helped: 2 });
  });

  test('the same comment text under many posts counts once', () => {
    const c = createCollector();
    c.add('comments', 'paster', 'alice', LONG);
    c.add('comments', 'paster', 'bob', LONG);
    c.add('comments', 'paster', 'carol', LONG2);
    expect(c.rows()[0]).toMatchObject({ comments: 2 });
  });

  test('muted accounts and known bots earn nothing', () => {
    const c = createCollector({ exclude: new Set(['spambot']) });
    c.add('tags', 'spambot', 'alice');
    c.add('comments', HELPER_EXCLUDE[0], 'alice', LONG);
    expect(c.rows()).toEqual([]);
  });
});

describe('applyHelperBoost', () => {
  test('multiplies by (1 + lift) for helpers only', () => {
    const videos = [{ author: 'Helper', s: 10 }, { author: 'other', s: 10 }];
    const n = helperBoost.applyHelperBoost(videos, new Map([['helper', 0.2]]), { scoreField: 's' });
    expect(n).toBe(1);
    expect(videos[0].s).toBeCloseTo(12);
    expect(videos[1].s).toBe(10);
  });

  test('no map changes nothing', () => {
    const videos = [{ author: 'a', s: 3 }];
    expect(helperBoost.applyHelperBoost(videos, null, { scoreField: 's' })).toBe(0);
    expect(videos[0].s).toBe(3);
    expect(helperBoost.helperMultExpr(new Map())).toBe(1);
  });

  test('the Mongo expression ranks a helper\'s audio higher', async () => {
    await db().collection('a').insertMany([{ owner: 'helper', p: 10 }, { owner: 'other', p: 11 }]);
    const out = await db().collection('a').aggregate([
      { $addFields: { r: { $multiply: ['$p', helperBoost.helperMultExpr(new Map([['helper', 0.33]]))] } } },
      { $sort: { r: -1 } },
    ]).toArray();
    expect(out.map((x) => x.owner)).toEqual(['helper', 'other']);
    expect(out[0].r).toBeCloseTo(13.3);
  });
});

describe('syncHelperScores', () => {
  const NOW = Date.now();
  const recent = new Date(NOW - 2 * 86400000);

  beforeEach(async () => {
    helperBoost.invalidate();
    hiveRpcBatch.mockReset();
    await db().collection('embed-video').insertMany([
      { status: 'published', listed_on_3speak: true, short: false, createdAt: recent, hive_author: 'alice', hive_permlink: 'v1' },
      { status: 'published', listed_on_3speak: true, short: true, createdAt: recent, hive_author: 'bob', hive_permlink: 's1' },
    ]);
    await db().collection('embed-audio').insertOne({ status: 'published', owner: 'carol', post_permlink: 'a1', createdAt: recent });
    await db().collection('viewer-tags').insertMany([
      { voter: 'fan', author: 'alice', permlink: 'v1', createdAt: recent },
      { voter: 'alice', author: 'alice', permlink: 'v1', createdAt: recent },
    ]);
    await db().collection('supports').insertOne({ tipper: 'fan', author: 'bob', permlink: 's1', tippedAt: recent });
    await db().collection('derived-content').insertOne({ author: 'remixer', source_author: 'carol', created: recent });
    await db().collection('promotion_payments').insertOne({ user: 'patron', author: 'alice', processedAt: recent });
    hiveRpcBatch.mockImplementation(async (batch) => batch.map((q) => ({
      id: q.id,
      result: q.params[1] === 'v1'
        ? [reply('writer', LONG, NOW - 3600000),
          reply('alice', LONG2, NOW - 3600000),                    // own post
          reply('writer', LONG2, NOW - 40 * 86400000),             // too old
          reply('elsewhere', LONG, NOW - 3600000, 'peakd/2026.12.1')] // not written on 3Speak
        : q.params[1] === 's1'
          ? [reply('writer', LONG, NOW - 3600000),                 // same text again
            reply('quick', 'nice', NOW - 3600000)]                  // too short
          : [reply('writer', LONG2, NOW - 3600000, 'threespeak')],
    })));
  });

  test('scores every kind of help and writes one row per helper', async () => {
    const out = await syncHelperScores({ now: NOW });
    expect(out).toMatchObject({ posts: 3, written: 4 });
    expect(out.hive).toMatchObject({ replies: 6, native: 5 });
    const rows = await db().collection('creator-pushers').find().sort({ _id: 1 }).toArray();
    const by = Object.fromEntries(rows.map((r) => [r._id, r]));
    // 'elsewhere' wrote a long comment, but on PeakD: comments count only on 3Speak.
    expect(Object.keys(by).sort()).toEqual(['fan', 'patron', 'remixer', 'writer']);
    expect(by.writer).toMatchObject({ comments: 2, helped: 2 });   // alice + carol; bob was the repeated text
    expect(by.fan).toMatchObject({ tags: 1, boosts: 1, helped: 2 });
    expect(by.remixer).toMatchObject({ remixes: 1 });
    expect(by.patron).toMatchObject({ boosts: 1 });
    for (const r of rows) expect(r.lift).toBeGreaterThan(0);
  });

  test('a dry run writes nothing', async () => {
    const out = await syncHelperScores({ now: NOW, dryRun: true });
    expect(out.rows.length).toBe(4);
    expect(await db().collection('creator-pushers').countDocuments()).toBe(0);
  });

  test('a Hive outage keeps the old rows', async () => {
    await db().collection('creator-pushers').insertOne({ _id: 'old', lift: 0.1, updatedAt: new Date(NOW - 86400000) });
    hiveRpcBatch.mockRejectedValue(new Error('down'));
    const out = await syncHelperScores({ now: NOW });
    expect(out.skipped).toBe('hive-unreliable');
    expect(await db().collection('creator-pushers').countDocuments({ _id: 'old' })).toBe(1);
  });

  test('a helper with nothing left in the window drops out', async () => {
    await db().collection('creator-pushers').insertOne({ _id: 'gone', lift: 0.1, updatedAt: new Date(NOW - 86400000) });
    await syncHelperScores({ now: NOW });
    expect(await db().collection('creator-pushers').countDocuments({ _id: 'gone' })).toBe(0);
  });

  test('the feeds see the new lifts', async () => {
    await syncHelperScores({ now: NOW });
    const map = await helperBoost.getHelperMapAsync(db());
    expect(map.get('writer')).toBeGreaterThan(0);
  });
});

describe('GET /helper/:username', () => {
  const app = buildApp(['/', require('../routes/helper')]);

  test('shows the score and what it is made of', async () => {
    await db().collection('creator-pushers').insertOne({
      _id: 'fan', percent: 12, lift: 0.12, helped: 5, comments: 3, remixes: 0, boosts: 1, tags: 2, updatedAt: new Date(),
    });
    const res = await request(app).get('/helper/Fan').expect(200);
    expect(res.body).toMatchObject({ username: 'fan', percent: 12, helped: 5, comments: 3, boosts: 1, tags: 2, max_percent: 33, window_days: 30 });
  });

  test('no row is a zero score, not an error', async () => {
    const res = await request(app).get('/helper/nobody').expect(200);
    expect(res.body).toMatchObject({ percent: 0, helped: 0 });
  });

  test('a bad name is refused', async () => {
    await request(app).get('/helper/x!').expect(400);
  });
});
