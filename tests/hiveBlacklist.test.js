/**
 * @hiveio's Hive blacklist (utils/hiveBlacklist.js), applied by the checker: read
 * from Hive in the background, the seed until then, a failed or empty answer keeps
 * the previous list, and the names fold into the hidden-creators set and the comment
 * mutelist. Hive itself is a jest mock (the suite has no network).
 */
process.env.HIVE_BLACKLIST_OBSERVER = 'hiveio';
process.env.HIVE_BLACKLIST_TTL_MS = String(60 * 60 * 1000);

jest.mock('../utils/hive', () => ({ hiveRpcCall: jest.fn() }));

const request = require('supertest');
const { hiveRpcCall } = require('../utils/hive');
const blacklist = require('../utils/hiveBlacklist');
const hidden = require('../utils/hiddenCreators');
const mutes = require('../utils/commentMutes');
const { buildApp } = require('./helpers/app');

const HOUR = 60 * 60 * 1000;
const answer = (...names) => names.map((name) => ({ name, blacklist_description: '', muted_list_description: '' }));
const flush = () => new Promise((r) => setImmediate(r));

// Mongo stand-in for the two caches: contentcreators.hidden and comment_mutes rows.
function fakeDb({ hiddenRows = [], muteRows = [], fail = false } = {}) {
  const db = {
    reads: 0,
    collection: (name) => {
      const read = async () => {
        db.reads += 1;
        if (fail) throw new Error('mongo down');
        return name === 'contentcreators' ? hiddenRows : name === 'comment_mutes' ? muteRows : [];
      };
      return { find: () => ({ toArray: read, limit: () => ({ toArray: read }) }) };
    },
  };
  return db;
}

let warn;
beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-09T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  blacklist._test.reset();
  mutes._test.reset();
  hiveRpcCall.mockReset();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { warn.mockRestore(); jest.useRealTimers(); });

describe('the list', () => {
  test('until Hive answers, the seed applies (valid lowercase names)', () => {
    hiveRpcCall.mockReturnValue(new Promise(() => {})); // Hive never answers
    expect(blacklist.SEED.length).toBeGreaterThan(30);
    for (const n of blacklist.SEED) expect(blacklist.normalize(n)).toBe(n);
    expect(blacklist.isBlacklisted('@Hive.Notice')).toBe(true);
    expect(blacklist.isBlacklisted('badadib')).toBe(false);
    expect(blacklist.snapshot()).toMatchObject({ observer: 'hiveio', source: 'seed', updatedAt: null });
  });

  test('asks Hive for the observer\'s blacklisted list and replaces the seed with it, removals included', async () => {
    hiveRpcCall.mockResolvedValue(answer('Scammer.One', 'phisher', 'not a name', null));
    const v = blacklist.version();
    await blacklist.refresh();
    expect(hiveRpcCall).toHaveBeenCalledWith('bridge.get_follow_list', { observer: 'hiveio', follow_type: 'blacklisted' });
    expect([...blacklist.blacklistedSet()].sort()).toEqual(['phisher', 'scammer.one']);
    expect(blacklist.isBlacklisted('hive.notice')).toBe(false);
    expect(blacklist.version()).toBe(v + 1);
    expect(blacklist.snapshot()).toEqual({
      observer: 'hiveio', names: ['phisher', 'scammer.one'], source: 'hive', updatedAt: '2026-12-09T12:00:00.000Z',
    });
  });

  test('the same names again: version unchanged, so nothing downstream rebuilds', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    const v = blacklist.version();
    hiveRpcCall.mockResolvedValue(answer('PHISHER'));
    await blacklist.refresh();
    expect(blacklist.version()).toBe(v);
  });

  test('no node answered, a node threw, or Hive answered []: the previous list stays', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    for (const bad of [() => Promise.resolve(null), () => Promise.reject(new Error('boom')), () => Promise.resolve([])]) {
      hiveRpcCall.mockImplementationOnce(bad);
      await expect(blacklist.refresh()).resolves.toEqual(new Set(['phisher']));
    }
    expect([...blacklist.blacklistedSet()]).toEqual(['phisher']);
  });

  test('one load at a time', async () => {
    let done;
    hiveRpcCall.mockReturnValue(new Promise((r) => { done = r; }));
    const a = blacklist.refresh();
    const b = blacklist.refresh();
    expect(hiveRpcCall).toHaveBeenCalledTimes(1);
    done(answer('phisher'));
    expect(await a).toBe(await b);
  });
});

describe('reading never waits on Hive', () => {
  test('a read loads in the background; then nothing until the list is an hour old', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    expect(blacklist.isBlacklisted('phisher')).toBe(false); // seed, the load has only started
    await flush();
    expect(blacklist.isBlacklisted('phisher')).toBe(true);
    expect(hiveRpcCall).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + HOUR - 1000);
    blacklist.blacklistedSet();
    expect(hiveRpcCall).toHaveBeenCalledTimes(1);

    hiveRpcCall.mockResolvedValue(answer('phisher', 'newscam'));
    jest.setSystemTime(Date.now() + 2000);
    blacklist.blacklistedSet();
    await flush();
    expect(hiveRpcCall).toHaveBeenCalledTimes(2);
    expect(blacklist.isBlacklisted('newscam')).toBe(true);
  });

  test('after a failed load the next try waits a minute, not every read', async () => {
    hiveRpcCall.mockResolvedValue(null);
    blacklist.blacklistedSet();
    await flush();
    blacklist.blacklistedSet();
    blacklist.blacklistedSet();
    expect(hiveRpcCall).toHaveBeenCalledTimes(1);
    jest.setSystemTime(Date.now() + 61 * 1000);
    blacklist.blacklistedSet();
    expect(hiveRpcCall).toHaveBeenCalledTimes(2);
  });
});

describe('hidden creators include the list', () => {
  test('Mongo\'s hidden creators plus the blacklisted, through every accessor', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    const db = fakeDb({ hiddenRows: [{ username: 'Moderated' }] });
    await hidden.refresh(db);
    expect([...(await hidden.getHiddenSet(db))].sort()).toEqual(['moderated', 'phisher']);
    expect(hidden.isHiddenSync('PHISHER')).toBe(true);
    expect(hidden.hiddenListSync().sort()).toEqual(['moderated', 'phisher']);
    expect(await hidden.hiddenSubset(db, ['fan', 'phisher'])).toEqual(['phisher']);
    expect(await hidden.filterHiddenDocs(db, [{ owner: 'fan' }, { author: 'phisher' }, { hive_author: 'Moderated' }]))
      .toEqual([{ owner: 'fan' }]);
  });

  test('a change of the list shows at once, without waiting for the next Mongo read', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    const db = fakeDb({ hiddenRows: [{ username: 'moderated' }] });
    await hidden.refresh(db);
    hiveRpcCall.mockResolvedValue(answer('newscam'));
    await blacklist.refresh();
    expect(db.reads).toBe(1);
    expect(hidden.isHiddenSync('newscam')).toBe(true);
    expect(hidden.isHiddenSync('phisher')).toBe(false);
    expect(hidden.isHiddenSync('moderated')).toBe(true);
  });

  test('Mongo down on the very first read: the blacklisted are still hidden', async () => {
    await jest.isolateModulesAsync(async () => {
      require('../utils/hive').hiveRpcCall.mockResolvedValue(answer('phisher'));
      await require('../utils/hiveBlacklist').refresh();
      const fresh = require('../utils/hiddenCreators');
      const db = fakeDb({ fail: true });
      expect([...(await fresh.getHiddenSet(db))]).toEqual(['phisher']);
      expect(db.reads).toBe(1);
    });
  });
});

describe('the comment mutelist includes the list', () => {
  test('repo list + comment_mutes + the blacklisted', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    const db = fakeDb({ muteRows: [{ _id: 'spambot' }] });
    expect([...(await mutes.getMutedSet(db))].sort()).toEqual(['ai-agent-hunter', 'phisher', 'spambot']);
    expect(await mutes.mutedSubset(db, ['fan', 'Phisher'])).toEqual(['phisher']);
    expect(await mutes.filterMuted(db, [{ author: 'phisher' }, { author: 'fan' }])).toEqual([{ author: 'fan' }]);
  });

  test('3Speak\'s own list (GET /comment-mutes) leaves the @hiveio names out', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    const db = fakeDb({ muteRows: [{ _id: 'spambot' }] });
    expect((await mutes.getMutedSet(db)).has('phisher')).toBe(true);
    const own = await mutes.ownMutedSet(db);
    expect([...own].sort()).toEqual(['ai-agent-hunter', 'spambot']);
    own.add('changed');
    expect((await mutes.ownMutedSet(db)).has('changed')).toBe(false);
  });

  test('Mongo down: the repo list and the blacklisted are still muted', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher'));
    await blacklist.refresh();
    expect([...(await mutes.getMutedSet(fakeDb({ fail: true })))].sort()).toEqual(['ai-agent-hunter', 'phisher']);
  });
});

describe('GET /hive-blacklist', () => {
  test('the names the checker applies, public and cacheable', async () => {
    hiveRpcCall.mockResolvedValue(answer('phisher', 'airdrop.scam'));
    await blacklist.refresh();
    const app = buildApp(['/', require('../routes/user')]);
    const res = await request(app).get('/hive-blacklist').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.body).toEqual({
      observer: 'hiveio', names: ['airdrop.scam', 'phisher'], source: 'hive', updatedAt: '2026-12-09T12:00:00.000Z',
    });
  });
});

describe('turned off', () => {
  test('HIVE_BLACKLIST_OBSERVER empty: no names, no Hive call, nothing added to hidden or muted', async () => {
    await jest.isolateModulesAsync(async () => {
      process.env.HIVE_BLACKLIST_OBSERVER = '';
      const off = require('../utils/hiveBlacklist');
      const hiddenOff = require('../utils/hiddenCreators');
      const { hiveRpcCall: rpc } = require('../utils/hive');
      rpc.mockReset();
      off.start();
      await off.refresh();
      expect(off.blacklistedSet().size).toBe(0);
      expect(off.isBlacklisted('hive.notice')).toBe(false);
      expect(off.snapshot()).toEqual({ observer: null, names: [], source: 'off', updatedAt: null });
      expect(rpc).not.toHaveBeenCalled();
      expect([...(await hiddenOff.getHiddenSet(fakeDb({ hiddenRows: [{ username: 'moderated' }] })))]).toEqual(['moderated']);
    });
    process.env.HIVE_BLACKLIST_OBSERVER = 'hiveio';
  });
});

describe('default schedule', () => {
  test('without HIVE_BLACKLIST_TTL_MS, Hive is read again 5 minutes after the last answer', async () => {
    const saved = process.env.HIVE_BLACKLIST_TTL_MS;
    delete process.env.HIVE_BLACKLIST_TTL_MS;
    try {
      await jest.isolateModulesAsync(async () => {
        expect(require('../utils/config').HIVE_BLACKLIST_TTL_MS).toBe(5 * 60 * 1000);
        const fresh = require('../utils/hiveBlacklist');
        const { hiveRpcCall: rpc } = require('../utils/hive');
        rpc.mockReset();
        rpc.mockResolvedValue(answer('phisher'));
        fresh.start();
        await flush();
        expect(rpc).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(4 * 60 * 1000);
        await flush();
        expect(rpc).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(60 * 1000);
        await flush();
        expect(rpc).toHaveBeenCalledTimes(2);
        fresh._test.reset();
      });
    } finally {
      process.env.HIVE_BLACKLIST_TTL_MS = saved;
    }
  });
});
