/**
 * The Mongo token store (services/points/token.js) with no database connected:
 * every call falls back to the in-memory store instead of failing, so a
 * checker without Mongo still answers.
 */
const { setTokenStore, tokenStore } = require('../../services/points/token');

beforeEach(() => { setTokenStore(null); });

describe('the token store without a database', () => {
    test('it is the Mongo store, and the airdrop, batches and requests work in memory', async () => {
        const s = tokenStore();
        expect(await s.airdropDone()).toBe(false);
        await s.markAirdropDone({ at: 1 });
        expect(await s.airdropDone()).toBe(true);
        await s.openBatch();
        await s.saveBatch({ id: 'm-1', status: 'sent', rows: [], createdAt: 5 });
        await s.lastBatchAt();
        await s.requestGrant('alice');
        expect(await s.grantRequests()).toContain('alice');
        await s.clearGrantRequests(['alice']);
        expect(await s.grantRequests()).not.toContain('alice');
        await s.requestMint('bob');
        expect(await s.mintRequests()).toContain('bob');
        await s.clearMintRequests(['bob']);
        expect(await s.mintRequests()).not.toContain('bob');
    });

    test('spends, live spends, stakes and polls work in memory', async () => {
        const s = tokenStore();
        const spend = { id: 'sp-1', user: 'alice', amount: 5, purpose: { type: 'shop' }, tx: 'a'.repeat(40), status: 'sent', createdAt: 1, clientId: 'c-1' };
        expect(await s.insertSpend(spend)).toBe(true);
        expect((await s.getSpend('sp-1')).amount).toBe(5);
        expect((await s.spendByClientId('c-1')).id).toBe('sp-1');
        expect((await s.pendingSpends(10)).map((d) => d.id)).toContain('sp-1');
        await s.updateSpend('sp-1', ['sent'], { status: 'ok' });
        expect((await s.getSpend('sp-1')).status).toBe('ok');
        expect(Array.isArray(await s.unfinishedLive(Date.now(), 10))).toBe(true);
        expect(Array.isArray(await s.unsettledStakes(10))).toBe(true);
        await s.settleStakes('poll-1');
        await s.settleSpend('sp-1');
        await s.completeSpend('sp-1', { completedAt: 2 });
        await s.setLivePolls(['poll-1'], 3);
        expect(await s.livePolls()).toBeTruthy();
    });
});
