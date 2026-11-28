/**
 * services/points/memberships.js: what the points side reads about channel
 * memberships, straight from the checker's own collections (the hangouts server
 * asked the checker's /memberships/* routes for the same over HTTP).
 */
process.env.MEMBERSHIPS_ENABLED = 'true';

const testDb = require('../helpers/db');
const M = require('../../services/points/memberships');

const db = testDb.use();
const MONTH = 31 * 86400000;

const settings = (channel, extra = {}) => db().collection('channel-membership-settings').insertOne({
  channel, enabled: true, color: '#AA00ff', badgeName: '  Fan Club  ', shopDiscountPct: 20,
  perks: { emotes: true, chatOnly: true }, offers: [
    { offerId: 7, asset: 'token:vsc1test', intervals: [{ interval: 'monthly', price: 500 }, { interval: 'bad', price: 0 }] },
    { offerId: 'x', asset: 'hbd' },
    { offerId: 8, asset: 'hbd' },
  ],
  ...extra,
});
const member = (channel, user, extra = {}) => db().collection('channel-memberships').insertOne({
  channel, member: user, active: true, since: new Date(Date.now() - 2 * MONTH), paidUntil: new Date(Date.now() + MONTH), ...extra,
});

afterEach(() => { process.env.MEMBERSHIPS_ENABLED = 'true'; });

describe('settings', () => {
  test('active settings with their offers, look and perks; none, disabled or off is null', async () => {
    await settings('alice');
    await db().collection('paid-playlists').insertMany([
      { channel: 'alice', playlistId: 'pl-12345678', offerId: 9, asset: 'token:vsc1test', price: 300 },
      { channel: 'alice', playlistId: 'pl-off', offerId: 10, asset: 'hbd', price: 1, enabled: false },
      { channel: 'alice', playlistId: 'pl-bad', offerId: 11, asset: 'hbd', price: 0 },
    ]);
    const s = await M.activeSettings('@Alice');
    expect(s).toMatchObject({
      channel: 'alice', enabled: true, color: '#aa00ff', badgeName: 'Fan Club', shopDiscountPct: 20,
      offers: [{ offerId: 7, asset: 'token:vsc1test', intervals: [{ interval: 'monthly', price: 500 }] }, { offerId: 8, asset: 'hbd', intervals: [] }],
      paidPlaylists: [{ playlistId: 'pl-12345678', channel: 'alice', offerId: 9, asset: 'token:vsc1test', price: 300 }],
    });
    expect(s.perks).toEqual({ chatOnly: true, earlyAccess: false, polls: false, stories: false, emotes: true, newMemberAlert: false, wall: false });
    expect(await M.activeSettings('nobody')).toBeNull();
    expect(await M.activeSettings('Not An Account')).toBeNull();
    await settings('bob', { enabled: false });
    expect(await M.activeSettings('bob')).toBeNull();
    expect((await M.channelSettings('bob')).enabled).toBe(false);
    process.env.MEMBERSHIPS_ENABLED = 'false';
    expect(await M.activeSettings('alice')).toBeNull();
  });

  test('a discount above 50 is held at 50; a database error reads as none', async () => {
    await settings('alice', { shopDiscountPct: 80, color: 'red' });
    const s = await M.activeSettings('alice');
    expect(s.shopDiscountPct).toBe(50);
    expect(s.color).toBe('');
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    expect(await M.activeSettings('alice')).toBeNull();
  });
});

describe('members', () => {
  test('looks of the active members only, never the channel itself', async () => {
    await settings('alice');
    await member('alice', 'fan');
    await member('alice', 'bob', { active: false });
    const looks = await M.memberLooks('alice', ['fan', 'bob', 'alice', 'BAD NAME', '@fan']);
    expect([...looks.keys()]).toEqual(['fan']);
    expect(looks.get('fan')).toEqual({ color: '#aa00ff', badgeName: 'Fan Club', months: 2 });
    expect(await M.memberLook('alice', 'bob')).toBeNull();
    expect(await M.isMember('alice', 'fan')).toBe(true);
    expect(await M.isMember('alice', null)).toBe(false);
    expect((await M.memberLooks('alice', [])).size).toBe(0);
    expect((await M.memberLooks('b!', ['fan'])).size).toBe(0);
  });

  test('membershipCheck: the full answer, uncached; a non-member is member: false', async () => {
    await settings('alice');
    await member('alice', 'fan');
    expect(await M.membershipCheck('alice', 'fan')).toMatchObject({ member: true, months: 2, color: '#aa00ff', since: expect.any(String), paidUntil: expect.any(String) });
    expect(await M.membershipCheck('alice', 'bob')).toEqual({ color: '', badgeName: '', months: 0, member: false, since: null, paidUntil: null });
    expect(await M.membershipCheck('alice', 'b!')).toBeNull();
    await member('carol', 'fan', { since: '2026-01-01T00:00:00.000Z', paidUntil: null });
    expect(await M.membershipCheck('carol', 'fan')).toMatchObject({ member: true, since: '2026-01-01T00:00:00.000Z', paidUntil: null, badgeName: 'Member' });
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    await expect(M.membershipCheck('alice', 'fan')).rejects.toThrow('no database');
    expect((await M.memberLooks('alice', ['fan'])).size).toBe(0);
  });

  test('the shop discount: members of an active channel with one, never on your own channel', async () => {
    await settings('alice');
    await member('alice', 'fan');
    expect(await M.memberDiscountPct('alice', 'fan')).toBe(20);
    expect(await M.memberDiscountPct('alice', 'bob')).toBe(0);
    expect(await M.memberDiscountPct('alice', 'alice')).toBe(0);
    expect(await M.memberDiscountPct('', 'fan')).toBe(0);
    await settings('bob', { shopDiscountPct: 0 });
    await member('bob', 'fan');
    expect(await M.memberDiscountPct('bob', 'fan')).toBe(0);
    expect(M.discounted(500, 20)).toBe(400);
    expect(M.discounted(999.9, 0)).toBe(999);
    expect(M.discounted(1, 50)).toBe(1);
    expect(M.discounted(100, 90)).toBe(50);
  });

  test('member emotes', async () => {
    await settings('alice');
    await settings('bob', { perks: {} });
    expect(await M.emotesMembersOnly('alice')).toBe(true);
    expect(await M.emotesMembersOnly('bob')).toBe(false);
    expect(await M.emotesMembersOnly('carol')).toBe(false);
  });
});

describe('what is for sale, and what was bought', () => {
  test('a paid playlist of the channel', async () => {
    await settings('alice');
    await db().collection('paid-playlists').insertOne({ channel: 'alice', playlistId: 'pl-12345678', offerId: 9, asset: 'token:vsc1test', price: 300 });
    expect(await M.paidPlaylist('alice', 'pl-12345678')).toMatchObject({ offerId: 9, price: 300, channel: 'alice' });
    expect(await M.paidPlaylist('alice', 'pl-other')).toBeNull();
    expect(await M.paidPlaylist('alice', '')).toBeNull();
    expect(await M.paidPlaylist('alice', null)).toBeNull();
    expect(await M.paidPlaylist('nobody', 'pl-12345678')).toBeNull();
  });

  test('a post sold once, by its Hive permlink or its video id', async () => {
    await db().collection('paid-posts').insertMany([
      { channel: 'alice', author: 'alice', permlink: 'hive-post', videoId: 'vid1', offerId: 12, asset: 'token:vsc1test', price: 250 },
      { channel: 'alice', author: 'alice', permlink: 'off-post', videoId: 'vid2', offerId: 13, asset: 'hbd', price: 1, enabled: false },
      { channel: 'alice', author: 'alice', permlink: 'broken', videoId: 'vid3', offerId: 14, asset: 'hbd', price: -1 },
    ]);
    const want = { author: 'alice', permlink: 'hive-post', videoId: 'vid1', offerId: 12, asset: 'token:vsc1test', price: 250 };
    expect(await M.paidPost('alice', 'hive-post')).toEqual(want);
    expect(await M.paidPost('alice', 'vid1')).toEqual(want);
    expect(await M.paidPost('alice', 'off-post')).toBeNull();
    expect(await M.paidPost('alice', 'broken')).toBeNull();
    expect(await M.paidPost('alice', 'Bad Link')).toBeNull();
    expect(await M.paidPost('alice', undefined)).toBeNull();
  });

  test('purchases of one user from one channel', async () => {
    await db().collection('paid-posts').insertOne({ channel: 'alice', author: 'alice', permlink: 'hive-post', videoId: 'vid1', offerId: 12, asset: 'hbd', price: 1 });
    await db().collection('post-purchases').insertMany([
      { buyer: 'fan', channel: 'alice', videoId: 'vid1', at: new Date() },
      { buyer: 'fan', channel: 'alice', videoId: 'gone', at: new Date() },
      { buyer: 'fan', channel: 'bob', videoId: 'vid9', at: new Date() },
    ]);
    await db().collection('playlist-purchases').insertMany([
      { buyer: 'fan', channel: 'alice', playlistId: 'pl-12345678', at: new Date() },
      { buyer: 'bob', channel: 'alice', playlistId: 'pl-other', at: new Date() },
    ]);
    expect(await M.purchases('fan', 'alice')).toEqual({
      posts: [
        { videoId: 'vid1', author: 'alice', permlink: 'hive-post', channel: 'alice' },
        { videoId: 'gone', author: 'alice', permlink: null, channel: 'alice' },
      ],
      playlists: [{ playlistId: 'pl-12345678', channel: 'alice' }],
    });
    expect(await M.purchases('carol', 'alice')).toEqual({ posts: [], playlists: [] });
    expect(await M.purchases('b!', 'alice')).toEqual({ posts: [], playlists: [] });
  });

  test('the channels with memberships on and their subscription offers, for the collect keeper', async () => {
    await settings('bob');
    await settings('alice', { offers: [{ offerId: 3, asset: 'hbd' }, { offerId: 0, asset: 'hbd' }] });
    await settings('carol', { enabled: false });
    await db().collection('channel-membership-settings').insertOne({ channel: 'Not Valid', enabled: true, offers: [] });
    expect(await M.membershipChannels()).toEqual([
      { channel: 'alice', offers: [{ offerId: 3, asset: 'hbd' }] },
      { channel: 'bob', offers: [{ offerId: 7, asset: 'token:vsc1test' }, { offerId: 8, asset: 'hbd' }] },
    ]);
    process.env.MEMBERSHIPS_ENABLED = 'false';
    expect(await M.membershipChannels()).toEqual([]);
    expect(await M.paidPost('alice', 'x')).toBeNull();
  });
});
