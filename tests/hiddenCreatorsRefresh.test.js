/**
 * How fast a newly hidden creator disappears (utils/hiddenCreators.js): the set is
 * reloaded every 30 s, by the background warmer too, with one Mongo read at a time,
 * and a failed read keeps the previous set.
 */
const READ_MS = 50;
const mockDb = { rows: [], reads: 0, fail: false };
jest.mock('../utils/db', () => ({
  getDb: () => ({
    collection: () => ({
      find: () => ({
        toArray: async () => {
          mockDb.reads += 1;
          await new Promise((r) => setTimeout(r, 50));
          if (mockDb.fail) throw new Error('mongo down');
          return mockDb.rows;
        },
      }),
    }),
  }),
}));

let hidden;
let warn;
beforeEach(() => {
  jest.useFakeTimers();
  jest.resetModules();
  delete process.env.HIDDEN_CREATORS_TTL_MS;
  Object.assign(mockDb, { rows: [], reads: 0, fail: false });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  hidden = require('../utils/hiddenCreators');
});
afterEach(() => { warn.mockRestore(); jest.useRealTimers(); });

const ask = async (name) => {
  const p = hidden.isHidden(null, name);
  await jest.advanceTimersByTimeAsync(READ_MS);
  return p;
};

test('a creator hidden after the first read is hidden 30 s later', async () => {
  expect(await ask('Spammer')).toBe(false);
  mockDb.rows = [{ username: 'Spammer' }];
  await jest.advanceTimersByTimeAsync(29 * 1000);
  expect(await ask('spammer')).toBe(false);
  await jest.advanceTimersByTimeAsync(1000);
  expect(await ask('spammer')).toBe(true);
  expect(mockDb.reads).toBe(2);
});

test('the warmer reads on every tick, not every second one', async () => {
  expect(hidden.isHiddenSync('spammer')).toBe(false); // starts it
  await jest.advanceTimersByTimeAsync(READ_MS);
  expect(mockDb.reads).toBe(1);
  mockDb.rows = [{ username: 'spammer' }];
  await jest.advanceTimersByTimeAsync(30 * 1000);
  expect(mockDb.reads).toBe(2);
  expect(hidden.isHiddenSync('spammer')).toBe(true);
});

test('requests that find the set expired together share one read', async () => {
  const all = Promise.all(Array.from({ length: 20 }, () => hidden.getHiddenSet()));
  await jest.advanceTimersByTimeAsync(READ_MS);
  await all;
  expect(mockDb.reads).toBe(1);
});

test('a failed read keeps the previous set, and the next one recovers', async () => {
  mockDb.rows = [{ username: 'spammer' }];
  expect(await ask('spammer')).toBe(true);
  mockDb.fail = true;
  await jest.advanceTimersByTimeAsync(31 * 1000);
  expect(await ask('spammer')).toBe(true);
  mockDb.fail = false;
  mockDb.rows = [];
  expect(await ask('spammer')).toBe(false);
});
