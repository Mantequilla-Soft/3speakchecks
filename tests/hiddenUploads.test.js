/**
 * Uploads hidden from feeds come off the upload boards (utils/hiddenUploads.js).
 * The rollup counts every published upload with a Hive post; the checker takes
 * the hidden ones back out per window, never below zero.
 */
const testDb = require('./helpers/db');
const { invalidate } = require('../utils/feedCache');
const { loadHiddenUploads, hiddenCounts, subtractHidden, withoutHiddenUploads } = require('../utils/hiddenUploads');

const at = (iso) => new Date(iso).getTime();
const h = (user, metric, iso) => ({ user, metric, at: at(iso) });

describe('hiddenCounts', () => {
  const hidden = [
    h('ann', 'video_uploads', '2026-11-02T10:00:00Z'),
    h('ann', 'video_uploads', '2026-11-05T10:00:00Z'),
    h('ann', 'short_uploads', '2026-11-05T11:00:00Z'),
    h('ben', 'video_uploads', '2026-10-20T10:00:00Z'),
  ];

  test('counts per user and board inside [from, to)', () => {
    const out = hiddenCounts(hidden, at('2026-11-01T00:00:00Z'), at('2026-11-05T00:00:00Z'));
    expect([...out]).toEqual([['ann', { video_uploads: 1, short_uploads: 0 }]]);
  });

  test('open bounds take everything', () => {
    const out = hiddenCounts(hidden);
    expect(out.get('ann')).toEqual({ video_uploads: 2, short_uploads: 1 });
    expect(out.get('ben')).toEqual({ video_uploads: 1, short_uploads: 0 });
  });
});

describe('subtractHidden', () => {
  const counts = new Map([['ann', { video_uploads: 2, short_uploads: 1 }]]);

  test('takes the hidden uploads off a copy, never below zero', () => {
    const row = { user: 'ann', video_uploads: 5, short_uploads: 0, tags_given: 3 };
    expect(subtractHidden(row, counts)).toEqual({ user: 'ann', video_uploads: 3, short_uploads: 0, tags_given: 3 });
    expect(row.video_uploads).toBe(5);
    expect(subtractHidden({ user: 'ann' }, counts)).toEqual({ user: 'ann', video_uploads: 0, short_uploads: 0 });
  });

  test('a user with nothing hidden keeps the very same row', () => {
    const row = { user: 'ben', video_uploads: 5 };
    expect(subtractHidden(row, counts)).toBe(row);
  });
});

describe('withoutHiddenUploads', () => {
  const hidden = [
    h('ann', 'video_uploads', '2026-10-24T23:59:00Z'),   // the day before the window
    h('ann', 'video_uploads', '2026-10-25T00:00:00Z'),   // its first day
    h('ann', 'video_uploads', '2026-11-01T23:59:00Z'),   // its last day (`to`)
    h('ann', 'video_uploads', '2026-11-02T00:00:00Z'),   // after it
  ];
  const row = (window, from, to) => ({ user: 'ann', window, from, to, video_uploads: 10 });

  test('a window covers its `from` day through its `to` day', () => {
    const [out] = withoutHiddenUploads([row('7d', '2026-10-25T00:00:00.000Z', '2026-11-01T00:00:00.000Z')], hidden);
    expect(out.video_uploads).toBe(8);
  });

  test('all time has no `from`; rows from different windows are bounded separately', () => {
    const out = withoutHiddenUploads([
      row('all', null, '2026-11-01T00:00:00.000Z'),
      row('1d', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z'),
      row('open', null, null),
    ], hidden);
    expect(out.map((r) => r.video_uploads)).toEqual([7, 9, 6]);
  });

  test('nothing hidden or no rows: the input as it is', () => {
    const rows = [row('7d', null, null)];
    expect(withoutHiddenUploads(rows, [])).toBe(rows);
    expect(withoutHiddenUploads([], hidden)).toEqual([]);
  });
});

describe('loadHiddenUploads', () => {
  const db = testDb.use();
  beforeEach(() => invalidate());

  test('published hidden uploads with a Hive post, and hidden legacy videos', async () => {
    const created = new Date('2026-11-03T10:00:00Z');
    await db().collection('embed-video').insertMany([
      { owner: 'ann', status: 'published', short: false, hive_permlink: 'v1', hiddenFromFeed: true, createdAt: created },
      { owner: 'ann', status: 'published', short: true, hive_permlink: 's1', hiddenFromFeed: true, createdAt: created },
      { owner: 'ann', status: 'published', short: false, hive_permlink: 'v2', createdAt: created },                     // not hidden
      { owner: 'ann', status: 'published', short: false, hive_permlink: null, hiddenFromFeed: true, createdAt: created }, // never posted
      { owner: 'ann', status: 'published', short: false, hive_permlink: '', hiddenFromFeed: true, createdAt: created },
      { owner: 'ann', status: 'failed', short: false, hive_permlink: 'v3', hiddenFromFeed: true, createdAt: created },
      { owner: '', status: 'published', short: false, hive_permlink: 'v4', hiddenFromFeed: true, createdAt: created },
      { owner: 'ann', status: 'published', short: false, hive_permlink: 'v5', hiddenFromFeed: true },                     // no date
    ]);
    await db().collection('videos').insertMany([
      { owner: 'ben', status: 'published', hiddenFromFeed: true, created },
      { owner: 'ben', status: 'published', created },
      { owner: 'ben', status: 'deleted', hiddenFromFeed: true, created },
    ]);

    const out = await loadHiddenUploads(db());
    expect(out.sort((a, b) => a.metric.localeCompare(b.metric) || a.user.localeCompare(b.user))).toEqual([
      { user: 'ann', metric: 'short_uploads', at: created.getTime() },
      { user: 'ann', metric: 'video_uploads', at: created.getTime() },
      { user: 'ben', metric: 'video_uploads', at: created.getTime() },
    ]);
  });

  test('HIDE_FROM_FEED_ENABLED=false turns it off', async () => {
    await db().collection('videos').insertOne({ owner: 'ben', status: 'published', hiddenFromFeed: true, created: new Date() });
    const prev = process.env.HIDE_FROM_FEED_ENABLED;
    process.env.HIDE_FROM_FEED_ENABLED = 'false';
    try {
      let load;
      jest.isolateModules(() => { ({ loadHiddenUploads: load } = require('../utils/hiddenUploads')); });
      await expect(load(db())).resolves.toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.HIDE_FROM_FEED_ENABLED; else process.env.HIDE_FROM_FEED_ENABLED = prev;
    }
  });
});
