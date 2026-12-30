/**
 * Points are for Hive accounts only (services/points/accounts.js): somebody
 * warming up (a handle without a Hive account) gets none, from awards or from
 * live streams, and nothing is lost while Hive cannot be read.
 */
const { fakeAccounts, freshPoints } = require('./fakes');
const { MISSING_TTL_MS, hiveAccountCheck, resetKnownAccounts } = require('../../services/points/accounts');
const awards = require('../../services/points/awards');
const { earnLive } = require('../../services/points/live');
const { POINTS_START, pointsBalance, pointsHistory } = require('../../services/points/points');

const NOW = Date.UTC(2026, 11, 30, 12);
let hive;
beforeEach(() => {
    freshPoints({ token: false });
    hive = fakeAccounts(['alice', 'bob']);
    resetKnownAccounts();
    awards.setAwardStore(awards.memoryAwardStore());
    awards.setAwardBanCheck(async () => false);
});
afterAll(() => { awards.setAwardStore(null); awards.setAwardBanCheck(null); });

const first = (user) => ({ id: `first:${user}:podcast`, user, kind: 'first', ref: 'podcast' });
const LIVE = [
    { kind: 'watch', units: 5 }, { kind: 'stream', units: 5 }, { kind: 'chat', amount: 3 },
    { kind: 'raid', ref: 'bob' }, { kind: 'battle', ref: 'bob' }, { kind: 'boost', units: 1000, ref: 'bob/abc' },
];
const live = (user) => LIVE.map((r, i) => ({ id: `${user}-${i}`, user, at: NOW, ...r }));

test('an award: paid to a Hive account, not to a warm-up user', async () => {
    const out = await awards.awardPoints([first('alice'), first('warmie')], NOW);
    expect(out[0]).toMatchObject({ awarded: true, points: 500 });
    expect(out[1]).toEqual({ id: 'first:warmie:podcast', awarded: false, reason: 'account' });
    expect(await pointsBalance('warmie')).toBe(POINTS_START);
    expect(await pointsHistory('warmie', 10)).toEqual([]);
});

test('every kind of live earning: paid to a Hive account, none to a warm-up user', async () => {
    const out = await earnLive([...live('alice'), ...live('warmie')], NOW);
    expect(out.slice(0, LIVE.length).map((r) => r.outcome)).toEqual(LIVE.map(() => 'paid'));
    expect(out.slice(LIVE.length).map((r) => r.outcome)).toEqual(LIVE.map(() => 'invalid'));
    expect(await pointsBalance('alice')).toBeGreaterThan(POINTS_START);
    expect(await pointsBalance('warmie')).toBe(POINTS_START);
});

test('the daily sign-in pays a warm-up user nothing', async () => {
    expect(await awards.awardDailyLogin('warmie', NOW)).toBe(false);
    expect(await pointsBalance('warmie')).toBe(POINTS_START);
});

test('while Hive cannot be read a new name waits (sent again later); a known account still earns', async () => {
    await awards.awardPoints([first('alice')], NOW);
    hive.down = true;
    const row = (user) => ({ id: `w-${user}`, user, kind: 'watch', units: 1, at: NOW });
    expect((await earnLive([row('alice'), row('bob')], NOW)).map((r) => r.outcome)).toEqual(['paid', 'error']);
    expect((await awards.awardPoints([first('bob')], NOW))[0].reason).toBe('error');
    hive.down = false;
    expect((await earnLive([row('bob')], NOW))[0].outcome).toBe('paid');
    expect((await awards.awardPoints([first('bob')], NOW))[0].awarded).toBe(true);
});

test('a warm-up user who gets the Hive account earns from then on', async () => {
    expect((await hiveAccountCheck(['warmie'], NOW))('warmie')).toBe('no');
    hive.accounts.add('warmie');
    expect((await hiveAccountCheck(['warmie'], NOW + 1000))('warmie')).toBe('no'); // still remembered
    expect((await hiveAccountCheck(['warmie'], NOW + MISSING_TTL_MS))('warmie')).toBe('yes');
});
