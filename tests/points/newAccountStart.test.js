/**
 * New accounts start at 0 points (owner 2026-11-30), accounts from before keep
 * the 1000 they started with (services/points/points.js accountStarts): the
 * stores, the mint's welcome grant, a spend with too few points and the wallet
 * route. Runs with the live default, not the 1000 the other points tests use
 * (tests/setup/env.js).
 */
delete process.env.POINTS_NEW_ACCOUNT_START;
process.env.POINTS_SPEND_WAIT_MS = '0';
process.env.POINTS_ENABLED = 'true';
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';
process.env.POINTS_MINTER_POSTING_KEY = 'minter-key';
process.env.POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { freshPoints, resetAll } = require('./fakes');
const pts = require('../../services/points/points');
const { setLedgerStore, newRow } = require('../../services/points/ledger');
const { buildMintBatch, mintTick, spendOnChain, PointsSpendError } = require('../../services/points/token');

const { POINTS_START, POINTS_NEW_ACCOUNT_START, accountStarts, setPointsStore } = pts;
const purpose = { type: 'boost', room: 'r1', message: 'hi', recipient: 'host', minUsd: 0 };

afterAll(resetAll);

test('the defaults: a new account starts at 0, the accounts from before at 1000', () => {
    expect(POINTS_NEW_ACCOUNT_START).toBe(0);
    expect(POINTS_START).toBe(1000);
});

describe('in memory', () => {
    let points;
    beforeEach(() => { ({ points } = freshPoints()); });

    test('a new account has 0, earns from 0 and cannot spend what it does not have', async () => {
        expect(await points.get('newbie')).toBe(0);
        expect(await points.details('newbie')).toEqual({ balance: 0, expiresAt: null });
        await points.apply(new Map([['newbie', 10]]));
        expect(await points.get('newbie')).toBe(10);
        expect(await points.spend('newbie', 11)).toBeNull();
        expect(await points.spend('newbie', 4)).toBe(6);
        expect(await points.spend('stranger', 1)).toBeNull();
    });

    test('an account from before keeps its start; the starts tell them apart', async () => {
        points.balances.set('oldie', 1200); // a balance from before 2026-11-30
        await points.apply(new Map([['newbie', 5], ['oldie', 5]]));
        expect(await points.get('oldie')).toBe(1205);
        expect(await accountStarts(['oldie', 'newbie', 'Nobody'])).toEqual(new Map([['oldie', 1000], ['newbie', 0], ['nobody', 0]]));
    });
});

describe('the mint', () => {
    let magi;
    let points;
    let ledger;
    let token;
    beforeEach(() => { ({ magi, points, ledger, token } = freshPoints({ accounts: ['oldie', 'newbie'] })); });

    const earn = async (user, delta) => {
        await points.apply(new Map([[user, delta]]));
        await ledger.insert([newRow(user, delta, 'watch', Date.now())]);
    };

    test('only an account from before gets the 1000 welcome grant; a new one gets just what it earned', async () => {
        points.balances.set('oldie', 1000); // started with 1000, nothing on chain yet
        await earn('oldie', 20);
        await earn('newbie', 30);
        await mintTick();
        expect(magi.calls).toHaveLength(1);
        expect(magi.calls[0].payload.to).toEqual([
            ['hive:oldie', '1000', 'g'],
            ['hive:oldie', '20', 'w'],
            ['hive:newbie', '30', 'w'],
        ]);
        // Mongo and the chain agree for both.
        expect(magi.balances.get('hive:oldie')).toBe(await points.get('oldie'));
        expect(magi.balances.get('hive:newbie')).toBe(await points.get('newbie'));
    });

    test('a grant request from a new account is done without a batch', async () => {
        await token.requestGrant('newbie');
        expect(await buildMintBatch({ room: 50_000 })).toBeNull();
        expect(await token.grantRequests()).toEqual([]);
    });

    test('too few on chain: a new account asks for no grant, only its earnings', async () => {
        await earn('newbie', 300);
        const err = await spendOnChain('newbie', 2500, purpose).catch((e) => e);
        expect(err).toBeInstanceOf(PointsSpendError);
        expect(err.extra).toEqual({ onChain: 0, unminted: 300 });
        expect(await token.grantRequests()).toEqual([]);
        expect(await token.mintRequests()).toEqual(['newbie']);
        // An account from before still waits for its 1000.
        points.balances.set('oldie', 1000);
        const old = await spendOnChain('oldie', 2500, purpose).catch((e) => e);
        expect(old.extra).toEqual({ onChain: 0, unminted: 1000 });
        expect(await token.grantRequests()).toEqual(['oldie']);
    });

    test('nothing earned at all: a plain "not that many points"', async () => {
        const err = await spendOnChain('newbie', 10, purpose).catch((e) => e);
        expect(err.message).toBe('You do not have that many points.');
    });
});

describe('in Mongo', () => {
    const db = testDb.use();
    beforeEach(() => { freshPoints(); setPointsStore(null); setLedgerStore(null); });

    test('a new row records start 0; a row from before keeps no start and its balance', async () => {
        const s = pts.pointsStore();
        await db().collection('points').insertOne({ user: 'oldie', balance: 1400 });
        expect(await s.get('newbie')).toBe(0);
        expect(await s.details('newbie')).toEqual({ balance: 0, expiresAt: null });
        await s.apply(new Map([['newbie', 25], ['oldie', 25]]));
        expect(await s.spend('stranger', 5)).toBeNull();
        const rows = await db().collection('points').find({}, { projection: { _id: 0, user: 1, balance: 1, start: 1 } }).sort({ user: 1 }).toArray();
        expect(rows).toEqual([
            { user: 'newbie', balance: 25, start: 0 },
            { user: 'oldie', balance: 1425 },
            { user: 'stranger', balance: 0, start: 0 },
        ]);
        expect(await s.startsOf(['newbie', 'oldie', 'nobody'])).toEqual(new Map([['newbie', 0], ['oldie', 1000], ['nobody', 0]]));
        expect(await s.spend('newbie', 20)).toBe(5);
        expect((await db().collection('points').findOne({ user: 'newbie' })).start).toBe(0);
    });

    test('an expiry puts a new account back at 0 and one from before at 1000', async () => {
        const s = pts.pointsStore();
        const past = new Date(Date.now() - 1000);
        await db().collection('points').insertMany([
            { user: 'oldie', balance: 1400, expiresAt: past },
            { user: 'newbie', balance: 80, start: 0, expiresAt: past },
        ]);
        const gone = await s.expire(Date.now(), 10);
        expect(gone.sort((a, b) => a.user.localeCompare(b.user))).toEqual([
            { user: 'newbie', balance: 80, start: 0 },
            { user: 'oldie', balance: 1400, start: 1000 },
        ]);
        expect(await s.get('newbie')).toBe(0);
        expect(await s.get('oldie')).toBe(1000);
    });
});

describe('the wallet route', () => {
    const app = buildApp(['/', require('../../routes/points')], ['/', require('../../routes/pointsChannel')]);
    let ctx;
    beforeEach(() => { ctx = freshPoints({ token: false, accounts: ['newbie', 'oldie'] }); });

    test('says where this account started', async () => {
        ctx.points.balances.set('oldie', 1000);
        const get = (u) => request(app).get(`/users/${u}/points`).set('X-Forwarded-For', `10.7.0.${u.length}`).expect(200);
        expect((await get('newbie')).body).toMatchObject({ balance: 0, start: 0 });
        expect((await get('oldie')).body).toMatchObject({ balance: 1000, start: 1000 });
    });
});
