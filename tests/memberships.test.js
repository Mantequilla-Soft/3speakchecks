/**
 * utils/memberships.js: the months a member is shown, the canonical hash the
 * signed PUTs cover, and asset / settings validation.
 */
const M = require('./../utils/memberships');

const d = (s) => new Date(`${s}Z`);

describe('monthsBetween (whole months, as a person counts them)', () => {
  test.each([
    ['2026-01-15T10:00:00', '2026-01-15T10:00:00', 0],
    ['2026-01-15T10:00:00', '2026-02-15T09:59:59', 0],
    ['2026-01-15T10:00:00', '2026-02-15T10:00:00', 1],
    ['2026-01-15T10:00:00', '2026-12-31T00:00:00', 11],
    ['2026-01-15T10:00:00', '2027-01-15T10:00:00', 12],
    ['2025-11-30T00:00:00', '2026-02-28T00:00:00', 3],    // 30th in February: the month's last day
    ['2026-01-31T00:00:00', '2026-02-27T23:59:59', 0],
    ['2026-01-31T00:00:00', '2026-02-28T00:00:00', 1],
    ['2026-01-31T00:00:00', '2026-03-30T00:00:00', 1],
    ['2026-01-31T00:00:00', '2026-03-31T00:00:00', 2],
  ])('%s -> %s is %i', (since, now, months) => {
    expect(M.monthsBetween(d(since), d(now))).toBe(months);
  });

  test('a since in the future or no since at all is 0', () => {
    expect(M.monthsBetween(d('2027-01-01T00:00:00'), d('2026-01-01T00:00:00'))).toBe(0);
    expect(M.monthsBetween(null, new Date())).toBe(0);
    expect(M.monthsBetween('nonsense', new Date())).toBe(0);
  });
});

describe('canonicalJson / bodyHash', () => {
  test('key order never matters, array order does', () => {
    expect(M.canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe('{"a":{"c":null,"d":[2,1]},"b":1}');
    expect(M.bodyHash({ a: 1, b: 2 })).toBe(M.bodyHash({ b: 2, a: 1 }));
    expect(M.bodyHash({ a: [1, 2] })).not.toBe(M.bodyHash({ a: [2, 1] }));
    expect(M.bodyHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the signed message', () => {
    expect(M.signedMessage('settings', 'alice', 'ab', 123)).toBe('3speak-memberships|settings|alice|ab|123');
  });
});

describe('normalizeAsset', () => {
  test.each([
    ['hive', 'hive'], ['HBD', 'hbd'],
    ['token:vsc1BjSH1ed6mATyc9gCeJSuHW9PERd2x1Bv7p', 'token:vsc1BjSH1ed6mATyc9gCeJSuHW9PERd2x1Bv7p'],
    ['token:', null], ['token:has space', null], ['btc', null], ['', null],
  ])('%s -> %s', (raw, out) => {
    expect(M.normalizeAsset(raw)).toBe(out);
  });
});

describe('normalizeSettings', () => {
  test('fills the defaults', () => {
    expect(M.normalizeSettings({ enabled: false })).toEqual({
      ok: true,
      value: {
        enabled: false, offers: [], color: null, badgeName: 'Member', shopDiscountPct: 0,
        perks: { chatOnly: false, earlyAccess: false, polls: false, stories: false, emotes: false, newMemberAlert: false, wall: false },
      },
    });
  });

  test('drops unknown fields and lowercases the colour', () => {
    const r = M.normalizeSettings({ enabled: true, color: '#AABBCC', admin: true, perks: { wall: true, root: true } });
    expect(r.value).not.toHaveProperty('admin');
    expect(r.value.perks).not.toHaveProperty('root');
    expect(r.value.color).toBe('#aabbcc');
  });

  test.each([
    [null], [[]], [{ enabled: 'yes' }],
    [{ enabled: true, offers: Array.from({ length: 11 }, (_, i) => ({ offerId: i + 1, asset: 'hbd' })) }],
    [{ enabled: true, offers: [{ offerId: 0, asset: 'hbd' }] }],
    [{ enabled: true, offers: [{ offerId: 1, asset: 'hbd', intervals: [{ interval: 'monthly', price: -1 }] }] }],
    [{ enabled: true, offers: [{ offerId: 1, asset: 'hbd', intervals: [{ interval: 'Monthly!', price: 1 }] }] }],
    [{ enabled: true, shopDiscountPct: 2.5 }],
    [{ enabled: true, perks: [] }],
  ])('refuses %j', (raw) => {
    expect(M.normalizeSettings(raw).ok).toBe(false);
  });
});

describe('normalizePaidPlaylist', () => {
  test('valid, enabled by default', () => {
    expect(M.normalizePaidPlaylist({ playlistId: 'playlist-0001', offerId: '7', asset: 'hive', price: '2.5' }))
      .toEqual({ ok: true, value: { playlistId: 'playlist-0001', offerId: 7, asset: 'hive', price: 2.5, enabled: true } });
  });
  test.each([
    [{ playlistId: 'short', offerId: 7, asset: 'hive', price: 1 }],
    [{ playlistId: 'playlist-0001', offerId: 7, asset: 'hive', price: 0 }],
    [{ playlistId: 'playlist-0001', offerId: 7, asset: 'hive', price: 1, enabled: 'no' }],
  ])('refuses %j', (raw) => {
    expect(M.normalizePaidPlaylist(raw).ok).toBe(false);
  });
});

describe('normalizePaidPost', () => {
  test('valid, enabled by default', () => {
    expect(M.normalizePaidPost({ permlink: 'my-post', offerId: 30, asset: 'HBD', price: 1.5 }))
      .toEqual({ ok: true, value: { permlink: 'my-post', offerId: 30, asset: 'hbd', price: 1.5, enabled: true } });
  });
  test.each([
    [{ permlink: 'Bad Permlink', offerId: 1, asset: 'hbd', price: 1 }],
    [{ permlink: 'p', offerId: -1, asset: 'hbd', price: 1 }],
    [{ permlink: 'p', offerId: 1, asset: 'hbd', price: 'x' }],
    [{ permlink: 'p', offerId: 1, asset: 'hbd', price: 1, enabled: 1 }],
    [null],
  ])('refuses %j', (raw) => {
    expect(M.normalizePaidPost(raw).ok).toBe(false);
  });
});
