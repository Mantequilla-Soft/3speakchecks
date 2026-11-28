/**
 * services/points/commerce.js: the commerce timers are registered with the
 * single-writer gate (agent A's services/points/timers.js) when the shop routes
 * load, and the shop and promote spend completers are there for the writer's
 * spend follower.
 */
process.env.POINTS_ENABLED = 'true';
process.env.MEMBERSHIPS_ENABLED = 'true';

jest.mock('../../services/points/points', () => require('./_fakeCore').points, { virtual: true });
jest.mock('../../services/points/ledger', () => require('./_fakeCore').ledger, { virtual: true });
jest.mock('../../services/points/token', () => require('./_fakeCore').token, { virtual: true });
jest.mock('../../services/points/magi', () => require('./_fakeCore').magi, { virtual: true });
jest.mock('../../services/points/http', () => require('./_fakeCore').http, { virtual: true });
jest.mock('../../services/points/timers', () => require('./_fakeCore').timers, { virtual: true });
jest.mock('../../services/points/awards', () => require('./_fakeCore').awards, { virtual: true });
jest.mock('../../utils/pointsAuth', () => require('./_fakeCore').auth, { virtual: true });

const testDb = require('../helpers/db');
const core = require('./_fakeCore');

const db = testDb.use();

test('the shop routes register the writer timers and the completers', async () => {
  require('../../routes/pointsShop');
  const { COMMERCE_TIMERS } = require('../../services/points/commerce');
  expect(COMMERCE_TIMERS.every((name) => core.state.timers.has(name))).toBe(true);
  expect(core.state.timers.get('points-shop-sweep').intervalMs).toBe(60000);
  expect(core.state.timers.get('points-member-pays').intervalMs).toBe(10000);
  expect(core.state.timers.get('points-member-collect').intervalMs).toBe(60000);
  expect([...core.state.completers.keys()].sort()).toEqual(['promote', 'shop']);

  // Each timer runs its job.
  await db().collection('points-shop-orders').insertOne({ id: 'so-1', user: 'fan', item: 'request', price: 10, ref: 'shop:request:alice', data: { creator: 'alice', state: 'open' }, status: 'held', expiresAt: Date.now() - 1, createdAt: Date.now() - 2 });
  expect(await core.state.timers.get('points-shop-sweep').fn()).toBe(1);
  expect(core.bal('fan')).toBe(10);
  core.state.tokenConfigured = false;
  await expect(core.state.timers.get('points-member-pays').fn()).resolves.toBeUndefined();
  await expect(core.state.timers.get('points-member-collect').fn()).resolves.toBeUndefined();
});
