/**
 * What hangouts earned in its rooms, paid on the checker (services/points/live.js):
 * the daily caps, double points, once per pair, privacy of the refs, and
 * idempotent ids (a resent batch pays nothing twice). Agent B's awards and
 * quests modules are mocked: this is the hand-over, not their rules.
 */
// Plain mocks of the real files (a virtual mock of a file that exists could
// lose to the real module when another test file ran first in the worker).
jest.mock('../../services/points/awards', () => ({ awardPoints: jest.fn() }));
jest.mock('../../services/points/quests', () => ({ noteLiveWatch: jest.fn(async () => {}) }));

const { freshPoints, resetAll } = require('./fakes');
const awards = require('../../services/points/awards');
const quests = require('../../services/points/quests');
const { earnLive, setLiveEarnHook } = require('../../services/points/live');
const {
    POINTS_START, WATCH_POINTS_PER_DAY, RAID_POINTS, BATTLE_POINTS, BOOST_POINTS_MAX, setPointsMultiplier,
} = require('../../services/points/points');

const NOW = Date.parse('2026-11-28T12:00:00Z');
let points;
let ledger;

beforeEach(() => {
    ({ points, ledger } = freshPoints({ token: false, accounts: ['alice', 'bob', 'carol', 'dave', 'fan', 'host1', 'host2'] }));
    awards.awardPoints.mockReset();
    quests.noteLiveWatch.mockClear();
    setLiveEarnHook(null);
});
afterAll(resetAll);

const outcomes = (r) => r.map((x) => [x.id, x.outcome, x.amount]);

test('watching and streaming pay base points up to the daily cap, x2 in a double window', async () => {
    setPointsMultiplier((kind, at) => (at >= NOW + 60_000 ? 2 : 1));
    const res = await earnLive([
        { id: 'watch:b1:fan', user: 'fan', kind: 'watch', units: 5, amount: 50, at: NOW },
        { id: 'stream:b1:host1', user: 'host1', kind: 'stream', units: 5, at: NOW },
        { id: 'watch:b2:fan', user: 'fan', kind: 'watch', units: 5, amount: 50, at: NOW + 60_000, ref: 'room-private' },
    ], NOW + 120_000);
    expect(outcomes(res)).toEqual([['watch:b1:fan', 'paid', 50], ['stream:b1:host1', 'paid', 500], ['watch:b2:fan', 'paid', 100]]);
    expect(points.balances.get('fan')).toBe(POINTS_START + 150);
    // No stream on the record, ids claimed.
    expect(ledger.rows.map((r) => [r.id, r.user, r.delta, r.kind, r.ref])).toEqual([
        ['lv:watch:b1:fan', 'fan', 50, 'watch', undefined],
        ['lv:stream:b1:host1', 'host1', 500, 'stream', undefined],
        ['lv:watch:b2:fan', 'fan', 100, 'watch', undefined],
    ]);
    // The live-watching quest gets the minutes in one call each.
    expect(quests.noteLiveWatch.mock.calls).toEqual([[['fan'], NOW, 5], [['fan'], NOW + 60_000, 5]]);

    const big = await earnLive([{ id: 'watch:b3:fan', user: 'fan', kind: 'watch', amount: WATCH_POINTS_PER_DAY, at: NOW }], NOW + 120_000);
    expect(big[0]).toMatchObject({ outcome: 'paid', amount: WATCH_POINTS_PER_DAY - 100 });
    const over = await earnLive([{ id: 'watch:b4:fan', user: 'fan', kind: 'watch', units: 3, at: NOW }], NOW + 120_000);
    expect(over[0]).toMatchObject({ outcome: 'limit', amount: 0 });
    // Past the cap the quest still counts the minutes.
    expect(quests.noteLiveWatch).toHaveBeenLastCalledWith(['fan'], NOW, 3);
});

test('a resent batch pays nothing twice, and does not use up the cap', async () => {
    const row = { id: 'watch:b1:fan', user: 'fan', kind: 'watch', amount: 1000, at: NOW };
    expect((await earnLive([row], NOW))[0].outcome).toBe('paid');
    expect(outcomes(await earnLive([row, row], NOW))).toEqual([['watch:b1:fan', 'already', 0], ['watch:b1:fan', 'already', 0]]);
    expect(points.balances.get('fan')).toBe(POINTS_START + 1000);
    // A race where the claim loses: the allowance goes back.
    jest.spyOn(ledger, 'insertNew').mockResolvedValueOnce([]);
    expect((await earnLive([{ ...row, id: 'watch:b2:fan', amount: 200 }], NOW))[0].outcome).toBe('already');
    expect((await earnLive([{ ...row, id: 'watch:b3:fan', amount: 200 }], NOW))[0]).toMatchObject({ outcome: 'paid', amount: 200 });
});

test('a store that fails: error, nothing claimed, the retry pays', async () => {
    const row = { id: 'raid:b1:host1:host2', user: 'host1', kind: 'raid', amount: 500, ref: 'host2', at: NOW };
    jest.spyOn(points, 'apply').mockRejectedValueOnce(new Error('mongo down'));
    expect((await earnLive([row], NOW))[0].outcome).toBe('error');
    expect(ledger.rows).toEqual([]);
    expect((await earnLive([row], NOW))[0]).toMatchObject({ outcome: 'paid', amount: RAID_POINTS });
    jest.spyOn(ledger, 'insertNew').mockRejectedValueOnce(new Error('mongo down'));
    expect((await earnLive([{ ...row, id: 'chat:b1:fan', user: 'fan', kind: 'chat', amount: 5 }], NOW))[0].outcome).toBe('error');
});

test('raids and battles: the fixed amount, the other side as ref, once an hour per pair', async () => {
    const res = await earnLive([
        { id: 'raid:1', user: 'host1', kind: 'raid', amount: 99999, ref: 'host2', at: NOW },
        { id: 'raid:2', user: 'host2', kind: 'raid', ref: 'host1', at: NOW + 1000 },
        { id: 'battle:1:a', user: 'host1', kind: 'battle', ref: 'host2', at: NOW },
        { id: 'battle:1:b', user: 'host2', kind: 'battle', ref: 'host1', at: NOW },
        { id: 'raid:3', user: 'host1', kind: 'raid', ref: 'host1', at: NOW },
        { id: 'raid:4', user: 'host1', kind: 'raid', at: NOW },
    ], NOW + 2000);
    expect(outcomes(res)).toEqual([
        ['raid:1', 'paid', RAID_POINTS], ['raid:2', 'paid', RAID_POINTS],
        ['battle:1:a', 'paid', BATTLE_POINTS], ['battle:1:b', 'paid', BATTLE_POINTS],
        ['raid:3', 'invalid', 0], ['raid:4', 'invalid', 0],
    ]);
    expect((await earnLive([{ id: 'raid:5', user: 'host1', kind: 'raid', ref: 'host2', at: NOW + 5000 }], NOW + 5000))[0].outcome).toBe('limit');
    expect(ledger.rows.find((r) => r.id === 'lv:raid:1').ref).toBe('host2');
});

test('chat has no stream and a bound per row; boosts in milli-HBD or points', async () => {
    const res = await earnLive([
        { id: 'chat:1', user: 'fan', kind: 'chat', amount: 100000, ref: 'room', at: NOW },
        { id: 'boost:1', user: 'fan', kind: 'boost', units: 2000, ref: 'room1', at: NOW },
        { id: 'boost:2', user: 'fan', kind: 'boost', amount: 99999, ref: 'room1', at: NOW },
        { id: 'boost:3', user: 'fan', kind: 'boost', at: NOW },
        { id: 'chat:2', user: 'fan', kind: 'chat', at: NOW },
        { id: 'chat:3', user: 'fan', kind: 'chat', amount: 0, at: NOW },
    ], NOW);
    expect(outcomes(res)).toEqual([
        ['chat:1', 'paid', 500], ['boost:1', 'paid', 300], ['boost:2', 'paid', BOOST_POINTS_MAX],
        ['boost:3', 'invalid', 0], ['chat:2', 'invalid', 0], ['chat:3', 'invalid', 0],
    ]);
    expect(ledger.rows.find((r) => r.id === 'lv:chat:1').ref).toBeUndefined();
    expect(ledger.rows.find((r) => r.id === 'lv:boost:1').ref).toBe('room1');
});

test('rows that are not valid; a time far off counts as now', async () => {
    const res = await earnLive([
        null, { id: 'x y', user: 'fan', kind: 'watch', amount: 1 }, { id: 'a1', user: 'guest-1', kind: 'watch', amount: 1 },
        { id: 'a2', user: 'fan', kind: 'nope', amount: 1 }, { id: 'a3', user: 'fan', kind: 'watch', amount: -5 },
        { id: 'a4', user: 'fan', kind: 'watch', amount: 10, at: NOW - 30 * 86_400_000 },
    ], NOW);
    expect(res.map((r) => r.outcome)).toEqual(['invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'paid']);
    expect(ledger.rows[0].at).toBe(NOW);
    expect(await earnLive('nope')).toEqual([]);
});

test('award kinds go to the awards module, with ids that hold a +', async () => {
    awards.awardPoints.mockResolvedValueOnce([
        { id: 'collab:2026-11-28:host1+host2:host1', awarded: true, points: 200 },
        { id: 'party:1', awarded: false, reason: 'already' },
        { id: 'peak10:1', awarded: false, reason: 'limit' },
        { id: 'first:host1:stream', awarded: false, reason: 'own' },
        { id: 'clip:1', awarded: false, reason: 'error' },
    ]);
    const res = await earnLive([
        { id: 'collab:2026-11-28:host1+host2:host1', user: 'host1', kind: 'collab', ref: 'room1', at: NOW },
        { id: 'party:1', user: 'host1', kind: 'party' },
        { id: 'peak10:1', user: 'host1', kind: 'peak10', units: 12 },
        { id: 'first:host1:stream', user: 'host1', kind: 'first' },
        { id: 'clip:1', user: 'host1', kind: 'clip' },
    ], NOW);
    expect(res.map((r) => [r.outcome, r.amount])).toEqual([['paid', 200], ['already', 0], ['limit', 0], ['invalid', 0], ['error', 0]]);
    expect(awards.awardPoints).toHaveBeenCalledWith([
        { id: 'collab:2026-11-28:host1+host2:host1', user: 'host1', kind: 'collab', ref: 'room1' },
        { id: 'party:1', user: 'host1', kind: 'party' },
        { id: 'peak10:1', user: 'host1', kind: 'peak10', units: 12 },
        { id: 'first:host1:stream', user: 'host1', kind: 'first' },
        { id: 'clip:1', user: 'host1', kind: 'clip' },
    ], NOW);
    awards.awardPoints.mockRejectedValueOnce(new Error('down'));
    expect((await earnLive([{ id: 'party:2', user: 'host1', kind: 'party' }], NOW))[0].outcome).toBe('error');
    awards.awardPoints.mockResolvedValueOnce([]);
    expect((await earnLive([{ id: 'party:3', user: 'host1', kind: 'party' }], NOW))[0].outcome).toBe('error');
});

test('the earn hook sees every paid live row and never fails it', async () => {
    const seen = [];
    setLiveEarnHook(async (e) => { seen.push(e); throw new Error('hook broke'); });
    const res = await earnLive([{ id: 'stream:1', user: 'host1', kind: 'stream', units: 2, at: NOW }], NOW);
    expect(res[0].outcome).toBe('paid');
    expect(seen).toEqual([{ user: 'host1', kind: 'stream', base: 200, paid: 200, units: 2, ref: undefined, at: NOW }]);
    quests.noteLiveWatch.mockRejectedValueOnce(new Error('quest broke'));
    expect((await earnLive([{ id: 'watch:9', user: 'fan', kind: 'watch', units: 2, at: NOW }], NOW))[0].outcome).toBe('paid');
});
