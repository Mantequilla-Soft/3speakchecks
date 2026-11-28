/**
 * Streak freezes come from the shop (services/points/shopAccount.js calls
 * setStreakFreezes when it loads). A sign-in may come before anything loaded the
 * shop, so services/points/awards.js loads it itself, once.
 */
jest.mock('../../services/points/points', () => require('./fakeCore').points, { virtual: true });
// The shop's module: loading it registers its freezes, like the real one.
jest.mock('../../services/points/shopAccount', () => {
    require('../../services/points/awards').setStreakFreezes(async () => ['2026-11-25']);
    return {};
}, { virtual: true });

const awards = require('../../services/points/awards');

test('a streak read loads the shop once and counts its frozen days', async () => {
    awards.setAwardStore(awards.memoryAwardStore());
    awards.setAwardBanCheck(async () => false);
    awards.setAccountCreatedLookup(async () => null);
    const day = Date.UTC(2026, 10, 24, 12);
    await awards.awardDailyLogin('alice', day);
    await awards.awardDailyLogin('alice', day + 2 * 86400000);
    expect(await awards.loginStreak('alice', day + 2 * 86400000)).toEqual({ run: 3, today: true });
    awards.setAwardStore(null);
    awards.setAwardBanCheck(null);
    awards.setAccountCreatedLookup(null);
});
