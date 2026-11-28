/**
 * Paying memberships, paid playlists and posts with points on the checker
 * (routes/pointsMemberships.js, services/points/membershipPay.js), ported from the
 * payment part of the hangouts server's test/routes/memberships.test.ts (the chat
 * and poll perks stay in hangouts). What a channel sells is read from the
 * checker's own membership collections (the test database); Magi is a fake, the
 * points core is ./_fakeCore.js.
 */
process.env.POINTS_ENABLED = 'true';
process.env.MEMBERSHIPS_ENABLED = 'true';
process.env.POINTS_TOKEN_CONTRACT = 'vsc1test';
process.env.SUBS_CONTRACT_ID = 'vsc1subs';

jest.mock('../../services/points/points', () => require('./_fakeCore').points, { virtual: true });
jest.mock('../../services/points/ledger', () => require('./_fakeCore').ledger, { virtual: true });
jest.mock('../../services/points/token', () => require('./_fakeCore').token, { virtual: true });
jest.mock('../../services/points/magi', () => require('./_fakeCore').magi, { virtual: true });
jest.mock('../../services/points/http', () => require('./_fakeCore').http, { virtual: true });
jest.mock('../../utils/pointsAuth', () => require('./_fakeCore').auth, { virtual: true });

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const core = require('./_fakeCore');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/pointsMemberships')]);
const pay = require('../../services/points/membershipPay');

const ALICE = {
  channel: 'alice', enabled: true, color: '#ff8800', badgeName: 'Crew', shopDiscountPct: 20,
  perks: { chatOnly: true, polls: true, emotes: true, newMemberAlert: true },
  offers: [
    { offerId: 7, asset: 'token:vsc1test', intervals: [{ interval: 'monthly', price: 500 }, { interval: 'yearly', price: 5000 }] },
    { offerId: 8, asset: 'hbd', intervals: [{ interval: 'monthly', price: 3 }] },
    { offerId: 10, asset: 'token:vsc1test', intervals: [{ interval: 'daily', price: 0.5 }] },
  ],
};

// ── Magi ──────────────────────────────────────────────────────────────────
const chain = { authority: true, payError: '', pending: false, payRet: 'subscription started', noOutput: false, callError: '' };
const txs = new Map();
const magiCalls = [];
let n = 0;
const nextTx = () => (n += 1).toString(16).padStart(40, '0');
const fakeMagi = {
  async tx(id) {
    const t = txs.get(id);
    if (!t) return null;
    return chain.pending ? { status: 'pending' } : t;
  },
  async output(id) {
    if (chain.noOutput || chain.pending || !txs.has(id)) return null;
    const t = txs.get(id);
    return { ok: t.status === 'ok', ret: t.action === 'pay_offer' ? chain.payRet : 'ok' };
  },
  async call(user, _key, action, payload, _rc, contract) {
    if (!chain.authority) throw new Error('missing required posting authority');
    if (chain.callError) throw new Error(chain.callError);
    const tx = nextTx();
    const c = contract || 'vsc1test';
    magiCalls.push({ user, action, payload, contract: c });
    const failed = action === 'pay_offer' && !!chain.payError;
    txs.set(tx, {
      status: failed ? 'failed' : 'ok', ...(failed ? { error: chain.payError } : {}),
      caller: `hive:${user}`, contract: c, action, payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    return tx;
  },
};

beforeEach(async () => {
  core.reset();
  for (const u of ['fan', 'alice', 'bob']) core.state.balances.set(u, 10000);
  core.state.chainBalance = 10000;
  core.state.magiApi = fakeMagi;
  Object.assign(chain, { authority: true, payError: '', pending: false, payRet: 'subscription started', noOutput: false, callError: '' });
  txs.clear();
  magiCalls.length = 0;
  process.env.MEMBERSHIPS_ENABLED = 'true';
  process.env.SUBS_CONTRACT_ID = 'vsc1subs';
  await db().collection('channel-membership-settings').insertOne({ ...ALICE });
  await db().collection('channel-memberships').insertOne({ channel: 'alice', member: 'fan', active: true, since: new Date(Date.now() - 125 * 86400000) });
  await db().collection('paid-playlists').insertOne({ channel: 'alice', playlistId: 'pl-0000001', offerId: 9, asset: 'token:vsc1test', price: 300 });
  await db().collection('paid-posts').insertMany([
    { channel: 'alice', author: 'alice', permlink: 'secret-vlog', videoId: 'abc123', offerId: 11, asset: 'token:vsc1test', price: 250 },
    { channel: 'alice', author: 'alice', permlink: 'hbd-vlog', videoId: 'def456', offerId: 12, asset: 'hbd', price: 2 },
  ]);
});

const post = (url, who, body) => request(app).post(url).set('x-test-user', who).send(body);
const join = (who, body = {}) => post('/points/memberships/join', who, { channel: 'alice', offerId: 7, interval: 'monthly', ...body });
const buyList = (who, body = {}) => post('/points/playlists/buy', who, { channel: 'alice', playlistId: 'pl-0000001', ...body });
const buyPost = (who, body = {}) => post('/points/posts/buy', who, { author: 'alice', permlink: 'secret-vlog', ...body });
const bal = (u) => core.bal(u);
const ledgerOf = (u) => core.state.ledger.find((r) => r.user === u);
const tokenOn = () => { core.state.tokenOn = true; };

describe('GET /channels/:owner/membership', () => {
  test('what the channel offers, and your part signed in', async () => {
    const anon = await request(app).get('/channels/alice/membership').expect(200);
    expect(anon.headers['cache-control']).toBe('public, max-age=60');
    expect(anon.body).toMatchObject({ enabled: true, color: '#ff8800', badgeName: 'Crew', shopDiscountPct: 20, you: null });
    expect(anon.body.offers.map((o) => o.points)).toEqual([true, false, true]);
    const fan = await request(app).get('/channels/alice/membership').set('x-test-user', 'fan');
    expect(fan.headers['cache-control']).toBe('no-store');
    expect(fan.body.you).toEqual({ member: true, look: { color: '#ff8800', badgeName: 'Crew', months: 4 }, discountPct: 20 });
    expect((await request(app).get('/channels/alice/membership').set('x-test-user', 'bob')).body.you).toMatchObject({ member: false, discountPct: 0 });
    expect((await request(app).get('/channels/alice/membership').set('x-test-user', 'alice')).body.you).toEqual({ member: false, look: null, discountPct: 0, owner: true });
    expect((await request(app).get('/channels/bob/membership')).body).toEqual({ enabled: false, channel: 'bob' });
    expect((await request(app).get('/channels/B!/membership')).status).toBe(400);
    process.env.MEMBERSHIPS_ENABLED = 'false';
    expect((await request(app).get('/channels/alice/membership').set('x-test-user', 'fan')).body.enabled).toBe(false);
  });

  test('off while points are off', async () => {
    process.env.POINTS_ENABLED = 'false';
    expect((await request(app).get('/channels/alice/membership')).status).toBe(404);
    expect((await join('bob')).status).toBe(404);
    process.env.POINTS_ENABLED = 'true';
  });
});

describe('POST /points/memberships/join', () => {
  test('a user, not banned, a valid body', async () => {
    expect((await request(app).post('/points/memberships/join').send({ channel: 'alice', offerId: 7, interval: 'monthly' })).status).toBe(401);
    core.state.banned.add('bob');
    expect((await join('bob')).status).toBe(403);
    core.state.banned.clear();
    for (const bad of [{ channel: 'A B' }, { offerId: -1 }, { offerId: '7' }, { interval: '' }, { interval: 'x'.repeat(33) }, { payTx: 'nope' }, { approveTx: 12 }]) {
      expect((await join('bob', bad)).status).toBe(400);
    }
  });

  test('token off: 409 token_required, nothing signed', async () => {
    const res = await join('bob');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('token_required');
    expect(magiCalls).toHaveLength(0);
  });

  test('memberships off: 404', async () => {
    tokenOn();
    process.env.MEMBERSHIPS_ENABLED = 'false';
    const res = await join('bob');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('off');
  });

  test('token on: approve then pay_offer, both as the user; the points leave the payer', async () => {
    tokenOn();
    const res = await join('bob');
    expect(res.status).toBe(201);
    expect(magiCalls).toEqual([
      { user: 'bob', action: 'approve', payload: { spender: 'contract:vsc1subs', amount: '500' }, contract: 'vsc1test' },
      { user: 'bob', action: 'pay_offer', payload: '7|monthly', contract: 'vsc1subs' },
    ]);
    expect(res.body.payment).toMatchObject({ status: 'ok', amount: 500, type: 'membership', channel: 'alice', interval: 'monthly' });
    expect(res.body.message).toBe('You are a member of @alice. Your perks start within a few minutes.');
    expect(res.body.balance).toBe(9500);
    // A new subscription's first interval goes straight to the creator (the contract says so).
    expect(bal('alice')).toBe(10500);
    expect(ledgerOf('alice')).toMatchObject({ delta: 500, kind: 'transfer', ref: 'bob', mint: 'chain' });
    expect(ledgerOf('bob')).toMatchObject({ delta: -500, kind: 'transfer', ref: 'member:alice', mint: 'chain' });
    // GET /points/spends/:id (agent A) shows it through memberPayStatus + payView.
    const d = await pay.memberPayStatus('bob', res.body.payment.id);
    expect(pay.payView(d)).toMatchObject({ status: 'ok', type: 'membership', amount: 500 });
    expect(await pay.memberPayStatus('fan', res.body.payment.id)).toBeNull();
    const row = await db().collection('points-membership-pays').findOne({ id: res.body.payment.id });
    expect(row).toMatchObject({ user: 'bob', kind: 'join', channel: 'alice', signedBy: 'server', status: 'ok', creatorPaid: true });
  });

  test('a top-up waits in the contract: only the payer moves; reactivated pays the creator', async () => {
    tokenOn();
    chain.payRet = 'subscription topped up';
    expect((await join('bob')).status).toBe(201);
    expect(bal('bob')).toBe(9500);
    expect(bal('alice')).toBe(10000);
    chain.payRet = 'subscription reactivated';
    expect((await join('fan')).status).toBe(201);
    expect(bal('alice')).toBe(10500);
  });

  test('waits for the contract answer before it settles a membership; none in ten minutes: the creator is not credited', async () => {
    tokenOn();
    chain.noOutput = true;
    const plan = await pay.planJoin('bob', { channel: 'alice', offerId: 7, interval: 'monthly' });
    const res = await pay.payWithPoints('bob', plan, { waitMs: 0 });
    expect(res.state).toBe('pending');
    expect(bal('bob')).toBe(10000);
    chain.noOutput = false;
    await pay.memberPayTick();
    expect(bal('bob')).toBe(9500);
    expect(bal('alice')).toBe(10500);

    chain.noOutput = true;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const late = await pay.payWithPoints('fan', plan, { waitMs: 0 });
    await pay.memberPayTick(Date.now() + 11 * 60 * 1000);
    expect((await pay.memberPayStatus('fan', late.payment.id)).status).toBe('ok');
    expect(bal('fan')).toBe(9500);
    expect(bal('alice')).toBe(10500);
    expect(warn).toHaveBeenCalled();
  });

  test('without posting authority: the wallet signs the approve, then the pay', async () => {
    tokenOn();
    chain.authority = false;
    const first = await join('bob');
    expect(first.status).toBe(428);
    expect(first.body).toMatchObject({ code: 'sign', txField: 'approveTx', step: 'approve' });
    const approveOp = JSON.parse(first.body.op[1].json);
    expect(approveOp).toMatchObject({ contract_id: 'vsc1test', action: 'approve', caller: 'hive:bob' });
    expect(JSON.parse(approveOp.payload)).toEqual({ spender: 'contract:vsc1subs', amount: '500' });
    const approveTx = nextTx();
    txs.set(approveTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: JSON.stringify({ spender: 'contract:vsc1subs', amount: '500' }) });
    const second = await join('bob', { approveTx });
    expect(second.status).toBe(428);
    expect(second.body).toMatchObject({ code: 'sign', txField: 'payTx', step: 'pay', approveTx });
    expect(JSON.parse(second.body.op[1].json)).toMatchObject({ contract_id: 'vsc1subs', action: 'pay_offer', payload: '7|monthly', caller: 'hive:bob' });
    const payTx = nextTx();
    txs.set(payTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1subs', action: 'pay_offer', payload: '7|monthly' });
    const done = await join('bob', { approveTx, payTx });
    expect(done.status).toBe(201);
    expect(done.body.payment.id).toBe(`mp-${payTx}`);
    expect(bal('bob')).toBe(9500);
    // The same pay transaction pays once.
    const again = await join('bob', { approveTx, payTx });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('used');
    expect(bal('bob')).toBe(9500);
  });

  test('a wallet approve that failed or is something else is refused', async () => {
    tokenOn();
    const failed = nextTx();
    txs.set(failed, { status: 'failed', error: 'no allowance', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: '{}' });
    expect((await join('bob', { approveTx: failed })).body).toMatchObject({ code: 'invalid', message: 'no allowance' });
    const other = nextTx();
    txs.set(other, { status: 'ok', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: JSON.stringify({ spender: 'contract:other', amount: '500' }) });
    expect((await join('bob', { approveTx: other })).body.message).toBe('That transaction is not this payment.');
    const junk = nextTx();
    txs.set(junk, { status: 'ok', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: 'not json' });
    expect((await join('bob', { approveTx: junk })).status).toBe(400);
  });

  test('a transaction that is not this payment is refused', async () => {
    tokenOn();
    const payTx = nextTx();
    txs.set(payTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1subs', action: 'pay_offer', payload: '7|yearly' });
    const res = await join('bob', { payTx });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid');
  });

  test('not enough points on chain, a failed pay, a non-points offer, a fraction, your own channel', async () => {
    tokenOn();
    core.state.chainBalance = 100;
    const poor = await join('bob');
    expect(poor.status).toBe(400);
    expect(poor.body.code).toBe('insufficient');
    expect(magiCalls).toHaveLength(0);
    core.state.chainBalance = 10000;
    chain.payError = 'offer is paused';
    const failed = await join('bob');
    expect(failed.status).toBe(400);
    expect(failed.body).toMatchObject({ code: 'failed', message: 'offer is paused' });
    expect(bal('bob')).toBe(10000);
    chain.payError = 'insufficient allowance';
    expect((await join('bob', { interval: 'yearly' })).body.code).toBe('insufficient');
    chain.payError = '';
    expect((await join('bob', { offerId: 8 })).body.code).toBe('not_points');
    expect((await join('bob', { offerId: 10, interval: 'daily' })).body.code).toBe('invalid');
    expect((await join('bob', { interval: 'weekly' })).body.code).toBe('invalid');
    expect((await join('bob', { offerId: 99 })).body.code).toBe('no_offer');
    expect((await join('bob', { channel: 'carol' })).body.code).toBe('not_found');
    expect((await join('alice')).body.code).toBe('own');
  });

  test('Magi does not answer, no signer, or the authority removed between the calls', async () => {
    tokenOn();
    core.state.chainDown = true;
    expect((await join('bob')).status).toBe(503);
    core.state.chainDown = false;
    chain.callError = 'node down';
    expect((await join('bob')).status).toBe(503);
    chain.callError = '';
    core.state.signerKey = '';
    expect((await join('bob')).body).toMatchObject({ code: 'sign', txField: 'approveTx' });
    core.state.tokenConfigured = false;
    expect((await join('bob')).status).toBe(503);
    core.state.tokenConfigured = true;
    core.state.signerKey = 'signer-key';
    // The approve is out; the posting authority goes before the pay.
    const plan = await pay.planJoin('bob', { channel: 'alice', offerId: 7, interval: 'monthly' });
    chain.pending = true;
    const res = await pay.payWithPoints('bob', plan, { waitMs: 0 });
    chain.pending = false;
    chain.authority = false;
    expect(await pay.advancePay(res.payment)).toBe('failed');
    expect((await pay.memberPayStatus('bob', res.payment.id)).error).toMatch(/posting authority was removed/);
  });

  test('pending: answered 202, followed in the background, polled like a spend', async () => {
    tokenOn();
    chain.pending = true;
    const plan = await pay.planJoin('bob', { channel: 'alice', offerId: 7, interval: 'yearly' });
    const res = await pay.payWithPoints('bob', plan, { waitMs: 0 });
    expect(res.state).toBe('pending');
    const { id } = res.payment;
    expect(pay.payView(await pay.memberPayStatus('bob', id))).toMatchObject({ status: 'sent', type: 'membership', amount: 5000 });
    // A second server-signed try while it runs is refused.
    expect((await join('bob', { interval: 'yearly' })).body.code).toBe('busy');
    // The route answers 202 while Magi is slow.
    const slow = await join('fan');
    expect(slow.status).toBe(202);
    expect(slow.body).toMatchObject({ pending: true, spendId: expect.stringMatching(/^mp-/) });
    chain.pending = false;
    await pay.memberPayTick();
    await pay.memberPayTick();
    expect((await pay.memberPayStatus('bob', id)).status).toBe('ok');
    expect(bal('bob')).toBe(5000);
    expect(magiCalls.filter((c) => c.user === 'bob').map((c) => c.action)).toEqual(['approve', 'pay_offer']);
  });

  test('a payment never confirmed is given up after an hour', async () => {
    tokenOn();
    chain.pending = true;
    const plan = await pay.planJoin('bob', { channel: 'alice', offerId: 7, interval: 'monthly' });
    const res = await pay.payWithPoints('bob', plan, { waitMs: 0 });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await pay.memberPayTick(Date.now() + 61 * 60 * 1000);
    expect((await pay.memberPayStatus('bob', res.payment.id)).status).toBe('unknown');
    expect(bal('bob')).toBe(10000);
    expect(await pay.advancePay({ status: 'ok' })).toBe('ok');
  });

  test('the follower does nothing without the token or the subs contract', async () => {
    core.state.tokenConfigured = false;
    await expect(pay.memberPayTick()).resolves.toBeUndefined();
    process.env.SUBS_CONTRACT_ID = '';
    expect(pay.subsContract()).toBe('');
    await expect(pay.payWithPoints('bob', { kind: 'join' })).rejects.toMatchObject({ status: 503 });
  });
});

describe('POST /points/playlists/buy', () => {
  test('only members of the channel; the price goes straight to the creator', async () => {
    tokenOn();
    const no = await buyList('bob');
    expect(no.status).toBe(403);
    expect(no.body).toMatchObject({ code: 'members_only', channel: 'alice', join: true });
    const res = await buyList('fan');
    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({ type: 'playlist', playlistId: 'pl-0000001', amount: 300, status: 'ok' });
    expect(res.body.message).toBe('The playlist is yours. It unlocks within a few minutes.');
    expect(magiCalls[1]).toEqual({ user: 'fan', action: 'pay_offer', payload: '9', contract: 'vsc1subs' });
    expect(bal('fan')).toBe(9700);
    expect(bal('alice')).toBe(10300);
    expect(ledgerOf('fan')).toMatchObject({ ref: 'playlist:pl-0000001' });
  });

  test('a second buy of the same playlist is refused', async () => {
    tokenOn();
    await db().collection('playlist-purchases').insertOne({ playlistId: 'pl-0000001', channel: 'alice', buyer: 'fan', at: new Date() });
    const res = await buyList('fan');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_bought');
    expect(magiCalls).toHaveLength(0);
  });

  test('not for sale, not in points, your own, bad input, token off', async () => {
    tokenOn();
    expect((await buyList('fan', { playlistId: 'nope' })).status).toBe(404);
    expect((await buyList('fan', { channel: 'bob' })).status).toBe(404);
    expect((await buyList('alice')).body.code).toBe('own');
    expect((await buyList('fan', { playlistId: 'bad id!' })).status).toBe(400);
    expect((await buyList('fan', { channel: 5 })).status).toBe(400);
    await db().collection('paid-playlists').updateOne({}, { $set: { asset: 'hbd' } });
    expect((await buyList('fan')).body.code).toBe('not_points');
    core.state.tokenOn = false;
    expect((await buyList('fan')).body.code).toBe('token_required');
  });

  test('the database does not answer: nothing is paid', async () => {
    tokenOn();
    jest.spyOn(require('../../utils/db'), 'getDb').mockReturnValue(undefined);
    expect((await buyList('fan')).status).toBe(503);
    expect((await buyPost('fan')).status).toBe(503);
    jest.restoreAllMocks();
    const { planPlaylist } = pay;
    // Known playlist, then the member check fails.
    const M = require('../../services/points/memberships');
    jest.spyOn(M, 'membershipCheck').mockRejectedValueOnce(new Error('down'));
    await expect(planPlaylist('fan', { channel: 'alice', playlistId: 'pl-0000001' })).rejects.toMatchObject({ status: 503 });
    jest.spyOn(M, 'purchases').mockRejectedValueOnce(new Error('down'));
    await expect(planPlaylist('fan', { channel: 'alice', playlistId: 'pl-0000001' })).rejects.toMatchObject({ status: 503 });
    jest.spyOn(M, 'paidPlaylist').mockRejectedValueOnce(new Error('down'));
    await expect(planPlaylist('fan', { channel: 'alice', playlistId: 'pl-0000001' })).rejects.toMatchObject({ status: 503 });
    await expect(planPlaylist('fan', { channel: 'alice' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('POST /points/posts/buy', () => {
  test('anyone but the author buys it once; the price goes straight to the author', async () => {
    tokenOn();
    const res = await buyPost('bob');
    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({ type: 'post', author: 'alice', permlink: 'secret-vlog', amount: 250, status: 'ok' });
    expect(res.body.message).toBe('The video is yours. It unlocks within a few minutes.');
    expect(magiCalls).toEqual([
      { user: 'bob', action: 'approve', payload: { spender: 'contract:vsc1subs', amount: '250' }, contract: 'vsc1test' },
      { user: 'bob', action: 'pay_offer', payload: '11', contract: 'vsc1subs' },
    ]);
    expect(bal('bob')).toBe(9750);
    expect(bal('alice')).toBe(10250);
    expect(ledgerOf('bob')).toMatchObject({ delta: -250, ref: 'post:alice/secret-vlog', mint: 'chain' });
  });

  test('a second buy of the same post is refused, by its video id or its permlink', async () => {
    tokenOn();
    await db().collection('post-purchases').insertOne({ videoId: 'abc123', channel: 'alice', buyer: 'bob', at: new Date() });
    expect((await buyPost('bob')).body.code).toBe('already_bought');
    expect((await buyPost('bob', { permlink: 'abc123' })).body.code).toBe('already_bought');
    expect((await buyPost('fan')).status).toBe(201);
    expect(magiCalls.map((c) => c.user)).toEqual(['fan', 'fan']);
  });

  test('not for sale, not in points, your own, bad input, token off', async () => {
    tokenOn();
    const off = await buyPost('bob', { permlink: 'members-vlog' });
    expect(off.status).toBe(404);
    expect(off.body.code).toBe('not_for_sale');
    expect((await buyPost('bob', { permlink: 'hbd-vlog' })).body.code).toBe('not_points');
    const own = await buyPost('alice');
    expect(own.status).toBe(400);
    expect(own.body.code).toBe('own');
    expect((await buyPost('bob', { permlink: 'Bad Link' })).status).toBe(400);
    expect((await buyPost('bob', { author: 'A B' })).status).toBe(400);
    await expect(pay.planPost('bob', { author: 'alice' })).rejects.toMatchObject({ status: 400 });
    core.state.tokenOn = false;
    const t = await buyPost('bob');
    expect(t.status).toBe(409);
    expect(t.body.code).toBe('token_required');
    expect(magiCalls).toHaveLength(0);
  });

  test('without posting authority: the wallet signs approve, then pay', async () => {
    tokenOn();
    chain.authority = false;
    const first = await buyPost('bob');
    expect(first.status).toBe(428);
    expect(first.body.txField).toBe('approveTx');
    const approveTx = nextTx();
    txs.set(approveTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: JSON.stringify({ spender: 'contract:vsc1subs', amount: '250' }) });
    const second = await buyPost('bob', { approveTx });
    expect(second.body).toMatchObject({ txField: 'payTx' });
    expect(JSON.parse(second.body.op[1].json)).toMatchObject({ contract_id: 'vsc1subs', action: 'pay_offer', payload: '11' });
    const payTx = nextTx();
    txs.set(payTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1subs', action: 'pay_offer', payload: '11' });
    expect((await buyPost('bob', { approveTx, payTx })).status).toBe(201);
    expect(bal('alice')).toBe(10250);
  });

  test('a pay transaction id that is no transaction id', async () => {
    tokenOn();
    const plan = await pay.planPost('bob', { author: 'alice', permlink: 'secret-vlog' });
    await expect(pay.payWithPoints('bob', plan, { payTx: 'zz' })).rejects.toMatchObject({ status: 400 });
    await expect(pay.payWithPoints('bob', plan, { approveTx: 'zz' })).rejects.toMatchObject({ status: 400 });
  });
});
