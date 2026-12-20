/**
 * The core points routes (routes/points.js, routes/pointsChannel.js) and how
 * they know who asks (utils/pointsAuth.js): the session vouch in headers or
 * body, hangouts' internal secret with or without a user, POINTS_ENABLED off.
 * Transfers are ported from the hangouts tests (test/routes/pointsTransfer.test.ts).
 */
process.env.POINTS_SPEND_WAIT_MS = '0';
process.env.POINTS_ENABLED = 'true';
process.env.POINTS_INTERNAL_SECRET = 'internal-secret-for-tests';
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';
process.env.POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { hiveAccount, fakeHiveChain } = require('../helpers/hive');
const { freshPoints, resetAll } = require('./fakes');
const { POINTS_START, POINTS_BOOST_MIN } = require('../../services/points/points');
const { newRow } = require('../../services/points/ledger');
const { setTokenEnabled, spendTick, tokenStore, spendNow } = require('../../services/points/token');

const app = buildApp(['/', require('../../routes/points')], ['/', require('../../routes/pointsChannel')]);
const db = testDb.use();

const threespeak = hiveAccount('threespeak');
const mallory = hiveAccount('mallory');
const vouchMessage = (user, ts) => `3speak-podcasts|progress-vouch|${user}|session|${ts}`;
const vouch = (user, { ts = Date.now(), signer = threespeak } = {}) => ({ user, signature: signer.sign(vouchMessage(user, ts)), timestamp: ts });
const vouchHeaders = (user, opts) => {
    const v = vouch(user, opts);
    return { 'X-Points-User': v.user, 'X-Points-Signature': v.signature, 'X-Points-Timestamp': String(v.timestamp) };
};
const INTERNAL = { 'x-points-internal': 'internal-secret-for-tests' };
const asUser = (user) => ({ ...INTERNAL, 'x-points-user': user });

let ctx;
let ip = 0;
// A fresh address per request: the routes are limited per IP.
const from = () => `10.9.${Math.floor(++ip / 250)}.${ip % 250}`;
const get = (url, headers = {}) => request(app).get(url).set({ 'X-Forwarded-For': from(), ...headers });
const post = (url, body, headers = {}) => request(app).post(url).set({ 'X-Forwarded-For': from(), ...headers }).send(body);

beforeEach(() => {
    ctx = freshPoints({ token: false, accounts: ['fan', 'alice', 'bob', 'host1'] });
    fakeHiveChain([threespeak, mallory]);
    process.env.POINTS_ENABLED = 'true';
    process.env.POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';
    delete process.env.ENABLE_MONGO_WRITES;
});
afterAll(resetAll);

describe('who asks', () => {
    test('the session vouch in headers, in the body, or hangouts with a user', async () => {
        ctx.points.balances.set('fan', 1234);
        expect((await get('/points', vouchHeaders('fan')).expect(200)).body).toEqual({ balance: 1234 });
        expect((await get('/points', asUser('fan')).expect(200)).body).toEqual({ balance: 1234 });
        ctx.points.balances.set('alice', 2000);
        const res = await post('/points/transfer', { to: 'bob', amount: 5, ...vouch('alice') }).expect(201);
        expect(res.body).toEqual({ balance: 1995, to: 'bob', amount: 5 });
    });

    test('401: nothing, someone else\'s vouch, a stale one, one not signed by 3Speak, a wrong internal secret, no user', async () => {
        await get('/points').expect(401, { message: 'Unauthorized' });
        await get('/points', { ...vouchHeaders('bob'), 'X-Points-User': 'fan' }).expect(401);
        await get('/points', vouchHeaders('fan', { ts: Date.now() - 25 * 3600 * 1000 })).expect(401);
        await get('/points', vouchHeaders('fan', { signer: mallory })).expect(401);
        await get('/points', { 'x-points-internal': 'wrong', 'x-points-user': 'fan', ...vouchHeaders('fan') }).expect(401);
        await get('/points', INTERNAL).expect(401);
        await get('/points', asUser('NOT a name')).expect(401);
        // The feed vouch the site puts in podcast URLs reads private feeds, never points.
        const ts = Date.now();
        const feedSig = threespeak.sign(`3speak-podcasts|feed-vouch|alice|session|${ts}`);
        ctx.points.balances.set('alice', 2000);
        await post('/points/transfer', { to: 'bob', amount: 5, user: 'alice', signature: feedSig, timestamp: ts }).expect(401);
        await get('/points', { 'X-Points-User': 'alice', 'X-Points-Signature': feedSig, 'X-Points-Timestamp': String(ts) }).expect(401);
    });

    test('spending takes the short spend vouch; the day-long one is logged until POINTS_SPEND_PROOF=enforce', async () => {
        const spendVouch = (user, ts = Date.now()) => ({ user, signature: threespeak.sign(`3speak-podcasts|spend-vouch|${user}|session|${ts}`), timestamp: ts });
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const spendLines = () => warn.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith('[points-spend]'));
        try {
            ctx.points.balances.set('alice', 2000);
            await post('/points/transfer', { to: 'bob', amount: 5, ...spendVouch('alice') }).expect(201);
            expect(spendLines()).toEqual([]);
            // The day-long session vouch still moves points while in log mode, and says so.
            await post('/points/transfer', { to: 'bob', amount: 5, ...vouch('alice') }).expect(201);
            expect(spendLines()).toEqual(['[points-spend] POST /points/transfer by @alice with the day-long session vouch (logged)']);
            process.env.POINTS_SPEND_PROOF = 'enforce';
            const refused = await post('/points/transfer', { to: 'bob', amount: 5, ...vouch('alice') }).expect(401);
            expect(refused.body.code).toBe('spend_proof');
            await post('/points/transfer', { to: 'bob', amount: 5, ...spendVouch('alice') }).expect(201);
            // Older than 15 minutes, or made out to someone else: not a spend vouch.
            await post('/points/transfer', { to: 'bob', amount: 5, ...spendVouch('alice', Date.now() - 16 * 60 * 1000) }).expect(401);
            await post('/points/transfer', { to: 'bob', amount: 5, ...spendVouch('bob'), user: 'alice' }).expect(401);
            // Reading needs no spend vouch, and hangouts' internal secret is judged as before.
            await get('/points', vouchHeaders('alice')).expect(200);
            await post('/points/transfer', { to: 'bob', amount: 5 }, asUser('alice')).expect(201);
        } finally {
            delete process.env.POINTS_SPEND_PROOF;
            warn.mockRestore();
        }
    });

    test('POINTS_ENABLED off: the routes are not there', async () => {
        process.env.POINTS_ENABLED = 'false';
        await get('/points', asUser('fan')).expect(404);
        await get('/users/fan/points').expect(404);
        await post('/points/internal/earn', { rows: [] }, INTERNAL).expect(404);
        await get('/points/anything', asUser('fan')).expect(404);
    });

    test('internal routes: 404 without a secret configured, 401 with a wrong one', async () => {
        await post('/points/internal/earn', { rows: [] }, { 'x-points-internal': 'nope' }).expect(401);
        await post('/points/internal/earn', { rows: [] }).expect(401);
        process.env.POINTS_INTERNAL_SECRET = '';
        await post('/points/internal/earn', { rows: [] }, INTERNAL).expect(404);
        process.env.POINTS_INTERNAL_SECRET = 'internal-secret-for-tests';
    });

    test('a suspended account may not send points', async () => {
        await db().collection('embed-users').insertOne({ username: 'fan', banned: true });
        await post('/points/transfer', { to: 'bob', amount: 5 }, asUser('fan')).expect(403);
    });
});

describe('balances and history', () => {
    test('GET /users/:account/points: the balance, its expiry and what earns points; the token part once live', async () => {
        await ctx.points.apply(new Map([['fan', 10]]));
        const res = await get('/users/Fan/points').expect(200);
        expect(res.body).toMatchObject({
            account: 'fan', balance: POINTS_START + 10, start: POINTS_START, ttlDays: 90, boostMin: POINTS_BOOST_MIN,
            earn: { watchPerMin: 10, watchPerDay: 1200, streamPerMin: 100, streamPerDay: 6000, raid: 500, login: 1, rank: 100, remix: 100, remixPerDay: 3 },
        });
        expect(typeof res.body.expiresAt).toBe('string');
        expect(res.body.token).toBeUndefined();
        setTokenEnabled(true);
        ctx.magi.balances.set('hive:fan', 700);
        await ctx.ledger.insert([newRow('fan', 30, 'watch', Date.now())]);
        const live = await get('/users/fan/points').expect(200);
        expect(live.body.expiresAt).toBeNull();
        expect(live.body.token).toEqual({ contract: 'vsc1test', netId: 'vsc-mainnet', symbol: '3SP', onChain: 700, unminted: 30 });
        await get('/users/x/points').expect(400);
    });

    test('GET /users/:account/points/history pages back with before', async () => {
        await ctx.ledger.insert([newRow('fan', 1, 'watch', 1000), newRow('fan', 2, 'raid', 2000, 'bob'), { ...newRow('fan', 3, 'chat', 3000), proBonus: 1.25 }]);
        const first = await get('/users/fan/points/history?limit=2').expect(200);
        expect(first.body.items.map((i) => i.delta)).toEqual([3, 2]);
        expect(first.body.items[1]).toMatchObject({ kind: 'raid', ref: 'bob', at: new Date(2000).toISOString(), tx: null });
        // An earning with the Pro bonus says so; the others carry no field.
        expect(first.body.items[0].proBonus).toBe(1.25);
        expect(first.body.items[1]).not.toHaveProperty('proBonus');
        expect(first.body.next).toBe(2000);
        const next = await get('/users/fan/points/history?limit=2&before=2000').expect(200);
        expect(next.body).toMatchObject({ items: [{ delta: 1 }], next: null });
        await get('/users/fan/points/history?limit=500').expect(400);
        await get('/users/fan/points/history?before=x').expect(400);
        await get('/users/x/points/history').expect(400);
    });

    test('GET /points/:channel is the same global balance (older clients)', async () => {
        expect((await get('/points/somechannel', asUser('fan')).expect(200)).body).toEqual({ channel: 'somechannel', balance: POINTS_START });
        await get(`/points/${'x'.repeat(40)}`, asUser('fan')).expect(400);
    });
});

describe('POST /points/transfer before the token', () => {
    // The session vouch (limited per IP): the internal pair is limited per user.
    const send = (body) => post('/points/transfer', { ...body, ...vouch('fan') });

    test('validates the body', async () => {
        // The internal pair is limited per user: 10 a minute.
        for (let i = 0; i < 10; i += 1) await post('/points/transfer', {}, asUser('dave'));
        await post('/points/transfer', {}, asUser('dave')).expect(429);
        for (const bad of [{ to: 'alice', amount: 0 }, { to: 'alice', amount: 1.5 }, { to: 'Alice', amount: 1 }, { to: 'a', amount: 1 }, { amount: 1 }, { to: 'alice' }, { to: 'alice', amount: 1, post: 'nope' }, { to: 'alice', amount: 1, burnTx: 'x' }]) {
            expect((await send(bad)).status).toBe(400);
        }
    });

    test('not to yourself, not to an account that does not exist, a tip only to the post\'s author', async () => {
        expect((await send({ to: 'fan', amount: 5 })).body).toMatchObject({ code: 'invalid' });
        const none = await send({ to: 'nobody', amount: 5 });
        expect(none.status).toBe(400);
        expect(none.body.message).toBe('There is no Hive account @nobody.');
        expect((await send({ to: 'alice', amount: 5, post: 'bob/a-video' })).body).toMatchObject({ code: 'invalid' });
        expect(ctx.points.balances.size).toBe(0);
        ctx.hive.down = true;
        expect((await send({ to: 'alice', amount: 5 })).status).toBe(503);
    });

    test('moves the Mongo balances at once, a transfer row on each side, counted for the supporters', async () => {
        ctx.points.balances.set('fan', 1500);
        const res = await send({ to: '@alice', amount: 400 }).expect(201);
        expect(res.body).toEqual({ balance: 1100, to: 'alice', amount: 400 });
        expect(ctx.points.balances.get('alice')).toBe(1400);
        expect(ctx.ledger.rows.map((r) => [r.user, r.delta, r.kind, r.ref])).toEqual([['fan', -400, 'transfer', 'alice'], ['alice', 400, 'transfer', 'fan']]);
        expect(ctx.support).toEqual([['fan', 'alice', 400]]);
        await send({ to: 'alice', amount: 100, post: 'alice/my-video-1' }).expect(201);
        expect(ctx.ledger.rows[2]).toMatchObject({ user: 'fan', ref: 'alice/my-video-1' });
    });

    test('too few points: nothing moves; never doubled', async () => {
        require('../../services/points/points').setPointsMultiplier(() => 2);
        ctx.points.balances.set('fan', 50);
        expect((await send({ to: 'alice', amount: 400 }).expect(400)).body.code).toBe('insufficient');
        ctx.points.balances.set('fan', 1500);
        await send({ to: 'alice', amount: 400 }).expect(201);
        expect(ctx.points.balances.get('alice')).toBe(1400);
    });

    test('writes off on this instance: 503', async () => {
        process.env.ENABLE_MONGO_WRITES = 'false';
        await send({ to: 'alice', amount: 1 }).expect(503);
    });
});

describe('POST /points/transfer with the token', () => {
    const send = (body) => post('/points/transfer', { ...body, ...vouch('fan') });
    beforeEach(() => { setTokenEnabled(true); ctx.magi.balances.set('hive:fan', 5000); });

    test('a Magi transfer as the sender; both sides follow once confirmed, never minted again', async () => {
        ctx.points.balances.set('fan', 5000);
        expect((await send({ to: 'alice', amount: 700 }).expect(201)).body).toEqual({ balance: 4300, to: 'alice', amount: 700 });
        expect(ctx.magi.calls.map((c) => [c.user, c.action, c.payload])).toEqual([['fan', 'transfer', { to: 'hive:alice', amount: '700' }]]);
        expect(ctx.ledger.rows.map((r) => [r.user, r.delta, r.mint])).toEqual([['fan', -700, 'chain'], ['alice', 700, 'chain']]);
        expect(await ctx.ledger.unminted(10)).toEqual([]);
        expect(ctx.support).toEqual([['fan', 'alice', 700]]);
    });

    test('done at once while Magi has not answered yet (fast), confirmed in the background; the spend is readable by its owner only', async () => {
        ctx.points.balances.set('fan', 5000);
        ctx.magi.state.auto = false;
        const res = await send({ to: 'alice', amount: 700 }).expect(201);
        expect(res.body).toEqual({ balance: 4300, to: 'alice', amount: 700 });
        expect(ctx.points.balances.get('alice')).toBe(1700);
        const [spend] = [...ctx.token.spends.values()];
        expect(spend).toMatchObject({ status: 'ok', fast: true, chain: 'sent' });
        const { tx, user, action, payload } = ctx.magi.calls[0];
        ctx.magi.apply(tx, user, action, payload);
        await spendTick();
        expect(ctx.token.spends.get(spend.id).chain).toBe('ok');
        expect(ctx.points.balances.get('alice')).toBe(1700);
        const status = await get(`/points/spends/${spend.id}`, asUser('fan')).expect(200);
        expect(status.body).toMatchObject({ status: 'ok', type: 'transfer', amount: 700, balance: 4300 });
        await get(`/points/spends/${spend.id}`, asUser('alice')).expect(404);
        await get(`/points/spends/${'x'.repeat(70)}`, asUser('fan')).expect(400);
        await get('/points/spends/mp-123', asUser('fan')).expect(404);
    });

    test('without a signer the wallet signs (428 with the op), then the request comes back with its txid', async () => {
        process.env.POINTS_SPEND_SIGNER_POSTING_KEY = '';
        const first = await send({ to: 'alice', amount: 300 }).expect(428);
        expect(first.body.op[0]).toBe('custom_json');
        expect(JSON.parse(first.body.op[1].json)).toMatchObject({ action: 'transfer', payload: JSON.stringify({ to: 'hive:alice', amount: '300' }) });
        const tx = 'ab'.repeat(20);
        ctx.magi.txs.set(tx, { status: 'ok', caller: 'hive:fan', contract: 'vsc1test', action: 'transfer', payload: JSON.stringify({ to: 'hive:alice', amount: '300' }) });
        await send({ to: 'alice', amount: 300, burnTx: tx }).expect(201);
        expect(ctx.points.balances.get('alice')).toBe(1300);
        const other = 'ef'.repeat(20);
        ctx.magi.txs.set(other, { status: 'ok', caller: 'hive:fan', contract: 'vsc1test', action: 'transfer', payload: JSON.stringify({ to: 'hive:bob', amount: '300' }) });
        expect((await send({ to: 'alice', amount: 300, burnTx: other })).body).toMatchObject({ code: 'invalid' });
    });

    test('not enough points on Magi: nothing is sent', async () => {
        ctx.magi.balances.set('hive:fan', 100);
        expect((await send({ to: 'alice', amount: 700 }).expect(400)).body.code).toBe('insufficient');
        expect(ctx.magi.calls).toEqual([]);
    });
});

describe('hangouts: earn, spend, complete, refund', () => {
    test('earn pays rows once', async () => {
        const rows = [{ id: 'watch:b1:fan', user: 'fan', kind: 'watch', units: 5, amount: 50, at: Date.now() }];
        expect((await post('/points/internal/earn', { rows }, INTERNAL).expect(200)).body).toEqual({ results: [{ id: 'watch:b1:fan', outcome: 'paid', amount: 50 }] });
        expect((await post('/points/internal/earn', { rows }, INTERNAL).expect(200)).body.results[0].outcome).toBe('already');
        await post('/points/internal/earn', { rows: 'x' }, INTERNAL).expect(400);
        await post('/points/internal/earn', { rows: Array(501).fill({}) }, INTERNAL).expect(400);
    });

    test('a live boost: paid, completed with its event (supporters counted), shown on the spend', async () => {
        ctx.points.balances.set('fan', 5000);
        const res = await post('/points/internal/spend', { id: 'ls-1', user: 'fan', amount: 2500, kind: 'boost', ref: 'room1', channel: 'host1', purpose: { message: 'hi' } }, INTERNAL).expect(201);
        expect(res.body).toMatchObject({ status: 'ok', balance: 2500 });
        const { spendId } = res.body;
        // Until hangouts completes it, the spend reads as on its way.
        expect((await get(`/points/spends/${spendId}`, asUser('fan')).expect(200)).body.status).toBe('sent');
        // The same client id again: the same spend, nothing spent twice.
        expect((await post('/points/internal/spend', { id: 'ls-1', user: 'fan', amount: 2500, kind: 'boost', ref: 'room1' }, INTERNAL).expect(201)).body.spendId).toBe(spendId);
        expect(ctx.points.balances.get('fan')).toBe(2500);
        await post('/points/internal/complete', { spendId, result: { type: 'boost', id: 'ev1' } }, INTERNAL).expect(200, { completed: true, spendId });
        expect(ctx.support).toEqual([['fan', 'host1', 2500]]);
        const view = (await get(`/points/spends/${spendId}`, asUser('fan')).expect(200)).body;
        expect(view).toMatchObject({ status: 'ok', type: 'boost', amount: 2500, boost: { type: 'boost', id: 'ev1' }, balance: 2500 });
        expect((await tokenStore().getSpend(spendId)).purpose).toEqual({ message: 'hi', type: 'boost', room: 'room1' });
        await post('/points/internal/complete', { spendId: 'sp-nope' }, INTERNAL).expect(404);
        await post('/points/internal/complete', {}, INTERNAL).expect(400);
    });

    test('a refund gives the points back once; a failed spend cannot be refunded', async () => {
        ctx.points.balances.set('fan', 5000);
        const { spendId } = (await post('/points/internal/spend', { user: 'fan', amount: 1000, kind: 'boost', ref: 'room1' }, INTERNAL).expect(201)).body;
        expect((await post('/points/internal/refund', { spendId, reason: 'Stream gone.' }, INTERNAL).expect(200)).body).toEqual({ refunded: true, spendId, balance: 5000 });
        // A second refund is a no-op, and says so.
        expect((await post('/points/internal/refund', { spendId }, INTERNAL).expect(200)).body).toEqual({ refunded: true, already: true, spendId, balance: 5000 });
        expect(ctx.points.balances.get('fan')).toBe(5000);
        await post('/points/internal/complete', { spendId }, INTERNAL).expect(409);
        await post('/points/internal/refund', { spendId: 'sp-nope' }, INTERNAL).expect(404);
        await post('/points/internal/refund', {}, INTERNAL).expect(400);
        await tokenStore().insertSpend({ id: 'sp-f', user: 'fan', amount: 1, purpose: { type: 'boost', room: 'r' }, tx: 'f'.repeat(40), signedBy: 'server', status: 'failed', createdAt: 1 });
        expect((await post('/points/internal/refund', { spendId: 'sp-f' }, INTERNAL).expect(409)).body).toMatchObject({ code: 'not_refundable', status: 'failed' });
    });

    test('a completed live spend is never refunded: its effect played and the supporters were counted', async () => {
        ctx.points.balances.set('fan', 5000);
        const { spendId } = (await post('/points/internal/spend', { user: 'fan', amount: 2500, kind: 'boost', ref: 'room1', channel: 'host1' }, INTERNAL).expect(201)).body;
        await post('/points/internal/complete', { spendId, result: { id: 'ev1' } }, INTERNAL).expect(200);
        const res = await post('/points/internal/refund', { spendId, reason: 'late' }, INTERNAL).expect(409);
        expect(res.body).toEqual({ message: 'That spend was completed: its effect played.', code: 'not_refundable', reason: 'completed', status: 'ok' });
        expect(ctx.points.balances.get('fan')).toBe(2500);
        expect(ctx.support).toEqual([['fan', 'host1', 2500]]);
        expect((await tokenStore().getSpend(spendId)).status).toBe('ok');
        // And the other way round: once refunded, completing it is refused (no supporters).
        const other = (await post('/points/internal/spend', { user: 'fan', amount: 500, kind: 'boost', ref: 'room1', channel: 'host1' }, INTERNAL).expect(201)).body.spendId;
        await post('/points/internal/refund', { spendId: other }, INTERNAL).expect(200);
        expect((await post('/points/internal/complete', { spendId: other, result: {} }, INTERNAL).expect(409)).body).toMatchObject({ code: 'not_paid', status: 'refunded' });
        expect(ctx.support).toHaveLength(1);
        expect(ctx.points.balances.get('fan')).toBe(2500);
    });

    test('spend checks: the body, too few points, a suspended account, a repeat of a failed spend', async () => {
        for (const bad of [{ user: 'Fan!', amount: 1, kind: 'boost', ref: 'r' }, { user: 'fan', amount: 0, kind: 'boost', ref: 'r' }, { user: 'fan', amount: 1, kind: 'transfer', ref: 'r' },
            { user: 'fan', amount: 1, kind: 'boost' }, { user: 'fan', amount: 1, kind: 'stake', ref: 'p1' }, { user: 'fan', amount: 1, kind: 'boost', ref: 'r', id: 'a b' },
            { user: 'fan', amount: 1, kind: 'boost', ref: 'r', burnTx: 'zz' }]) {
            expect((await post('/points/internal/spend', bad, INTERNAL)).status).toBe(400);
        }
        expect((await post('/points/internal/spend', { user: 'fan', amount: 99_999, kind: 'boost', ref: 'r' }, INTERNAL).expect(400)).body.code).toBe('insufficient');
        await tokenStore().insertSpend({ id: 'sp-x', clientId: 'ls-9', user: 'fan', amount: 1, purpose: { type: 'boost', room: 'r' }, tx: 'e'.repeat(40), signedBy: 'server', status: 'refunded', error: 'Gone.', createdAt: 1 });
        expect((await post('/points/internal/spend', { id: 'ls-9', user: 'fan', amount: 1, kind: 'boost', ref: 'r' }, INTERNAL).expect(409)).body).toMatchObject({ code: 'failed', message: 'Gone.' });
        await db().collection('embed-users').insertOne({ username: 'bob', banned: true });
        await post('/points/internal/spend', { user: 'bob', amount: 1, kind: 'boost', ref: 'r' }, INTERNAL).expect(403);
    });

    test('a pending live spend with the token reads 202, then sent until completed', async () => {
        setTokenEnabled(true);
        ctx.magi.balances.set('hive:fan', 5000);
        ctx.magi.state.auto = false;
        const res = await post('/points/internal/spend', { id: 'ls-p', user: 'fan', amount: 100, kind: 'shop', ref: 'room1', item: 'confetti', data: { n: 1 } }, INTERNAL).expect(202);
        expect((await post('/points/internal/spend', { id: 'ls-p', user: 'fan', amount: 100, kind: 'shop', ref: 'room1' }, INTERNAL).expect(202)).body.spendId).toBe(res.body.spendId);
        process.env.POINTS_SPEND_SIGNER_POSTING_KEY = '';
        const sign = await post('/points/internal/spend', { user: 'fan', amount: 100, kind: 'boost', ref: 'room1' }, INTERNAL).expect(428);
        expect(sign.body.code).toBe('sign');
    });

    test('stakes: one spend each, settled by the prediction; the report of running polls', async () => {
        ctx.points.balances.set('fan', 1000);
        ctx.points.balances.set('alice', 1000);
        const a = (await post('/points/internal/spend', { user: 'fan', amount: 300, kind: 'stake', ref: 'p1', room: 'room1', option: 0 }, INTERNAL).expect(201)).body.spendId;
        const b = (await post('/points/internal/spend', { user: 'alice', amount: 100, kind: 'stake', ref: 'p1', room: 'room1', purpose: { option: 1 } }, INTERNAL).expect(201)).body.spendId;
        for (const id of [a, b]) await post('/points/internal/complete', { spendId: id, result: { poll: 'p1' } }, INTERNAL).expect(200);
        expect((await tokenStore().getSpend(a)).purpose).toEqual({ type: 'stake', room: 'room1', poll: 'p1', option: 0 });
        expect((await post('/points/internal/settle', { poll: 'p1', winner: 0 }, INTERNAL).expect(200)).body).toEqual({ payouts: { fan: 400 } });
        expect((await post('/points/internal/settle', { poll: 'p1', winner: 0 }, INTERNAL).expect(200)).body).toEqual({ payouts: {} });
        expect(ctx.points.balances.get('fan')).toBe(1100);
        await post('/points/internal/settle', { poll: 'p1', winner: 'x' }, INTERNAL).expect(400);
        await post('/points/internal/settle', { winner: null }, INTERNAL).expect(400);
        await post('/points/internal/polls-live', { polls: ['p2'] }, INTERNAL).expect(200, { ok: true, polls: 1 });
        expect((await tokenStore().livePolls()).polls).toEqual(['p2']);
        await post('/points/internal/polls-live', { polls: [1] }, INTERNAL).expect(400);
    });

    test('apply moves points once per id and account', async () => {
        const body = { id: 'poll:p5', kind: 'prediction', ref: 'p5', deltas: [{ user: 'fan', delta: 200 }, { user: 'alice', delta: -100 }] };
        expect((await post('/points/internal/apply', body, INTERNAL).expect(200)).body).toEqual({ applied: ['fan', 'alice'], already: [] });
        expect((await post('/points/internal/apply', body, INTERNAL).expect(200)).body).toEqual({ applied: [], already: ['fan', 'alice'] });
        expect(ctx.points.balances.get('fan')).toBe(POINTS_START + 200);
        expect(ctx.points.balances.get('alice')).toBe(POINTS_START - 100);
        for (const bad of [{ ...body, id: '' }, { ...body, kind: 'watch' }, { ...body, deltas: [] }, { ...body, deltas: [{ user: 'fan', delta: 1.5 }] }]) {
            expect((await post('/points/internal/apply', bad, INTERNAL)).status).toBe(400);
        }
        jest.spyOn(ctx.points, 'apply').mockRejectedValueOnce(new Error('mongo down'));
        await post('/points/internal/apply', { ...body, id: 'poll:p6' }, INTERNAL).expect(500);
        expect(ctx.ledger.rows.filter((r) => r.id.startsWith('ap:poll:p6'))).toEqual([]);
    });

    test('a spend\'s raw state for hangouts: never completes it, only for its own user', async () => {
        ctx.points.balances.set('fan', 5000);
        const { spendId } = (await post('/points/internal/spend', { user: 'fan', amount: 100, kind: 'boost', ref: 'room1', channel: 'host1' }, INTERNAL).expect(201)).body;
        const url = `/points/internal/spends/${spendId}?user=fan`;
        expect((await get(url, INTERNAL).expect(200)).body).toEqual({ id: spendId, status: 'ok', user: 'fan', amount: 100, type: 'boost', completed: false });
        expect((await get(url, INTERNAL).expect(200)).body.completed).toBe(false); // reading twice changes nothing
        expect(ctx.support).toEqual([]);
        expect((await tokenStore().getSpend(spendId)).result).toBeUndefined();
        await post('/points/internal/complete', { spendId, result: { id: 'ev' } }, INTERNAL).expect(200);
        expect((await get(url, INTERNAL).expect(200)).body.completed).toBe(true);
        expect((await get(`/points/internal/spends/${spendId}?user=alice`, INTERNAL).expect(404)).body).toEqual({ message: 'No such spend.', code: 'not_found' });
        await get('/points/internal/spends/sp-nope?user=fan', INTERNAL).expect(404);
        await get(`/points/internal/spends/${spendId}`, INTERNAL).expect(400);
        await get(`/points/internal/spends/${'x'.repeat(70)}?user=fan`, INTERNAL).expect(400);
        await get(url, { 'x-points-internal': 'wrong' }).expect(401);
        const out = await spendNow('fan', 10, { type: 'boost', room: 'r' }, { doc: { live: true } });
        await post('/points/internal/refund', { spendId: out.spend.id, reason: 'Gone.' }, INTERNAL).expect(200);
        expect((await get(`/points/internal/spends/${out.spend.id}?user=fan`, INTERNAL).expect(200)).body).toMatchObject({ status: 'refunded', message: 'Gone.' });
    });

    test('balance and member reads', async () => {
        expect((await get('/points/internal/balance?user=fan', INTERNAL).expect(200)).body).toEqual({ user: 'fan', balance: POINTS_START, expiresAt: null });
        setTokenEnabled(true);
        ctx.magi.balances.set('hive:fan', 10);
        expect((await get('/points/internal/balance?user=fan', INTERNAL).expect(200)).body).toMatchObject({ onChain: 10, unminted: 0 });
        await get('/points/internal/balance?user=', INTERNAL).expect(400);
        await db().collection('channel-memberships').insertOne({ channel: 'host1', member: 'fan', active: true });
        expect((await get('/points/internal/member?channel=host1&user=fan', INTERNAL).expect(200)).body).toEqual({ channel: 'host1', user: 'fan', member: true });
        expect((await get('/points/internal/member?channel=host1&user=alice', INTERNAL).expect(200)).body.member).toBe(false);
        await get('/points/internal/member?channel=host1', INTERNAL).expect(400);
    });

    test('a spend made off-chain then refunded reads refunded with its message', async () => {
        const out = await spendNow('fan', 10, { type: 'boost', room: 'r' }, { doc: { live: true } });
        await post('/points/internal/refund', { spendId: out.spend.id, reason: 'Gone.' }, INTERNAL).expect(200);
        expect((await get(`/points/spends/${out.spend.id}`, asUser('fan')).expect(200)).body).toMatchObject({ status: 'refunded', message: 'Gone.' });
    });
});
