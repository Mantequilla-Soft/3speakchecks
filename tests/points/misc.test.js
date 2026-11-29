/**
 * The smaller points pieces: the Magi GraphQL client and the Hive log writer
 * (no network: fetch and the broadcast are stubs), the single-writer timers,
 * the config switches, optionalPointsUser, and the one-time airdrop
 * (services/points/airdrop.js) against this worker's database.
 */
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';

const express = require('express');
const request = require('supertest');
const testDb = require('../helpers/db');
const { freshPoints, resetAll } = require('./fakes');
const magiMod = require('../../services/points/magi');
const { setHiveClient } = require('../../services/points/hive');
const { hivePointsLogWriter } = require('../../services/points/chain');
const timers = require('../../services/points/timers');
const config = require('../../services/points/config');
const { optionalPointsUser, checkPointsBan } = require('../../utils/pointsAuth');
const { planAirdrop, runAirdrop } = require('../../services/points/airdrop');
const { setPointsDb } = require('../../services/points/db');
const { POINTS_START } = require('../../services/points/points');

afterAll(() => { resetAll(); timers.stopPointsTimers(); });

// A key made for these tests only (no account behind it).
const KEY = require('@hiveio/dhive').PrivateKey.fromSeed('checker-points-tests').toString();

describe('Magi over GraphQL', () => {
    const answers = [];
    beforeEach(() => {
        answers.length = 0;
        process.env.POINTS_TOKEN_GRAPHQL_URLS = 'http://127.0.0.1:1/a,http://127.0.0.1:1/b';
        jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
            const next = answers.shift();
            if (next instanceof Error) throw next;
            return { ok: next.status === undefined || next.status < 300, status: next.status ?? 200, json: async () => next.body, url, init };
        });
    });
    afterAll(() => { delete process.env.POINTS_TOKEN_GRAPHQL_URLS; });

    test('reads, the first endpoint that answers wins', async () => {
        answers.push(new Error('down'), { body: { data: { simulateContractCalls: [{ success: true, err_msg: null, ret: '{"balance":"5"}' }, { success: false, err_msg: 'msg: Nope\nfile: x', ret: 'plain' }] } } });
        const out = await magiMod.magiGraphql.read([{ action: 'balanceOf', payload: { account: 'hive:a' } }, { action: 'x', payload: {} }]);
        expect(out).toEqual([{ ok: true, ret: { balance: '5' } }, { ok: false, ret: 'plain', err: 'Nope' }]);
        const body = JSON.parse(global.fetch.mock.calls[1][1].body);
        expect(body.variables.input.calls[0]).toMatchObject({ contract_id: 'vsc1test', action: 'balanceOf', payload: '{"account":"hive:a"}' });
    });

    test('transactions: confirmed, failed with the contract message, pending, unknown', async () => {
        const tx = (status, extra = {}) => ({ body: { data: { findTransaction: [{ id: 't1', status, error: 'msg: Insufficient balance', required_auths: [], required_posting_auths: ['hive:alice'], ops: [{ type: 'call', data: { contract_id: 'vsc1test', action: 'burn', payload: '{}' } }], ...extra }] } } });
        answers.push(tx('CONFIRMED'), tx('FAILED'), tx('INCLUDED', { ops: null, required_posting_auths: null, required_auths: ['hive:x'] }), { body: { data: { findTransaction: null } } });
        expect(await magiMod.magiGraphql.tx('t1')).toEqual({ status: 'ok', caller: 'hive:alice', contract: 'vsc1test', action: 'burn', payload: '{}' });
        expect(await magiMod.magiGraphql.tx('t1')).toMatchObject({ status: 'failed', error: 'Insufficient balance' });
        expect(await magiMod.magiGraphql.tx('t1')).toMatchObject({ status: 'pending', caller: 'hive:x', contract: undefined });
        expect(await magiMod.magiGraphql.tx('t1')).toBeNull();
    });

    test("an account's RC: what is left and the most it can hold", async () => {
        answers.push({ body: { data: { getAccountRC: { account: 'hive:threespeak-pro', amount: 1568, block_height: 1, max_rcs: 41539 } } } });
        expect(await magiMod.magiGraphql.rc('hive:threespeak-pro')).toEqual({ amount: 1568, max: 41539 });
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).variables).toEqual({ account: 'hive:threespeak-pro' });
        answers.push({ body: { data: { getAccountRC: null } } });
        expect(await magiMod.magiGraphql.rc('hive:nobody')).toBeNull();
    });

    test('contract outputs by position; errors from GraphQL and HTTP', async () => {
        answers.push({ body: { data: { findContractOutput: [{ inputs: ['a', 't1'], results: [{ ok: true, ret: 'x' }, { ok: true, ret: 7 }] }] } } });
        expect(await magiMod.magiGraphql.output('t1')).toEqual({ ok: true, ret: '7' });
        answers.push({ body: { data: { findContractOutput: [] } } });
        expect(await magiMod.magiGraphql.output('t1')).toBeNull();
        answers.push({ body: { errors: [{ message: 'bad query' }] } }, { status: 502, body: {} });
        await expect(magiMod.magiGraphql.tx('t1')).rejects.toThrow('Magi GraphQL 502');
        answers.push({ body: {} }, { body: {} });
        await expect(magiMod.magiGraphql.tx('t1')).rejects.toThrow('no data');
        process.env.POINTS_TOKEN_GRAPHQL_URLS = '';
        await expect(magiMod.magiGraphql.tx('t1')).rejects.toThrow('No Magi GraphQL endpoint');
    });

    test('a contract call is a posting custom_json as the user', async () => {
        const json = jest.fn(async () => ({ id: 'tx9' }));
        setHiveClient({ broadcast: { json } });
        expect(await magiMod.magiGraphql.call('alice', KEY, 'burn', { amount: '5' }, 2000)).toBe('tx9');
        const [op] = json.mock.calls[0];
        expect(op).toMatchObject({ id: 'vsc.call', required_auths: [], required_posting_auths: ['alice'] });
        expect(JSON.parse(op.json)).toEqual({ net_id: 'vsc-mainnet', caller: 'hive:alice', contract_id: 'vsc1test', action: 'burn', payload: '{"amount":"5"}', rc_limit: 2000, intents: [] });
        expect(JSON.parse(magiMod.contractCallOp('bob', 'pay', '4|monthly', 10, 'subs1').json).payload).toBe('4|monthly');
        expect(magiMod.contractError(null)).toBe('');
        setHiveClient(null);
    });
});

describe('the Hive log writer', () => {
    afterEach(() => { for (const k of ['POINTS_LOG_ACCOUNT', 'POINTS_LOG_POSTING_KEY', 'BOOST_PLATFORM_ACCOUNT', 'BOOST_PLATFORM_ACTIVE_KEY']) delete process.env[k]; setHiveClient(null); });

    test('no key: no writer; the posting key signs under posting auths', async () => {
        expect(hivePointsLogWriter()).toBeNull();
        process.env.POINTS_LOG_ACCOUNT = '';
        process.env.POINTS_LOG_POSTING_KEY = KEY;
        expect(hivePointsLogWriter()).toBeNull();
        process.env.POINTS_LOG_ACCOUNT = 'threespeak-pro';
        const json = jest.fn(async () => ({ id: 'tx1' }));
        setHiveClient({ broadcast: { json } });
        expect(await hivePointsLogWriter()('{"v":1}', '3speak_points')).toBe('tx1');
        expect(json.mock.calls[0][0]).toEqual({ id: '3speak_points', json: '{"v":1}', required_auths: [], required_posting_auths: ['threespeak-pro'] });
    });

    test('the boost wallet\'s active key when it is the same account', async () => {
        process.env.BOOST_PLATFORM_ACCOUNT = 'threespeak-pro';
        process.env.BOOST_PLATFORM_ACTIVE_KEY = KEY;
        const json = jest.fn(async () => ({ id: 'tx2' }));
        setHiveClient({ broadcast: { json } });
        await hivePointsLogWriter()('{}', '3sp_points');
        expect(json.mock.calls[0][0]).toMatchObject({ required_auths: ['threespeak-pro'], required_posting_auths: [] });
    });

    test('the real client is made once from the mainnet endpoints', () => {
        const { hiveClient } = require('../../services/points/hive');
        expect(hiveClient()).toBe(hiveClient());
    });
});

describe('the single writer', () => {
    afterEach(() => { timers.stopPointsTimers(); delete process.env.POINTS_WRITER; delete process.env.POINTS_ENABLED; delete process.env.ENABLE_MONGO_WRITES; });

    test('only POINTS_ENABLED + POINTS_WRITER (+ writes on) runs the timers', () => {
        expect(config.pointsWriter()).toBe(false);
        expect(timers.startPointsTimers(() => {})).toBe(false);
        process.env.POINTS_ENABLED = 'true';
        expect(config.pointsEnabled()).toBe(true);
        expect(config.pointsWriter()).toBe(false);
        process.env.POINTS_WRITER = 'true';
        process.env.ENABLE_MONGO_WRITES = 'false';
        expect(config.pointsWriter()).toBe(false);
        delete process.env.ENABLE_MONGO_WRITES;
        expect(config.pointsWriter()).toBe(true);
        expect(config.envInt('NOPE_NOT_SET', 7)).toBe(7);
        process.env.POINTS_X_INT = '12';
        expect(config.envInt('POINTS_X_INT', 7, 1)).toBe(12);
        process.env.POINTS_X_INT = '0';
        expect(config.envInt('POINTS_X_INT', 7, 1)).toBe(7);
        delete process.env.POINTS_X_INT;
    });

    test('registered timers run on the writer, one run at a time, failures logged', async () => {
        jest.useFakeTimers();
        process.env.POINTS_ENABLED = 'true';
        process.env.POINTS_WRITER = 'true';
        const log = jest.fn();
        let runs = 0;
        timers.registerPointsTimer('t-ok', async () => { runs += 1; }, 1000);
        timers.registerPointsTimer('t-bad', async () => { throw new Error('boom'); }, 1000, { firstMs: 500 });
        expect(timers.startPointsTimers(log)).toBe(true);
        expect(timers.startPointsTimers(log)).toBe(true);
        expect(timers.pointsTimersStarted()).toBe(true);
        await jest.advanceTimersByTimeAsync(1000);
        expect(runs).toBe(1);
        expect(log).toHaveBeenCalledWith('[Points] t-bad failed: boom');
        timers.registerPointsTimer('t-late', async () => { runs += 10; }, 1000); // after the start: armed at once
        await jest.advanceTimersByTimeAsync(1000);
        expect(runs).toBe(12);
        timers.stopPointsTimers();
        jest.useRealTimers();
    });

    test('startPointsCore registers the core timers once', () => {
        const core = require('../../services/points/core');
        core.startPointsCore(() => {});
        core.startPointsCore(() => {});
        expect(timers.pointsTimerNames()).toEqual(expect.arrayContaining(['points-flush', 'points-sweep', 'points-mint', 'points-spends']));
        expect(typeof core.applyPointsNow).toBe('function');
        expect(typeof core.spendOnChain).toBe('function');
    });
});

describe('the supporters hand-over', () => {
    test('without agent C\'s shop module nothing is recorded, and nothing fails; an override is used', async () => {
        const support = require('../../services/points/support');
        support.setRecordSupport(null);
        await expect(support.recordSupport('fan', 'host1', 5)).resolves.toBeUndefined();
        await expect(support.recordSupport('fan', '', 5)).resolves.toBeUndefined();
        const fn = jest.fn();
        support.setRecordSupport(fn);
        await support.recordSupport('fan', 'host1', 5, 1);
        expect(fn).toHaveBeenCalledWith('fan', 'host1', 5, 1);
        support.setRecordSupport(null);
    });
});

describe('optional user and the ban check without a user', () => {
    test('no vouch: null, never a 401', async () => {
        const app = express();
        app.get('/x', optionalPointsUser, checkPointsBan, (req, res) => res.json({ user: req.pointsUser }));
        expect((await request(app).get('/x').expect(200)).body).toEqual({ user: null });
    });
});

describe('the airdrop', () => {
    const db = testDb.use();
    let ctx;
    const now = Date.now();
    beforeEach(() => {
        ctx = freshPoints();
        ctx.token.airdrop = false;
        setPointsDb(db());
        process.env.POINTS_MINTER_POSTING_KEY = 'minter-key';
    });
    afterEach(() => { setPointsDb(null); delete process.env.POINTS_MINTER_POSTING_KEY; });

    const ledgerRow = (id, user, delta, kind, ago, extra = {}) => ({ id, user, delta, kind, at: new Date(now - ago), tx: null, mint: null, ...extra });

    test('replays the ledger to the snapshot, skips the granted and unknown accounts, marks the rows pre', async () => {
        await db().collection('points-ledger').insertMany([
            ledgerRow('r1', 'alice', 500, 'watch', 10 * 60_000),
            ledgerRow('r2', 'bob', -2000, 'spend', 9 * 60_000),
            ledgerRow('r3', 'carol', 10, 'watch', 8 * 60_000),
            ledgerRow('r4', 'ghostuser', 10, 'watch', 8 * 60_000),
            ledgerRow('r5', 'alice', 40, 'watch', 30_000), // after the snapshot: minted later
        ]);
        await db().collection('points').insertOne({ user: 'alice', balance: POINTS_START + 540 });
        ctx.magi.grants.add('hive:carol');
        const plan = await planAirdrop(db(), now);
        expect(plan.rows).toEqual([['hive:alice', String(POINTS_START + 500), 'a']]);
        expect(plan.already).toEqual(['carol']);
        expect(plan.missing).toEqual(['ghostuser']);
        expect(plan.differ).toEqual([{ user: 'alice', balance: POINTS_START + 500, mongo: POINTS_START + 540 }]);
        expect(plan.batches).toHaveLength(1);
        const log = jest.fn();
        const res = await runAirdrop(db(), plan, { log, pollMs: 0 });
        expect(res).toEqual({ ok: true, marked: 4 });
        expect(ctx.magi.balances.get('hive:alice')).toBe(POINTS_START + 500);
        expect(ctx.magi.calls[0].payload.id).toMatch(/^a-/);
        expect(await db().collection('points-ledger').countDocuments({ mint: 'pre' })).toBe(4);
        expect(ctx.token.airdrop).toBe(true);
        expect((await planAirdrop(db(), now)).error).toBe('The airdrop is already done.');
    });

    test('refuses while rows after the snapshot are on the old log, with no contract, or over a batch cap', async () => {
        await db().collection('points-ledger').insertOne(ledgerRow('late', 'alice', 5, 'watch', 10_000, { tx: 'tx1' }));
        expect((await planAirdrop(db(), now)).error).toMatch(/after the snapshot are already on the old log/);
        await db().collection('points-ledger').deleteMany({});
        await db().collection('points-ledger').insertOne(ledgerRow('big', 'alice', 999_999, 'watch', 10 * 60_000));
        expect((await planAirdrop(db(), now)).error).toMatch(/more than one batch may mint/);
        jest.spyOn(ctx.magi.api, 'read').mockImplementation(async (reads) => reads.map(() => ({ ok: false })));
        expect((await planAirdrop(db(), now)).error).toMatch(/mint caps/);
        process.env.POINTS_TOKEN_CONTRACT = '';
        expect((await planAirdrop(db(), now)).error).toMatch(/POINTS_TOKEN_CONTRACT/);
        process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';
    });

    test('run: no key, the day cap, an aborted batch, no answer', async () => {
        const plan = { snapshot: new Date(now), ledgerRows: [], rows: [['hive:alice', '5', 'a']], batches: [[['hive:alice', '5', 'a']]], total: 5, dayRoom: 100 };
        process.env.POINTS_MINTER_POSTING_KEY = '';
        expect((await runAirdrop(db(), plan)).code).toBe(1);
        process.env.POINTS_MINTER_POSTING_KEY = 'minter-key';
        expect((await runAirdrop(db(), { ...plan, dayRoom: 1 })).code).toBe(2);
        ctx.magi.grants.add('hive:alice');
        expect((await runAirdrop(db(), plan, { pollMs: 0 })).code).toBe(3);
        ctx.magi.state.auto = false;
        expect((await runAirdrop(db(), plan, { pollMs: 0, waitMs: -1, sleep: async () => {} })).code).toBe(4);
    });
});
