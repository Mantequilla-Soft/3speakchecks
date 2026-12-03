/**
 * The checker grants a fast shop order takes back when its burn fails on chain
 * (services/pointsShop/*.js `revoke`): only the grant of that spend goes.
 */
const testDb = require('../helpers/db');
const publishSlot = require('../../services/pointsShop/publishSlot');
const storyFreeze = require('../../services/pointsShop/storyFreeze');
const premiereFront = require('../../services/pointsShop/premiereFront');
const GRANT_ITEMS = require('../../services/pointsShop');

const db = testDb.use();

test.each([
    ['publishslot', publishSlot, 'publish_slot_grants', (spendId) => ({ owner: 'fan', kind: 'video', spendId })],
    ['storyfreeze', storyFreeze, 'story_streak_freezes', (spendId) => ({ user: 'fan', day: '2026-12-01', spendId })],
    ['premierefront', premiereFront, 'premiere_front_row', (spendId) => ({ owner: 'alice', permlink: 'p', user: 'fan', spendId })],
])('%s: revoke deletes the grant of that spend only', async (_name, item, coll, row) => {
    await db().collection(coll).insertMany([row('sp-1'), row('sp-2')]);
    await item.revoke(db(), { spendId: 'sp-1', user: 'fan' });
    expect((await db().collection(coll).find({}).toArray()).map((d) => d.spendId)).toEqual(['sp-2']);
    await item.revoke(db(), { spendId: 'sp-1', user: 'fan' });
    expect(await db().collection(coll).countDocuments()).toBe(1);
});

test('the items that changed a video itself have no revoke (they stay)', () => {
    expect(GRANT_ITEMS.get('story48').revoke).toBeUndefined();
    expect(GRANT_ITEMS.get('encode').revoke).toBeUndefined();
    expect(GRANT_ITEMS.get('spotlight').revoke).toBeUndefined();
});
