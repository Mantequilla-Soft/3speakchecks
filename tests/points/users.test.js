/**
 * services/points/users.js: Pro status and the Pro day pass bought with points,
 * on the real embed-users collection.
 */
const testDb = require('../helpers/db');
const U = require('../../services/points/users');

const db = testDb.use();
const HOUR = 3600 * 1000;
const users = () => db().collection('embed-users');

describe('Pro status', () => {
  test('premium, its source and end; a missing row is not Pro', async () => {
    const exp = new Date(Date.now() + HOUR);
    await users().insertOne({ username: 'fan', premium: true, premium_source: 'points', premium_expires_at: exp, testing_started: '2026-01-01T00:00:00.000Z' });
    expect(await U.getPremiumStatus(' FAN ')).toEqual({
      username: 'fan', premium: true, premium_source: 'points', premium_expires_at: exp.toISOString(), testing_started: '2026-01-01T00:00:00.000Z',
    });
    expect(await U.getPremiumStatus('nobody')).toEqual({ username: 'nobody', premium: false, premium_source: null, premium_expires_at: null, testing_started: null });
    expect(await U.isUserPremium('fan')).toBe(true);
    expect(await U.isUserPremium('nobody')).toBe(false);
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    expect(await U.isUserPremium('fan')).toBe(false);
    await expect(U.getPremiumStatus('fan')).rejects.toThrow('no database');
  });

  test('a pass never extends Pro from a subscription or by hand', () => {
    const now = Date.now();
    const later = new Date(now + HOUR).toISOString();
    expect(U.passCannotExtend({ premium: false })).toBe(false);
    expect(U.passCannotExtend({ premium: true, premium_source: null, premium_expires_at: null })).toBe(true);
    expect(U.passCannotExtend({ premium: true, premium_source: 'subs', premium_expires_at: later })).toBe(true);
    expect(U.passCannotExtend({ premium: true, premium_source: 'points', premium_expires_at: later })).toBe(false);
    expect(U.passCannotExtend({ premium: true, premium_source: 'testing', premium_expires_at: later })).toBe(false);
    expect(U.passCannotExtend({ premium: true, premium_source: 'gift', premium_expires_at: later })).toBe(false);
    expect(U.passCannotExtend({ premium: true, premium_source: 'subs', premium_expires_at: new Date(now - HOUR).toISOString() })).toBe(false);
  });
});

describe('isProNow', () => {
  test('premium with no end, or an end still ahead; a pass past its end is not Pro any more', () => {
    const now = Date.now();
    expect(U.isProNow(null)).toBe(false);
    expect(U.isProNow({ premium: false })).toBe(false);
    expect(U.isProNow({ premium: true, premium_expires_at: null })).toBe(true);
    expect(U.isProNow({ premium: true, premium_expires_at: new Date(now + HOUR).toISOString() }, now)).toBe(true);
    expect(U.isProNow({ premium: true, premium_expires_at: new Date(now - HOUR).toISOString() }, now)).toBe(false);
    expect(U.isProNow({ premium: true, premium_expires_at: 'not a date' }, now)).toBe(true);
  });
});

describe('grantProPass', () => {
  test('a new row, or a day from the end of a pass still running', async () => {
    const now = new Date('2026-11-28T12:00:00Z');
    const first = await U.grantProPass('fan', 24, now);
    expect(first).toEqual({ ok: true, expiresAt: '2026-11-29T12:00:00.000Z' });
    expect(await users().findOne({ username: 'fan' }, { projection: { _id: 0 } })).toMatchObject({
      username: 'fan', banned: false, premium: true, premium_source: 'points', premium_expires_at: new Date('2026-11-29T12:00:00Z'),
    });
    expect(await U.grantProPass('fan', 24, now)).toEqual({ ok: true, expiresAt: '2026-11-30T12:00:00.000Z' });
  });

  test('a pass adds to a gifted Pro day still running, and the row becomes a points pass', async () => {
    const now = new Date('2026-11-28T12:00:00Z');
    await users().insertOne({ username: 'lucky', premium: true, premium_source: 'gift', premium_expires_at: new Date('2026-11-28T20:00:00Z'), premium_gift_from: 'giver' });
    expect(await U.grantProPass('lucky', 24, now)).toEqual({ ok: true, expiresAt: '2026-11-29T20:00:00.000Z' });
    const row = await users().findOne({ username: 'lucky' });
    expect(row).toMatchObject({ premium: true, premium_source: 'points' });
    expect(row).not.toHaveProperty('premium_gift_from');
  });

  test('an existing row that is not Pro is switched on', async () => {
    await users().insertOne({ username: 'bob', premium: false });
    const res = await U.grantProPass('bob', 24);
    expect(res.ok).toBe(true);
    expect((await users().findOne({ username: 'bob' })).premium_source).toBe('points');
  });

  test('Pro from a subscription is left alone, also when it races in', async () => {
    await users().insertOne({ username: 'carol', premium: true, premium_source: 'subs' });
    expect(await U.grantProPass('carol', 24)).toEqual({ ok: false, reason: 'already_premium' });
    // Read as a pass, but the row became a subscription before the write: the filter does not match.
    await users().insertOne({ username: 'dave', premium: true, premium_source: 'points', premium_expires_at: new Date(Date.now() + HOUR) });
    jest.spyOn(Object.getPrototypeOf(users()), 'updateOne').mockResolvedValueOnce({ matchedCount: 0 });
    expect(await U.grantProPass('dave', 24)).toEqual({ ok: false, reason: 'already_premium' });
  });

  test('a duplicate key is "already Pro"; any other error is "unavailable"', async () => {
    const coll = users();
    const proto = Object.getPrototypeOf(coll);
    jest.spyOn(proto, 'insertOne').mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    expect(await U.grantProPass('erin', 24)).toEqual({ ok: false, reason: 'already_premium' });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(proto, 'insertOne').mockRejectedValueOnce(new Error('down'));
    expect(await U.grantProPass('erin', 24)).toEqual({ ok: false, reason: 'unavailable' });
  });
});
