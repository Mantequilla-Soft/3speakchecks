/**
 * services/points/shopDb.js: the collection calls the points shop makes, in
 * memory (tests, no database) and on MongoDB (the same calls, a real collection).
 */
const testDb = require('../helpers/db');
const { memoryCol, mongoCol } = require('../../services/points/shopDb');

const db = testDb.use();

describe('memoryCol', () => {
  test('filters by value, nested paths and operators, sorts and limits', async () => {
    const c = memoryCol([['id']]);
    await c.insertOne({ id: 'a', user: 'fan', n: 3, data: { room: 'r1' }, at: new Date(1000) });
    await c.insertOne({ id: 'b', user: 'bob', n: 1, data: { room: 'r2' }, at: new Date(2000) });
    await c.insertOne({ id: 'c', user: 'fan', n: 2, tags: ['x', 'y'] });
    expect(await c.insertOne({ id: 'a', user: 'dup', n: 0 })).toBe(false);
    expect((await c.find({ user: 'fan' }, { sort: { n: 1 } })).map((d) => d.id)).toEqual(['c', 'a']);
    expect((await c.find({ 'data.room': 'r2' })).map((d) => d.id)).toEqual(['b']);
    expect((await c.find({ n: { $gte: 2, $lt: 3 } })).map((d) => d.id)).toEqual(['c']);
    expect((await c.find({ n: { $gt: 2, $lte: 3 } })).map((d) => d.id)).toEqual(['a']);
    expect((await c.find({ user: { $in: ['bob'] } })).map((d) => d.id)).toEqual(['b']);
    expect((await c.find({ user: { $nin: ['bob'] }, n: { $ne: 3 } })).map((d) => d.id)).toEqual(['c']);
    expect((await c.find({ tags: 'y' })).map((d) => d.id)).toEqual(['c']);
    expect((await c.find({ tags: { $exists: false } }, { sort: { n: -1 }, limit: 1 })).map((d) => d.id)).toEqual(['a']);
    expect((await c.find({ at: { $gt: new Date(1500) } })).map((d) => d.id)).toEqual(['b']);
    expect((await c.find({}, { sort: { at: 1, n: 1 } })).map((d) => d.id)).toEqual(['c', 'a', 'b']);
    expect(await c.count({ user: 'fan' })).toBe(2);
    await expect(c.find({ n: { $regex: 'x' } })).rejects.toThrow('not supported');
  });

  test('updates with $set, $inc, $unset, $push, $pull; upserts; keeps unique fields unique', async () => {
    const c = memoryCol([['id']]);
    await c.insertOne({ id: 'a', user: 'fan', n: 1, tags: ['x'] });
    const u = await c.update({ id: 'a' }, { $set: { 'data.room': 'r1' }, $inc: { n: 2 }, $push: { tags: 'y' } });
    expect(u).toMatchObject({ n: 3, data: { room: 'r1' }, tags: ['x', 'y'] });
    expect(await c.update({ id: 'a' }, { $pull: { tags: 'x' }, $unset: { 'data.room': '' } })).toMatchObject({ tags: ['y'], data: {} });
    expect(await c.update({ id: 'zz' }, { $set: { n: 1 } })).toBeNull();
    const up = await c.update({ id: 'b', user: 'bob', n: { $gt: 0 } }, { $inc: { n: 5 }, $setOnInsert: { tags: [] } }, { upsert: true });
    expect(up).toEqual({ id: 'b', user: 'bob', n: 5, tags: [] });
    await c.update({ id: 'b' }, { $setOnInsert: { n: 99 } }, { upsert: true });
    expect((await c.findOne({ id: 'b' })).n).toBe(5);
    await expect(c.update({ id: 'b' }, { $set: { id: 'a' } })).rejects.toThrow('duplicate key');
    await expect(c.update({ id: 'c' }, { $set: { id: 'a' } }, { upsert: true })).rejects.toThrow('duplicate key');
    await expect(c.update({ id: 'a' }, { $rename: { n: 'm' } })).rejects.toThrow('not supported');
    expect(await c.deleteOne({ id: 'a' })).toBe(true);
    expect(await c.deleteOne({ id: 'a' })).toBe(false);
    expect(await c.findOne({ id: 'a' })).toBeNull();
    // What it hands out is a copy.
    const got = await c.findOne({ id: 'b' });
    got.n = 0;
    expect((await c.findOne({ id: 'b' })).n).toBe(5);
  });
});

describe('mongoCol', () => {
  test('the same calls on a real collection, with its indexes and no _id handed out', async () => {
    const c = mongoCol('points-test-shopdb', [{ keys: { id: 1 }, unique: true }, { keys: { at: 1 }, expireAfterSeconds: 3600 }]);
    expect(await c.insertOne({ id: 'a', n: 1, at: new Date() })).toBe(true);
    expect(await c.insertOne({ id: 'a', n: 2 })).toBe(false);
    await c.insertOne({ id: 'b', n: 5 });
    expect(await c.findOne({ id: 'a' })).toEqual({ id: 'a', n: 1, at: expect.any(Date) });
    expect(await c.findOne({ id: 'zz' })).toBeNull();
    expect((await c.find({}, { sort: { n: -1 }, limit: 1 })).map((d) => d.id)).toEqual(['b']);
    expect(await c.find({ n: { $gt: 0 } })).toHaveLength(2);
    expect(await c.count({ n: { $gte: 1 } })).toBe(2);
    expect(await c.update({ id: 'a' }, { $inc: { n: 1 } })).toMatchObject({ id: 'a', n: 2 });
    expect(await c.update({ id: 'x' }, { $set: { n: 1 } })).toBeNull();
    expect(await c.update({ id: 'x' }, { $set: { n: 1 } }, { upsert: true })).toEqual({ id: 'x', n: 1 });
    expect(await c.deleteOne({ id: 'x' })).toBe(true);
    expect(await c.deleteOne({ id: 'x' })).toBe(false);
    const idx = await db().collection('points-test-shopdb').indexes();
    expect(idx.find((i) => i.key.id === 1)).toMatchObject({ unique: true });
    expect(idx.find((i) => i.key.at === 1)).toMatchObject({ expireAfterSeconds: 3600 });
    // Any other write error is thrown, not taken for a duplicate.
    const coll = db().collection('points-test-shopdb');
    jest.spyOn(Object.getPrototypeOf(coll), 'insertOne').mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 1 }));
    await expect(c.insertOne({ id: 'c' })).rejects.toThrow('boom');
  });

  test('without a database, a memory collection stands in', async () => {
    const dbModule = require('../../utils/db');
    jest.spyOn(dbModule, 'getDb').mockReturnValue(undefined);
    const c = mongoCol('points-test-offline', [{ keys: { id: 1 }, unique: true }]);
    expect(await c.insertOne({ id: 'a', n: 1 })).toBe(true);
    expect(await c.insertOne({ id: 'a', n: 2 })).toBe(false);
    expect(await c.findOne({ id: 'a' })).toEqual({ id: 'a', n: 1 });
    expect(await c.find({})).toHaveLength(1);
    expect(await c.count({})).toBe(1);
    expect(await c.update({ id: 'a' }, { $set: { n: 3 } })).toMatchObject({ n: 3 });
    expect(await c.deleteOne({ id: 'a' })).toBe(true);
    expect(await db().collection('points-test-offline').countDocuments()).toBe(0);
  });
});
