/**
 * 3Speak Points as the 3SP token (services/points/token.js), ported from the
 * hangouts tests (test/lib/pointsToken.test.ts): the mint queue, spends that
 * burn first, prediction stakes, plus the checker's additions (token-off
 * spends with a spend doc, refunds by id, live spends hangouts completes, the
 * running-polls report). Magi and Hive are fakes (tests/points/fakes.js).
 */
process.env.POINTS_SPEND_WAIT_MS = '0';
process.env.POINTS_FAST_HIVE_WAIT_MS = '0';
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';
process.env.POINTS_MINTER_POSTING_KEY = 'minter-key';
process.env.POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';

const testDb = require('../helpers/db');
const { freshPoints, resetAll } = require('./fakes');
const { POINTS_START, expirePoints, pointsDetails } = require('../../services/points/points');
const { newRow } = require('../../services/points/ledger');
const T = require('../../services/points/token');

const {
    PointsSpendError, buildMintBatch, mintBatchId, mintTick, refundOrphanStakes, registerSpendCompleter, resetPointsToken,
    setStakeLiveCheck, setTokenEnabled, settlePrediction, spendOnChain, spendTick, tokenLive, spendNow, refundSpend,
    completeLiveSpend, refundUnfinishedLive, setLivePolls, tokenInfo, burnOp, spendStatus, checkSpend, startPointsToken,
    registerSpendUndo, checkFast,
} = T;
const { contractCallOp } = require('../../services/points/magi');

// POINTS_MINT_INTERVAL_MIN's default: once a day.
const INTERVAL = 1440 * 60_000;
let magi;
let points;
let ledger;
let token;
let support;
let hive;

beforeEach(() => {
    ({ magi, points, ledger, token, support, hive } = freshPoints());
    process.env.POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';
    process.env.POINTS_MINTER_POSTING_KEY = 'minter-key';
});
afterAll(resetAll);

const earn = async (user, delta, kind = 'watch', at = Date.now()) => {
    await points.apply(new Map([[user, delta]]));
    await ledger.insert([newRow(user, delta, kind, at)]);
};

describe('on or off', () => {
    test('is live only once configured and the airdrop is done', async () => {
        token.airdrop = false;
        resetPointsToken();
        expect(await tokenLive()).toBe(false);
        setTokenEnabled(false);
        token.airdrop = true;
        expect(await tokenLive()).toBe(false);
        setTokenEnabled(true);
        expect(await tokenLive()).toBe(true);
        setTokenEnabled(null);
        expect(await tokenLive()).toBe(true); // from POINTS_TOKEN_CONTRACT
        expect(tokenInfo()).toEqual({ contract: 'vsc1test', netId: 'vsc-mainnet', symbol: '3SP' });
    });

    test('no expiry while the token is configured', async () => {
        await points.apply(new Map([['alice', 500]]));
        const later = Date.now() + 400 * 24 * 3600 * 1000;
        expect(await expirePoints(later)).toBe(0);
        expect(await points.get('alice')).toBe(POINTS_START + 500);
        expect((await pointsDetails('alice')).expiresAt).toBeNull();
    });
});

describe('minting', () => {
    test('one row per account, its welcome grant first, a content id; the rows are claimed', async () => {
        await earn('alice', 10);
        await earn('alice', 5, 'chat');
        await earn('bob', 100, 'stream');
        magi.grants.add('hive:bob');
        await mintTick();
        expect(magi.calls).toHaveLength(1);
        const { payload } = magi.calls[0];
        expect(payload.to).toEqual([
            ['hive:alice', String(POINTS_START), 'g'],
            ['hive:alice', '15', 'e'],
            ['hive:bob', '100', 's'],
        ]);
        expect(payload.id).toBe(mintBatchId(payload.to, ledger.rows.map((r) => r.id)));
        expect(ledger.rows.every((r) => r.mint === payload.id)).toBe(true);
        // The batch names its accounts (the GDPR export finds them).
        expect([...token.batches.values()][0].users).toEqual(['alice', 'bob']);
        await mintTick();
        expect([...token.batches.values()][0].status).toBe('ok');
        expect(magi.balances.get('hive:alice')).toBe(POINTS_START + 15);
        expect(magi.balances.get('hive:bob')).toBe(100);
    });

    test('never mints to an account that does not exist on Hive', async () => {
        await earn('ghostuser1', 10);
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        await mintTick();
        expect(magi.calls[0].payload.to).toEqual([['hive:alice', '10', 'w']]);
        expect(ledger.rows.find((r) => r.user === 'ghostuser1').mint).toBe('skip:account');
    });

    test('waits for the airdrop, and builds only every POINTS_MINT_INTERVAL_MIN', async () => {
        token.airdrop = false;
        resetPointsToken();
        await earn('alice', 10);
        await mintTick();
        expect(magi.calls).toHaveLength(0);
        token.airdrop = true;
        resetPointsToken();
        const t0 = Date.now();
        await mintTick(t0);
        await mintTick(t0 + 1000);
        await earn('bob', 10);
        await mintTick(t0 + 2000);
        expect(magi.calls).toHaveLength(1);
        await mintTick(t0 + INTERVAL + 3000);
        expect(magi.calls).toHaveLength(2);
    });

    test('a restart does not mint at once: the day counts from the newest batch', async () => {
        const t0 = Date.now();
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        await mintTick(t0);
        await mintTick(t0 + 1000);
        expect(magi.calls).toHaveLength(1);
        expect([...token.batches.values()][0].status).toBe('ok');
        // The process restarts an hour later (a deploy): nothing is minted.
        resetPointsToken();
        await earn('bob', 10);
        magi.grants.add('hive:bob');
        await mintTick(t0 + 60 * 60_000);
        expect(magi.calls).toHaveLength(1);
        // A day after that batch it mints as usual.
        await mintTick(t0 + INTERVAL);
        expect(magi.calls).toHaveLength(2);
        expect(magi.calls[1].payload.to).toEqual([['hive:bob', '10', 'w']]);
    });

    test('after a restart a spend that waits for a mint still gets one within two minutes', async () => {
        const t0 = Date.now();
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        await mintTick(t0);
        resetPointsToken();
        await earn('bob', 10);
        magi.grants.add('hive:bob');
        await token.requestMint('bob');
        await mintTick(t0 + 60_000);
        expect(magi.calls).toHaveLength(1);
        await mintTick(t0 + 2 * 60_000);
        expect(magi.calls).toHaveLength(2);
    });

    test('a store that cannot say when it last minted: mints as before', async () => {
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        jest.spyOn(token, 'lastBatchAt').mockRejectedValueOnce(new Error('db down'));
        await mintTick();
        expect(magi.calls).toHaveLength(1);
    });

    test('an aborted batch releases its rows; the rebuild knows the grant was given', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        jest.spyOn(magi.api, 'read')
            .mockImplementationOnce(async () => [{ ok: true, ret: { perBatch: '50000', perDay: '250000', mintedToday: '0' } }])
            .mockImplementationOnce(async () => [{ ok: true, ret: { granted: false } }]);
        await mintTick();
        await mintTick();
        const [first] = token.batches.values();
        expect(first.status).toBe('failed');
        expect(ledger.rows[0].mint ?? null).toBeNull();
        await mintTick(Date.now() + INTERVAL + 1);
        expect(magi.calls.at(-1).payload.to).toEqual([['hive:alice', '10', 'w']]);
    });

    test('no answer for 10 minutes: the same id again; "already used" means it landed', async () => {
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        magi.state.auto = false;
        const t0 = Date.now();
        await mintTick(t0);
        await mintTick(t0 + 5 * 60_000);
        expect(magi.calls).toHaveLength(1);
        await mintTick(t0 + 11 * 60_000);
        expect(magi.calls).toHaveLength(2);
        expect(magi.calls[1].payload.id).toBe(magi.calls[0].payload.id);
        magi.txs.set(magi.calls[1].tx, { status: 'failed', error: 'Batch id already used' });
        await mintTick(t0 + 12 * 60_000);
        expect([...token.batches.values()][0].status).toBe('ok');
    });

    test('a crash after saving a batch but before claiming its rows never mints them twice', async () => {
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        const b = await buildMintBatch({ room: 50_000 });
        await token.saveBatch(b);
        expect(ledger.rows[0].mint ?? null).toBeNull();
        await mintTick();
        expect(ledger.rows[0].mint).toBe(b.id);
        await mintTick();
        await mintTick(Date.now() + INTERVAL + 1);
        expect(magi.calls.filter((c) => c.action === 'mintBatch')).toHaveLength(1);
        expect(magi.balances.get('hive:alice')).toBe(10);
    });

    test('a broadcast that fails is tried again with the same id; no key, nothing sent', async () => {
        await earn('alice', 10);
        magi.grants.add('hive:alice');
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(magi.api, 'call').mockRejectedValueOnce(new Error('node down'));
        await mintTick();
        expect([...token.batches.values()][0]).toMatchObject({ status: 'new', tries: 1 });
        await mintTick();
        expect(magi.calls).toHaveLength(1);
        process.env.POINTS_MINTER_POSTING_KEY = '';
        await earn('bob', 10);
        await mintTick(Date.now() + 3 * INTERVAL);
        expect(magi.calls).toHaveLength(1);
    });

    test('stays under the per-batch cap and what is left of the day', async () => {
        for (const u of ['alice', 'bob', 'carol']) { magi.grants.add(`hive:${u}`); await earn(u, 400); }
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const b = await buildMintBatch({ room: 900 });
        expect(b.rows.map((r) => r[0])).toEqual(['hive:alice', 'hive:bob']);
        expect(b.total).toBe(800);
        expect(await buildMintBatch({ room: 100 })).toBeNull();
        magi.state.mintedToday = 250_000;
        await mintTick();
        expect(magi.calls).toHaveLength(0);
    });

    test('a mint request (a spend that needed unminted points) mints within 2 minutes, then is cleared', async () => {
        magi.grants.add('hive:alice');
        magi.grants.add('hive:bob');
        const t0 = Date.now();
        await earn('alice', 10);
        await mintTick(t0);
        await mintTick(t0 + 1000);
        expect(magi.calls).toHaveLength(1);
        await earn('alice', 40, 'tag');
        await earn('bob', 7, 'chat');
        // No request: the next regular mint is a day away.
        await mintTick(t0 + 10 * 60_000);
        expect(magi.calls).toHaveLength(1);
        await token.requestMint('alice');
        await mintTick(t0 + 11 * 60_000);
        expect(magi.calls).toHaveLength(2);
        // Everyone's pending earnings ride along in that batch, not only alice's.
        expect(magi.calls[1].payload.to).toEqual([['hive:alice', '40', 'tg'], ['hive:bob', '7', 'c']]);
        expect(await token.mintRequests()).toEqual([]);
        // A request with nothing left to mint is cleared without a batch.
        await mintTick(t0 + 12 * 60_000);
        await token.requestMint('alice');
        await mintTick(t0 + 14 * 60_000);
        expect(magi.calls).toHaveLength(2);
        expect(await token.mintRequests()).toEqual([]);
    });

    test('a grant request with no earnings gets its own row', async () => {
        await token.requestGrant('carol');
        const b = await buildMintBatch({ room: 50_000 });
        expect(b.rows).toEqual([['hive:carol', String(POINTS_START), 'g']]);
        expect(await (async () => { await token.clearGrantRequests(['carol']); return buildMintBatch({ room: 50_000 }); })()).toBeNull();
    });
});

describe('spending: burn first, then grant', () => {
    const purpose = { type: 'boost', room: 'r1', message: 'hi', recipient: 'host', minUsd: 0 };
    let completed;
    beforeEach(() => {
        completed = [];
        registerSpendCompleter('boost', async (s) => { completed.push(s.amount); return { boosted: s.amount }; });
    });

    test('the server signs the burn as the user; Mongo and the ledger follow', async () => {
        magi.balances.set('hive:alice', 5000);
        await points.apply(new Map([['alice', 4000]]));
        const res = await spendOnChain('alice', 2500, purpose, { waitMs: 0 });
        expect(res.state).toBe('done');
        expect(magi.calls[0]).toMatchObject({ user: 'alice', action: 'burn', payload: { amount: '2500' } });
        expect(magi.balances.get('hive:alice')).toBe(2500);
        expect(await points.get('alice')).toBe(POINTS_START + 4000 - 2500);
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: -2500, kind: 'spend', mint: 'burn' });
        expect(completed).toEqual([2500]);
        expect(res.result).toEqual({ boosted: 2500 });
        expect(await spendStatus('Alice', res.spend.id)).toMatchObject({ status: 'ok' });
        expect(await spendStatus('bob', res.spend.id)).toBeNull();
    });

    test('too few on chain: nothing broadcast; says what is on the way and asks for the grant', async () => {
        await earn('alice', 300);
        const err = await spendOnChain('alice', 2500, purpose).catch((e) => e);
        expect(err).toBeInstanceOf(PointsSpendError);
        expect(err.code).toBe('insufficient');
        expect(err.extra).toEqual({ onChain: 0, unminted: 300 + POINTS_START });
        expect(err.message).toMatch(/arrive in a minute or two/);
        expect(magi.calls).toHaveLength(0);
        expect(await token.grantRequests()).toEqual(['alice']);
        // Its unminted earnings are asked for at once too.
        expect(await token.mintRequests()).toEqual(['alice']);
    });

    test('enough on chain: no mint request', async () => {
        magi.balances.set('hive:alice', 5000);
        magi.grants.add('hive:alice');
        await earn('alice', 300);
        await spendOnChain('alice', 2500, purpose, { waitMs: 0 });
        expect(await token.mintRequests()).toEqual([]);
    });

    test('Magi unreachable: 503', async () => {
        magi.state.down = true;
        await expect(spendOnChain('alice', 10, purpose)).rejects.toMatchObject({ status: 503, code: 'unavailable' });
        magi.state.down = false;
        magi.balances.set('hive:alice', 5000);
        jest.spyOn(magi.api, 'call').mockRejectedValueOnce(new Error('node down'));
        await expect(spendOnChain('alice', 10, purpose)).rejects.toMatchObject({ status: 503 });
    });

    test('a 503 says in the log why: the stage and the error message, never a key', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const lines = () => warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('not done'));
        try {
            magi.state.down = true;
            await expect(spendOnChain('alice', 10, purpose)).rejects.toMatchObject({ status: 503 });
            expect(lines()[0]).toMatch(/^\[Points\] spend by @alice \(boost, 10\) not done at the Magi balance: \S/);
            magi.state.down = false;

            magi.balances.set('hive:alice', 5000);
            const wifShaped = `5K${'a'.repeat(49)}`;
            jest.spyOn(magi.api, 'call').mockRejectedValueOnce(new Error(`could not sign with ${wifShaped}:  node\n down`));
            await expect(spendOnChain('alice', 10, purpose)).rejects.toMatchObject({ status: 503 });
            expect(lines()[1]).toBe('[Points] spend by @alice (boost, 10) not done at the broadcast: could not sign with <key>: node down');
            expect(warn.mock.calls.flat().join(' ')).not.toContain(wifShaped);
        } finally {
            magi.state.down = false;
            warn.mockRestore();
        }
    });

    test('no posting authority (or no signer key): a 428 with the op for the wallet', async () => {
        magi.balances.set('hive:alice', 5000);
        magi.state.missingAuthority = true;
        const err = await spendOnChain('alice', 2500, purpose).catch((e) => e);
        expect(err.status).toBe(428);
        const [type, op] = err.extra.op;
        expect(type).toBe('custom_json');
        expect(op.id).toBe('vsc.call');
        expect(op.required_posting_auths).toEqual(['alice']);
        expect(JSON.parse(op.json)).toMatchObject({ caller: 'hive:alice', contract_id: 'vsc1test', action: 'burn', payload: '{"amount":"2500"}' });
        expect(burnOp('alice', 2500).json).toBe(op.json);
        magi.state.missingAuthority = false;
        process.env.POINTS_SPEND_SIGNER_POSTING_KEY = '';
        expect((await spendOnChain('alice', 2500, purpose).catch((e) => e)).status).toBe(428);
    });

    test('a burn the wallet signed: must be exactly this spend, and pays once', async () => {
        magi.balances.set('hive:alice', 5000);
        const tx = 'ab'.repeat(20);
        magi.apply(tx, 'alice', 'burn', { amount: '2500' });
        await expect(spendOnChain('alice', 2500, purpose, { burnTx: 'nope' })).rejects.toMatchObject({ code: 'invalid' });
        await expect(spendOnChain('alice', 2600, purpose, { burnTx: tx })).rejects.toMatchObject({ code: 'invalid' });
        await expect(spendOnChain('bob', 2500, purpose, { burnTx: tx })).rejects.toMatchObject({ code: 'invalid' });
        const ok = await spendOnChain('alice', 2500, purpose, { burnTx: tx, waitMs: 0 });
        expect(ok.state).toBe('done');
        expect(ok.spend.signedBy).toBe('user');
        await expect(spendOnChain('alice', 2500, purpose, { burnTx: tx })).rejects.toMatchObject({ code: 'used', status: 409 });
        expect(completed).toEqual([2500]);
    });

    test('the contract aborts: nothing granted', async () => {
        jest.spyOn(magi.api, 'read').mockResolvedValueOnce([{ ok: true, ret: { balance: '9000' } }]);
        magi.balances.set('hive:alice', 100);
        await expect(spendOnChain('alice', 2500, purpose, { waitMs: 0 })).rejects.toMatchObject({ code: 'insufficient' });
        expect(completed).toEqual([]);
        expect([...token.spends.values()][0].status).toBe('failed');
        // Another failure reason says what the contract said.
        jest.spyOn(magi.api, 'tx').mockResolvedValueOnce({ status: 'failed', error: 'Paused' });
        magi.balances.set('hive:alice', 5000);
        await expect(spendOnChain('alice', 2500, purpose, { waitMs: 0 })).rejects.toMatchObject({ code: 'failed', message: 'Paused' });
    });

    test('a confirmed call that is not this spend fails it', async () => {
        magi.balances.set('hive:alice', 5000);
        magi.state.auto = false;
        const res = await spendOnChain('alice', 100, purpose, { waitMs: 0 });
        magi.txs.set(res.spend.tx, { status: 'ok', caller: 'hive:alice', contract: 'vsc1test', action: 'burn', payload: '{"amount":"1"}' });
        expect(await checkSpend(res.spend)).toBe('failed');
        expect(await checkSpend(res.spend)).toBe('failed'); // settled once
    });

    test('slow to confirm: pending now, finished by the follower later; an hour without an answer is unknown', async () => {
        magi.balances.set('hive:alice', 5000);
        magi.state.auto = false;
        const res = await spendOnChain('alice', 2500, purpose, { waitMs: 0 });
        expect(res.state).toBe('pending');
        expect(completed).toEqual([]);
        const { tx, user, action, payload } = magi.calls[0];
        magi.apply(tx, user, action, payload);
        await spendTick();
        expect(completed).toEqual([2500]);
        expect((await token.getSpend(res.spend.id)).status).toBe('ok');
        const lost = await spendOnChain('alice', 100, purpose, { waitMs: 0 });
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        await spendTick(Date.now() + 2 * 60 * 60_000);
        expect((await token.getSpend(lost.spend.id)).status).toBe('unknown');
    });

    test('paid but it cannot happen any more: refunded, minted with the next batch', async () => {
        magi.balances.set('hive:alice', 5000);
        registerSpendCompleter('boost', async () => { throw new Error('The stream ended.'); });
        await points.apply(new Map([['alice', 4000]]));
        await expect(spendOnChain('alice', 2500, purpose, { waitMs: 0 })).rejects.toMatchObject({ status: 409 });
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: 2500, kind: 'refund' });
        expect(ledger.rows.at(-1).mint ?? null).toBeNull();
    });
});

describe('fast spends: granted once the burn is out, followed until Magi agrees', () => {
    const purpose = { type: 'shop', room: 'shop:x', item: 'x', order: 'o1' };
    let completed;
    let undone;
    let completerFails;
    beforeEach(() => {
        completed = [];
        undone = [];
        completerFails = false;
        registerSpendCompleter('shop', async (s) => {
            if (completerFails) throw new Error('Sold out.');
            completed.push(s.id);
            return { order: s.purpose.order };
        });
        registerSpendUndo('shop', async (s, why) => { undone.push([s.id, why]); });
        magi.balances.set('hive:alice', 5000);
        magi.state.auto = false;
    });
    const fastSpend = (amount = 2000, opts = {}) => spendOnChain('alice', amount, purpose, { waitMs: 0, fast: true, ...opts });
    const confirm = (n = 0) => { const { tx, user, action, payload } = magi.calls[n]; magi.apply(tx, user, action, payload); };
    const spendOf = (id) => token.getSpend(id);

    test('server-signed: done at once, Mongo, ledger and the completer before Magi answers', async () => {
        await points.apply(new Map([['alice', 4000]]));
        const res = await fastSpend();
        expect(res.state).toBe('done');
        expect(res.result).toEqual({ order: 'o1' });
        expect(completed).toEqual([res.spend.id]);
        expect(res.spend).toMatchObject({ status: 'ok', fast: true, chain: 'sent', signedBy: 'server', tx: magi.calls[0].tx });
        expect(await points.get('alice')).toBe(POINTS_START + 4000 - 2000);
        expect(res.balance).toBe(POINTS_START + 4000 - 2000);
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: -2000, kind: 'spend', mint: 'burn' });
        // Magi confirms: only the chain side moves; nothing runs twice.
        confirm();
        await spendTick();
        expect((await spendOf(res.spend.id)).chain).toBe('ok');
        expect(completed).toHaveLength(1);
        expect(await points.get('alice')).toBe(POINTS_START + 4000 - 2000);
        expect(magi.balances.get('hive:alice')).toBe(3000);
        await spendTick();
        expect(undone).toEqual([]);
    });

    test('the chain balance has to cover every spend still on its way: a second one too many is refused unsent', async () => {
        await fastSpend(3000);
        const err = await fastSpend(3000).catch((e) => e);
        expect(err).toBeInstanceOf(PointsSpendError);
        expect(err.code).toBe('insufficient');
        expect(err.extra.onChain).toBe(2000);
        expect(magi.calls).toHaveLength(1);
        const refused = [...token.spends.values()].find((d) => d.status === 'failed');
        expect(refused).toMatchObject({ amount: 3000, tx: expect.stringMatching(/^reserve:/) });
        // Once the first is confirmed on chain, the rest is free again.
        confirm();
        await spendTick();
        expect((await fastSpend(2000)).state).toBe('done');
    });

    test('two at once cannot both count on the same points (the reservation comes before the broadcast)', async () => {
        const results = await Promise.allSettled([fastSpend(3000), fastSpend(3000), fastSpend(3000)]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'insufficient')).toBe(true);
        expect(magi.calls).toHaveLength(1);
    });

    test('the old path counts the spends on their way too', async () => {
        await spendOnChain('alice', 3000, purpose, { waitMs: 0 });
        await expect(spendOnChain('alice', 3000, purpose, { waitMs: 0 })).rejects.toMatchObject({ code: 'insufficient' });
    });

    test('a reservation whose broadcast never came stops counting and is failed by the follower', async () => {
        jest.spyOn(magi.api, 'call').mockRejectedValueOnce(new Error('node down'));
        await expect(fastSpend(3000)).rejects.toMatchObject({ status: 503 });
        expect([...token.spends.values()][0]).toMatchObject({ status: 'failed', error: 'not sent' });
        await token.insertSpend({ id: 'sp-stale', user: 'alice', amount: 4000, purpose, tx: 'reserve:sp-stale', signedBy: 'server', status: 'reserved', createdAt: Date.now() - 3 * 60_000 });
        expect((await fastSpend(3000)).state).toBe('done');
        await spendTick();
        expect((await spendOf('sp-stale')).status).toBe('failed');
    });

    test('the burn fails on chain after all: reversed once, points back without a mint, the undo runs', async () => {
        await points.apply(new Map([['alice', 4000]]));
        const res = await fastSpend();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        magi.txs.set(res.spend.tx, { status: 'failed', error: 'Insufficient balance' });
        await spendTick();
        const s = await spendOf(res.spend.id);
        expect(s).toMatchObject({ status: 'reversed', chain: 'failed', chainError: 'Insufficient balance' });
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: 2000, kind: 'refund', mint: `void:${res.spend.id}` });
        expect(await ledger.unminted(10)).toEqual([]);
        expect(undone).toEqual([[res.spend.id, 'Insufficient balance']]);
        await spendTick();
        expect(await checkFast(res.spend)).toBe('done');
        expect(undone).toHaveLength(1);
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
    });

    test('a confirmed call that is not this spend, or no answer for an hour: reversed', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const wrong = await fastSpend(100);
        magi.txs.set(wrong.spend.tx, { status: 'ok', caller: 'hive:alice', contract: 'vsc1test', action: 'burn', payload: '{"amount":"1"}' });
        expect(await checkFast(wrong.spend)).toBe('reversed');
        const lost = await fastSpend(100);
        expect(await checkFast(lost.spend)).toBe('pending');
        await spendTick(Date.now() + 2 * 60 * 60_000);
        expect(await spendOf(lost.spend.id)).toMatchObject({ status: 'reversed', chain: 'failed', chainError: 'Unconfirmed after an hour.' });
        expect(undone.map(([id]) => id)).toEqual([wrong.spend.id, lost.spend.id]);
    });

    test('exactly once: two followers at the same time settle it once', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        await points.apply(new Map([['alice', 4000]]));
        const res = await fastSpend();
        magi.txs.set(res.spend.tx, { status: 'failed', error: 'Paused' });
        const states = await Promise.all([checkFast(res.spend), checkFast(res.spend), checkFast(res.spend)]);
        expect(states.filter((x) => x === 'reversed')).toHaveLength(1);
        expect(undone).toHaveLength(1);
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
        const ok = await fastSpend();
        confirm(1);
        const twice = await Promise.all([checkFast(ok.spend), checkFast(ok.spend)]);
        expect(twice.sort()).toEqual(['confirmed', 'done']);
    });

    test('a transfer: both sides move at once; reversed, both move back and the support goes', async () => {
        require('../../services/points/transfer');
        const tPurpose = { type: 'transfer', room: 'bob', to: 'bob' };
        await points.apply(new Map([['alice', 4000]]));
        const res = await spendOnChain('alice', 700, tPurpose, { waitMs: 0, fast: true });
        expect(res.state).toBe('done');
        expect(magi.calls[0]).toMatchObject({ action: 'transfer', payload: { to: 'hive:bob', amount: '700' } });
        expect(await points.get('bob')).toBe(POINTS_START + 700);
        expect(support).toEqual([['alice', 'bob', 700]]);
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        magi.txs.set(res.spend.tx, { status: 'failed', error: 'Insufficient balance' });
        await spendTick();
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
        expect(await points.get('bob')).toBe(POINTS_START);
        expect(ledger.rows.slice(-2).map((r) => [r.user, r.delta, r.kind, r.mint])).toEqual([
            ['alice', 700, 'transfer', `void:${res.spend.id}`], ['bob', -700, 'transfer', `void:${res.spend.id}`],
        ]);
        expect(support).toEqual([['alice', 'bob', 700], ['alice', 'bob', -700]]);
    });

    test('a completer that throws at once: refunded with a held row, minted only once the burn is confirmed', async () => {
        await points.apply(new Map([['alice', 4000]]));
        completerFails = true;
        await expect(fastSpend()).rejects.toMatchObject({ status: 409, message: 'Sold out. Your points are back.' });
        const [s] = [...token.spends.values()];
        expect(s).toMatchObject({ status: 'refunded', chain: 'sent' });
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
        expect(ledger.rows.at(-1)).toMatchObject({ id: `rf-${s.id}`, delta: 2000, kind: 'refund', mint: `hold:${s.id}` });
        const before = await ledger.unmintedTotal('alice');
        confirm();
        await spendTick();
        expect((await spendOf(s.id)).chain).toBe('ok');
        expect(await ledger.unmintedTotal('alice')).toBe(before + 2000);
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
    });

    test('a completer that throws, then the burn fails: nothing to mint, nothing to give back twice', async () => {
        await points.apply(new Map([['alice', 4000]]));
        completerFails = true;
        await expect(fastSpend()).rejects.toMatchObject({ status: 409 });
        const [s] = [...token.spends.values()];
        const before = await ledger.unmintedTotal('alice');
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        magi.txs.set(s.tx, { status: 'failed', error: 'Insufficient balance' });
        await spendTick();
        expect(await spendOf(s.id)).toMatchObject({ status: 'refunded', chain: 'failed' });
        expect(ledger.rows.find((r) => r.id === `rf-${s.id}`).mint).toBe(`void:${s.id}`);
        expect(await ledger.unmintedTotal('alice')).toBe(before);
        expect(await points.get('alice')).toBe(POINTS_START + 4000);
        expect(undone).toEqual([]);
    });

    test('a burn the wallet signed: fast when Hive has exactly this call', async () => {
        const tx = 'cd'.repeat(20);
        const op = contractCallOp('alice', 'burn', { amount: '2000' }, 2000);
        hive.txs.set(tx, { transaction_id: tx, operations: [{ type: 'custom_json_operation', value: op }] });
        const res = await fastSpend(2000, { burnTx: tx });
        expect(res.state).toBe('done');
        expect(res.spend).toMatchObject({ signedBy: 'user', fast: true, chain: 'sent' });
        expect(magi.calls).toHaveLength(0);
        // The condenser shape is read the same way.
        const tx2 = 'ce'.repeat(20);
        hive.txs.set(tx2, { operations: [['custom_json', contractCallOp('alice', 'burn', { amount: '1000' }, 2000)]] });
        expect((await fastSpend(1000, { burnTx: tx2 })).state).toBe('done');
    });

    test('a wallet burn that is another call, not on Hive yet, or not covered: the old wait (pending)', async () => {
        const other = 'da'.repeat(20);
        hive.txs.set(other, { operations: [{ type: 'custom_json_operation', value: contractCallOp('alice', 'burn', { amount: '1' }, 2000) }] });
        expect((await fastSpend(2000, { burnTx: other })).state).toBe('pending');
        const bob = 'db'.repeat(20);
        hive.txs.set(bob, { operations: [{ type: 'custom_json_operation', value: contractCallOp('bob', 'burn', { amount: '2000' }, 2000) }] });
        expect((await fastSpend(2000, { burnTx: bob })).state).toBe('pending');
        const two = 'dc'.repeat(20);
        const op = contractCallOp('alice', 'burn', { amount: '2000' }, 2000);
        hive.txs.set(two, { operations: [{ type: 'custom_json_operation', value: op }, { type: 'vote_operation', value: {} }] });
        expect((await fastSpend(2000, { burnTx: two })).state).toBe('pending');
        expect((await fastSpend(2000, { burnTx: 'dd'.repeat(20) })).state).toBe('pending');
        // 4 x 2000 on their way already: the chain's 5000 does not cover another.
        const covered = 'de'.repeat(20);
        hive.txs.set(covered, { operations: [{ type: 'custom_json_operation', value: op }] });
        expect((await fastSpend(2000, { burnTx: covered })).state).toBe('pending');
        expect(completed).toEqual([]);
        expect([...token.spends.values()].every((d) => d.status === 'sent' && !d.fast)).toBe(true);
    });

    test('live spends (hangouts) never take the fast path', async () => {
        const res = await spendOnChain('alice', 100, { type: 'boost', room: 'r', recipient: 'h', message: '', minUsd: 0 }, { waitMs: 0, fast: true, doc: { live: true } });
        expect(res.state).toBe('pending');
        expect(res.spend.fast).toBeUndefined();
    });
});

describe('prediction stakes', () => {
    const stake = (user, option, amount, poll = 'p1') => spendOnChain(user, amount, { type: 'stake', room: 'r1', poll, option }, { waitMs: 0 });
    beforeEach(() => {
        registerSpendCompleter('stake', async () => ({}));
        for (const u of ['alice', 'bob', 'carol']) magi.balances.set(`hive:${u}`, 10_000);
    });

    test('the winners split the pot from the confirmed burns, once', async () => {
        await stake('alice', 0, 300);
        await stake('alice', 0, 100);
        await stake('bob', 1, 600);
        const out = await settlePrediction('p1', 0);
        expect(out).toEqual(new Map([['alice', 1000]]));
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: 1000, kind: 'prediction' });
        expect((await settlePrediction('p1', 0)).size).toBe(0);
    });

    test('cancelled, or nobody on the winning side: every stake comes back', async () => {
        await stake('alice', 0, 300);
        await stake('bob', 0, 200);
        expect(await settlePrediction('p1', 1)).toEqual(new Map([['alice', 300], ['bob', 200]]));
        await stake('carol', 1, 50, 'p2');
        expect(await settlePrediction('p2', null)).toEqual(new Map([['carol', 50]]));
    });

    test('a prediction that is gone (a restart) refunds its stakes', async () => {
        await stake('alice', 0, 300);
        setStakeLiveCheck(() => true);
        expect(await refundOrphanStakes(Date.now() + 120_000)).toBe(0);
        setStakeLiveCheck(() => false);
        expect(await refundOrphanStakes(Date.now())).toBe(0); // a minute of grace
        expect(await refundOrphanStakes(Date.now() + 120_000)).toBe(1);
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: 300, kind: 'refund' });
        expect(await refundOrphanStakes(Date.now() + 120_000)).toBe(0);
    });

    test('hangouts\' report of its running predictions: a fresh report without the poll refunds, no report waits 4 hours', async () => {
        const now = Date.now();
        await stake('alice', 0, 300, 'p1');
        await stake('bob', 0, 300, 'p2');
        expect(await refundOrphanStakes(now + 120_000)).toBe(0); // no report: young stakes stay
        await setLivePolls(['p2'], now + 100_000);
        expect(await refundOrphanStakes(now + 120_000)).toBe(1); // p1 is gone
        expect((await token.unsettledStakes(10)).map((s) => s.purpose.poll)).toEqual(['p2']);
        // A stake made after the last report is not judged by it.
        await stake('carol', 0, 300, 'p3');
        const later = [...token.spends.values()].find((s) => s.purpose.poll === 'p3');
        later.createdAt = now + 110_000;
        expect(await refundOrphanStakes(now + 200_000)).toBe(0);
        // The report goes stale: only stakes older than 4 hours come back.
        expect(await refundOrphanStakes(now + 30 * 60_000)).toBe(0);
        expect(await refundOrphanStakes(now + 5 * 60 * 60_000)).toBe(2);
    });
});

describe('the checker additions', () => {
    test('token off: spendNow takes the Mongo balance and keeps a spend doc; a refund by id gives it back once', async () => {
        setTokenEnabled(false);
        await points.apply(new Map([['alice', 500]]));
        const res = await spendNow('alice', 1200, { type: 'boost', room: 'r1' }, { doc: { live: true, clientId: 'ls-1', channel: 'host1' } });
        expect(res).toMatchObject({ state: 'done', balance: POINTS_START + 500 - 1200 });
        expect(res.spend).toMatchObject({ status: 'ok', offchain: true, tx: `mongo:${res.spend.id}`, live: true, clientId: 'ls-1', channel: 'host1' });
        expect(ledger.rows.at(-1)).toMatchObject({ user: 'alice', delta: -1200, kind: 'spend', ref: 'r1' });
        expect(magi.calls).toEqual([]);
        const first = await refundSpend(res.spend.id, 'Stream gone.');
        expect(first.outcome).toBe('refunded');
        expect(first.spend.status).toBe('refunded');
        expect((await refundSpend(res.spend.id, 'again')).outcome).toBe('already');
        expect(await points.get('alice')).toBe(POINTS_START + 500);
        expect(await refundSpend('sp-nope')).toBeNull();
        await expect(spendNow('alice', 100_000, { type: 'gift', room: 'r1' })).rejects.toMatchObject({ code: 'insufficient' });
        await expect(spendNow('alice', 0, { type: 'gift', room: 'r1' })).rejects.toMatchObject({ code: 'invalid' });
        await expect(spendNow('alice', 5, { type: 'transfer', room: 'bob', to: 'bob' })).rejects.toMatchObject({ code: 'invalid' });
    });

    test('token off: the same client id twice spends once; a completer that throws refunds', async () => {
        setTokenEnabled(false);
        await spendNow('alice', 10, { type: 'gift', room: 'r1' }, { doc: { clientId: 'ls-2' } });
        await expect(spendNow('alice', 10, { type: 'gift', room: 'r1' }, { doc: { clientId: 'ls-2' } })).rejects.toMatchObject({ code: 'used' });
        expect(await points.get('alice')).toBe(POINTS_START - 10);
        registerSpendCompleter('shopthing', async () => { throw new Error('Sold out.'); });
        await expect(spendNow('alice', 10, { type: 'shopthing', room: 'r1' })).rejects.toMatchObject({ status: 409, message: 'Sold out. Your points are back.' });
        expect(await points.get('alice')).toBe(POINTS_START - 10);
    });

    test('token off: a store that fails gives the points back (503)', async () => {
        setTokenEnabled(false);
        jest.spyOn(token, 'insertSpend').mockRejectedValueOnce(new Error('mongo down'));
        await expect(spendNow('alice', 10, { type: 'gift', room: 'r1' })).rejects.toMatchObject({ status: 503 });
        expect(await points.get('alice')).toBe(POINTS_START);
    });

    test('token on: spendNow burns; a live spend waits for hangouts, which completes it once (supporters counted)', async () => {
        magi.balances.set('hive:alice', 5000);
        registerSpendCompleter('boost', async () => { throw new Error('never called for live spends'); });
        const res = await spendNow('alice', 2500, { type: 'boost', room: 'r1' }, { waitMs: 0, doc: { live: true, channel: 'host1' } });
        expect(res.state).toBe('done');
        expect(res.spend.result).toBeUndefined();
        expect(magi.calls[0].action).toBe('burn');
        const done = await completeLiveSpend(res.spend.id, { id: 'ev1' });
        expect(done.result).toEqual({ id: 'ev1' });
        expect(support).toEqual([['alice', 'host1', 2500]]);
        await completeLiveSpend(res.spend.id, { id: 'ev2' });
        expect((await token.getSpend(res.spend.id)).result).toEqual({ id: 'ev1' });
        expect(support).toHaveLength(1);
        expect(await completeLiveSpend('sp-none', {})).toBeNull();
    });

    test('refund and completion exclude each other: whichever comes first wins, the other changes nothing', async () => {
        setTokenEnabled(false);
        const a = await spendNow('alice', 300, { type: 'boost', room: 'r1' }, { doc: { live: true, channel: 'host1' } });
        await completeLiveSpend(a.spend.id, { id: 'ev' });
        expect(await refundSpend(a.spend.id, 'too late')).toMatchObject({ outcome: 'completed', spend: { status: 'ok' } });
        expect(await points.get('alice')).toBe(POINTS_START - 300);
        expect(support).toEqual([['alice', 'host1', 300]]);
        // A completion that lands after a refund claimed the spend is refused.
        const b = await spendNow('alice', 100, { type: 'boost', room: 'r1' }, { doc: { live: true, channel: 'host1' } });
        expect(await token.settleSpend(b.spend.id)).toBe(true); // a refund's claim, mid-way
        expect(await token.completeSpend(b.spend.id, { result: {}, completedAt: 1 })).toBeNull();
        const after = await completeLiveSpend(b.spend.id, {});
        expect(after.completedAt).toBeUndefined();
        expect(support).toHaveLength(1);
        // A refund that finds it completed a moment ago (after its read) refuses too.
        const c = await spendNow('alice', 50, { type: 'boost', room: 'r1' }, { doc: { live: true } });
        const stale = await token.getSpend(c.spend.id);
        await completeLiveSpend(c.spend.id, {});
        jest.spyOn(token, 'getSpend').mockResolvedValueOnce(stale);
        expect((await refundSpend(c.spend.id)).outcome).toBe('completed');
        expect(await token.settleSpend(c.spend.id, { uncompleted: true })).toBe(false);
        // ...or refunded by someone else meanwhile: already.
        const d = await spendNow('alice', 20, { type: 'boost', room: 'r1' }, { doc: { live: true } });
        const staleD = await token.getSpend(d.spend.id);
        expect((await refundSpend(d.spend.id)).outcome).toBe('refunded');
        jest.spyOn(token, 'getSpend').mockResolvedValueOnce(staleD);
        expect((await refundSpend(d.spend.id)).outcome).toBe('already');
        // Not settled by a refund, not completed, but not ok: not refundable.
        const e = await spendNow('alice', 10, { type: 'boost', room: 'r1' }, { doc: { live: true } });
        const staleE = await token.getSpend(e.spend.id);
        await token.settleSpend(e.spend.id); // a stake payout, say
        jest.spyOn(token, 'getSpend').mockResolvedValueOnce(staleE);
        expect((await refundSpend(e.spend.id)).outcome).toBe('not_refundable');
    });

    test('a live spend nobody completed comes back after 10 minutes; completed ones stay', async () => {
        setTokenEnabled(false);
        const a = await spendNow('alice', 100, { type: 'boost', room: 'r1' }, { doc: { live: true } });
        const b = await spendNow('alice', 50, { type: 'boost', room: 'r1' }, { doc: { live: true } });
        await completeLiveSpend(b.spend.id, null);
        expect(await refundUnfinishedLive(Date.now() + 60_000)).toBe(0);
        expect(await refundUnfinishedLive(Date.now() + 11 * 60_000)).toBe(1);
        expect((await token.getSpend(a.spend.id)).status).toBe('refunded');
        expect((await token.getSpend(b.spend.id)).status).toBe('ok');
        expect(await points.get('alice')).toBe(POINTS_START - 50);
    });

    test('a live stake counts in the pot only once hangouts completed it', async () => {
        setTokenEnabled(false);
        const counted = await spendNow('alice', 300, { type: 'stake', room: 'r1', poll: 'p9', option: 0 }, { doc: { live: true } });
        await spendNow('bob', 200, { type: 'stake', room: 'r1', poll: 'p9', option: 1 }, { doc: { live: true } });
        await completeLiveSpend(counted.spend.id, { poll: 'p9', option: 0 });
        expect(await settlePrediction('p9', 0)).toEqual(new Map([['alice', 300]]));
    });

    test('a transfer is never refunded by id', async () => {
        magi.balances.set('hive:alice', 5000);
        const res = await spendOnChain('alice', 10, { type: 'transfer', room: 'bob', to: 'bob' }, { waitMs: 0 });
        expect(await refundSpend(res.spend.id)).toMatchObject({ outcome: 'not_refundable', spend: { status: 'ok' } });
    });

    test('startPointsToken registers the writer timers', () => {
        const timers = require('../../services/points/timers');
        const log = jest.fn();
        process.env.POINTS_MINTER_POSTING_KEY = '';
        process.env.POINTS_SPEND_SIGNER_POSTING_KEY = '';
        startPointsToken(log);
        expect(timers.pointsTimerNames()).toEqual(expect.arrayContaining(['points-mint', 'points-spends', 'points-rc']));
        expect(log).toHaveBeenCalledWith(expect.stringContaining('no minter posting key'));
    });
});

describe("the minter's RC check", () => {
    const { rcTick, minterRc } = T;
    afterEach(() => { delete process.env.POINTS_RC_WARN; });

    test('reads the minter, stays quiet while there is enough', async () => {
        magi.state.rc = { amount: 30_000, max: 41_539 };
        const log = jest.fn();
        expect(await rcTick(1000, log)).toEqual({ amount: 30_000, max: 41_539, at: 1000, low: false, nextNeeds: 0 });
        expect(magi.state.rcAsked).toBe('hive:threespeak-pro');
        expect(minterRc()).toEqual({ amount: 30_000, max: 41_539, at: 1000 });
        expect(log).not.toHaveBeenCalled();
    });

    test('warns below POINTS_RC_WARN at most once an hour, and once when it is back', async () => {
        process.env.POINTS_RC_WARN = '5000';
        await earn('alice', 10);
        await earn('bob', 10);
        magi.state.rc = { amount: 1568, max: 41_539 };
        const log = jest.fn();
        const t0 = 1_000_000;
        expect(await rcTick(t0, log)).toMatchObject({ low: true, nextNeeds: 260 * 2 });
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0][0]).toMatch(/low RC: @threespeak-pro has 1568 of 41539 Magi RC left \(warns below 5000\); the next mint \(2 account\(s\) waiting\) needs about 520/);
        await rcTick(t0 + 10 * 60_000, log);
        expect(log).toHaveBeenCalledTimes(1);
        await rcTick(t0 + 60 * 60_000, log);
        expect(log).toHaveBeenCalledTimes(2);
        magi.state.rc = { amount: 20_000, max: 41_539 };
        expect(await rcTick(t0 + 70 * 60_000, log)).toMatchObject({ low: false });
        expect(log).toHaveBeenLastCalledWith('[Points] RC ok again: @threespeak-pro has 20000 of 41539 Magi RC');
        await rcTick(t0 + 80 * 60_000, log);
        expect(log).toHaveBeenCalledTimes(3);
    });

    test('also warns when the next mint needs more than is left, above the threshold', async () => {
        process.env.POINTS_RC_WARN = '0';
        for (const u of ['alice', 'bob', 'carol', 'dave', 'fan']) await earn(u, 10);
        process.env.POINTS_RC_PER_ACCOUNT = '400';
        magi.state.rc = { amount: 1500, max: 41_539 };
        const log = jest.fn();
        expect(await rcTick(1000, log)).toMatchObject({ low: true, nextNeeds: 2000 });
        delete process.env.POINTS_RC_PER_ACCOUNT;
        expect(log).toHaveBeenCalledWith(expect.stringContaining('low RC'));
    });

    test('nothing to read: token off, a client without rc, no answer, Magi down', async () => {
        const log = jest.fn();
        setTokenEnabled(false);
        expect(await rcTick(1000, log)).toBeNull();
        setTokenEnabled(true);
        const { setMagiApi } = require('../../services/points/magi');
        const { rc, ...noRc } = magi.api;
        setMagiApi(noRc);
        expect(await rcTick(1000, log)).toBeNull();
        setMagiApi(magi.api);
        magi.state.rc = null;
        expect(await rcTick(1000, log)).toBeNull();
        magi.state.down = true;
        expect(await rcTick(1000, log)).toBeNull();
        expect(log).toHaveBeenCalledWith("[Points] could not read the minter's Magi RC: magi down");
        expect(minterRc()).toBeNull();
    });
});

describe('the Mongo token store', () => {
    const db = testDb.use();
    beforeEach(() => { T.setTokenStore(null); });
    afterAll(() => { T.setTokenStore(null); });

    test('fast spends: what is on its way, the chain side once, stale reservations', async () => {
        const s = T.tokenStore();
        const now = Date.now();
        const base = { user: 'alice', purpose: { type: 'shop', room: 'r' }, signedBy: 'server' };
        await s.insertSpend({ ...base, id: 'sp-a', amount: 100, tx: 'a1'.repeat(20), status: 'sent', createdAt: now - 3000 });
        await s.insertSpend({ ...base, id: 'sp-b', amount: 200, tx: 'b1'.repeat(20), status: 'ok', fast: true, chain: 'sent', createdAt: now - 2000 });
        await s.insertSpend({ ...base, id: 'sp-c', amount: 400, tx: 'reserve:sp-c', status: 'reserved', createdAt: now - 1000 });
        await s.insertSpend({ ...base, id: 'sp-d', amount: 800, tx: 'reserve:sp-d', status: 'reserved', createdAt: now - 10 * 60_000 });
        await s.insertSpend({ ...base, id: 'sp-e', amount: 1600, tx: 'e1'.repeat(20), status: 'ok', fast: true, chain: 'ok', createdAt: now - 500 });
        await s.insertSpend({ ...base, user: 'bob', id: 'sp-f', amount: 3200, tx: 'f1'.repeat(20), status: 'sent', createdAt: now - 500 });
        expect(await s.unconfirmedTotal('alice')).toBe(700);
        expect(await s.unconfirmedTotal('alice', { id: 'sp-b', createdAt: now - 2000 })).toBe(300);
        expect((await s.unconfirmedFast(10)).map((d) => d.id)).toEqual(['sp-b']);
        expect((await s.updateChain('sp-b', 'sent', { chain: 'ok' })).chain).toBe('ok');
        expect(await s.updateChain('sp-b', 'sent', { chain: 'failed' })).toBeNull();
        expect(await s.unconfirmedTotal('alice')).toBe(500);
        expect(await s.expireReserved(now - 2 * 60_000)).toBe(1);
        expect((await s.getSpend('sp-d')).status).toBe('failed');
        expect((await s.getSpend('sp-c')).status).toBe('reserved');
    });

    test('spends, batches, stakes and the state rows', async () => {
        const s = T.tokenStore();
        expect(await s.airdropDone()).toBe(false);
        await s.markAirdropDone({ total: 1 });
        expect(await s.airdropDone()).toBe(true);
        const spend = { id: 'sp-1', user: 'alice', amount: 5, purpose: { type: 'stake', room: 'r', poll: 'p1', option: 0 }, tx: 'a'.repeat(40), signedBy: 'server', status: 'sent', createdAt: 1, clientId: 'ls-1' };
        expect(await s.insertSpend(spend)).toBe(true);
        expect(await s.insertSpend({ ...spend, id: 'sp-2' })).toBe(false); // same tx
        expect(await s.insertSpend({ ...spend, id: 'sp-3', tx: 'b'.repeat(40) })).toBe(false); // same client id
        expect((await s.spendByClientId('ls-1')).id).toBe('sp-1');
        expect((await s.pendingSpends(10)).map((d) => d.id)).toEqual(['sp-1']);
        expect(await s.updateSpend('sp-1', ['ok'], { status: 'failed' })).toBeNull();
        expect((await s.updateSpend('sp-1', ['sent'], { status: 'ok', doneAt: 5, live: true })).status).toBe('ok');
        expect((await s.getSpend('sp-1')).status).toBe('ok');
        expect((await s.unfinishedLive(10, 10)).map((d) => d.id)).toEqual(['sp-1']);
        expect(await s.settleStakes('p1')).toEqual([]); // live and not completed yet
        await s.updateSpend('sp-1', ['ok'], { result: null });
        expect((await s.unsettledStakes(10)).map((d) => d.id)).toEqual(['sp-1']);
        expect((await s.settleStakes('p1')).map((d) => d.id)).toEqual(['sp-1']);
        expect(await s.settleSpend('sp-1')).toBe(false);
        await s.insertSpend({ ...spend, id: 'sp-4', tx: 'c'.repeat(40), clientId: undefined, status: 'ok' });
        expect(await s.settleSpend('sp-4')).toBe(true);
        await s.insertSpend({ ...spend, id: 'sp-5', tx: 'd'.repeat(40), clientId: undefined, status: 'ok' });
        expect((await s.completeSpend('sp-5', { result: { ok: 1 }, completedAt: 9 })).completedAt).toBe(9);
        expect(await s.completeSpend('sp-5', { result: {}, completedAt: 10 })).toBeNull(); // once
        expect(await s.settleSpend('sp-5', { uncompleted: true })).toBe(false);
        expect(await s.completeSpend('sp-4', { result: {}, completedAt: 1 })).toBeNull(); // settled first

        await s.saveBatch({ id: 'm-1', rows: [['hive:alice', '5', 'w']], users: ['alice'], ledgerIds: [], total: 5, status: 'new', tries: 0, createdAt: 1 });
        expect((await s.openBatch()).id).toBe('m-1');
        await s.saveBatch({ id: 'm-1', rows: [], users: ['alice'], ledgerIds: [], total: 5, status: 'ok', tries: 1, createdAt: 1 });
        expect(await s.openBatch()).toBeNull();
        await s.saveBatch({ id: 'm-2', rows: [], users: [], ledgerIds: [], total: 0, status: 'ok', tries: 1, createdAt: 7 });
        expect(await s.lastBatchAt()).toBe(7);
        expect(await db().collection('points-mint').countDocuments({ users: 'alice' })).toBe(1);

        await s.requestGrant('alice');
        await s.requestGrant('bob');
        await s.clearGrantRequests(['alice']);
        await s.clearGrantRequests([]);
        expect(await s.grantRequests()).toEqual(['bob']);
        expect(await s.mintRequests()).toEqual([]);
        await s.requestMint('alice');
        await s.requestMint('carol');
        await s.requestMint('alice');
        await s.clearMintRequests(['alice']);
        await s.clearMintRequests([]);
        expect(await s.mintRequests()).toEqual(['carol']);
        // Its own row, apart from the grant requests.
        expect(await s.grantRequests()).toEqual(['bob']);
        expect(await s.livePolls()).toBeNull();
        await s.setLivePolls(['p1'], 1000);
        expect(await s.livePolls()).toEqual({ polls: ['p1'], at: 1000 });
    });
});
