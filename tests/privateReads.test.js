/**
 * utils/privateReads.js: who may read one account's private data (drafts, listening
 * progress, watch history, unlisted uploads, creator stats), and the switch
 * PRIVATE_READS_PROOF that decides what happens to a read without proof.
 */
const express = require('express');
const request = require('supertest');
const { hiveAccount, fakeHiveChain } = require('./helpers/hive');
const { checkPrivateRead, requirePrivateRead, proofMode, _test } = require('../utils/privateReads');

const threespeak = hiveAccount('threespeak');
const alice = hiveAccount('alice');
const vouchMessage = (user, ts, kind = 'progress') => `3speak-podcasts|${kind}-vouch|${user}|session|${ts}`;
const vouchFor = (user, { ts = Date.now(), signer = threespeak, kind = 'progress' } = {}) => ({
  'X-Points-User': user,
  'X-Points-Signature': signer.sign(vouchMessage(user, ts, kind)),
  'X-Points-Timestamp': String(ts),
});

function appWith(opts) {
  const app = express();
  app.get('/things/:user', requirePrivateRead((req) => req.params.user, opts), (req, res) => res.json({ ok: true }));
  app.get(['/a/stats', '/b/stats'], requirePrivateRead((req) => req.query.username, opts), (req, res) => res.json({ ok: true }));
  return app;
}

let warn;
beforeEach(() => {
  fakeHiveChain([threespeak, alice]);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  _test.reset();
});
afterEach(() => {
  delete process.env.PRIVATE_READS_PROOF;
  delete process.env.PRIVATE_READS_ADMINS;
  delete process.env.POINTS_INTERNAL_SECRET;
});

describe('the switch', () => {
  test.each([
    [undefined, 'log'], ['', 'log'], ['log', 'log'], ['nonsense', 'log'], ['enforce', 'enforce'], [' Enforce ', 'enforce'],
  ])('PRIVATE_READS_PROOF=%p is %s', (value, mode) => {
    if (value === undefined) delete process.env.PRIVATE_READS_PROOF;
    else process.env.PRIVATE_READS_PROOF = value;
    expect(proofMode()).toBe(mode);
  });
});

describe('enforced', () => {
  beforeEach(() => { process.env.PRIVATE_READS_PROOF = 'enforce'; });

  test('no proof is a 401 with code proof_required', async () => {
    const res = await request(appWith()).get('/things/alice').expect(401);
    expect(res.body).toEqual({ message: expect.any(String), code: 'proof_required' });
  });

  test('the vouch for exactly that account passes, any case and with an @', async () => {
    await request(appWith()).get('/things/alice').set(vouchFor('alice')).expect(200);
    await request(appWith()).get('/things/@ALICE').set(vouchFor('alice')).expect(200);
    await request(appWith()).get('/things/alice').set({ ...vouchFor('alice'), 'X-Points-User': '@Alice' }).expect(200);
  });

  test('a vouch for another account, an old one, one of another kind or one not by @threespeak is refused', async () => {
    const app = appWith();
    await request(app).get('/things/alice').set(vouchFor('bob')).expect(401);
    await request(app).get('/things/alice').set(vouchFor('alice', { ts: Date.now() - 25 * 3600 * 1000 })).expect(401);
    await request(app).get('/things/alice').set(vouchFor('alice', { kind: 'feed' })).expect(401);
    await request(app).get('/things/alice').set(vouchFor('alice', { signer: alice })).expect(401);
    await request(app).get('/things/alice').set({ ...vouchFor('alice'), 'X-Points-Signature': 'not-a-signature' }).expect(401);
  });

  test('the app key is no proof', async () => {
    await request(appWith()).get('/things/alice').set({ Authorization: `Bearer ${process.env.API_SECRET_KEY}` }).expect(401);
  });

  test('the internal secret passes for the account it names, and a wrong one never falls back to the vouch', async () => {
    process.env.POINTS_INTERNAL_SECRET = 'internal-test-secret';
    const app = appWith();
    await request(app).get('/things/alice').set({ 'x-points-internal': 'internal-test-secret', 'x-points-user': 'alice' }).expect(200);
    await request(app).get('/things/alice').set({ 'x-points-internal': 'internal-test-secret', 'x-points-user': 'bob' }).expect(401);
    await request(app).get('/things/alice').set({ ...vouchFor('alice'), 'x-points-internal': 'wrong' }).expect(401);
  });

  test('PRIVATE_READS_ADMINS read any account only where the route allows admins', async () => {
    process.env.PRIVATE_READS_ADMINS = ' Tibfox, @badadib ';
    await request(appWith({ admins: true })).get('/things/alice').set(vouchFor('tibfox')).expect(200);
    await request(appWith({ admins: true })).get('/things/alice').set(vouchFor('badadib')).expect(200);
    await request(appWith({ admins: true })).get('/things/alice').set(vouchFor('mallory')).expect(401);
    await request(appWith()).get('/things/alice').set(vouchFor('tibfox')).expect(401);
  });

  test('a route that names no account, or no valid one, answers for itself', async () => {
    await request(appWith()).get('/a/stats').expect(200);
    await request(appWith()).get('/a/stats?username=Not%20Valid').expect(200);
    await request(appWith()).get('/a/stats?username=a&username=b').expect(200);
  });

  test('refusals are logged as refused', async () => {
    await request(appWith()).get('/things/alice').expect(401);
    expect(warn).toHaveBeenCalledWith('[private-read] GET /things/:user for @alice without proof (refused)');
  });
});

describe('logged (the default)', () => {
  test('a read without proof is answered and logged once per route and account every 10 minutes', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-01T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
    try {
      const app = appWith();
      await request(app).get('/things/alice').expect(200);
      await request(app).get('/things/ALICE').expect(200);
      await request(app).get('/things/bob').expect(200);
      await request(app).get('/a/stats?username=alice').expect(200);
      await request(app).get('/b/stats?username=alice').expect(200);
      expect(warn.mock.calls.map((c) => c[0])).toEqual([
        '[private-read] GET /things/:user for @alice without proof (logged)',
        '[private-read] GET /things/:user for @bob without proof (logged)',
        '[private-read] GET /a/stats for @alice without proof (logged)',
        '[private-read] GET /b/stats for @alice without proof (logged)',
      ]);
      jest.setSystemTime(new Date('2026-12-01T12:10:01Z'));
      await request(app).get('/things/alice').expect(200);
      expect(warn).toHaveBeenCalledTimes(5);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a proven read is not logged', async () => {
    await request(appWith()).get('/things/alice').set(vouchFor('alice')).expect(200);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('checkPrivateRead', () => {
  test('a checked vouch is remembered: its signature is checked once for many reads', async () => {
    const dhive = require('@hiveio/dhive');
    const parse = jest.spyOn(dhive.Signature, 'fromString');
    const headers = vouchFor('alice');
    const req = { method: 'GET', path: '/x', headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
    expect(await checkPrivateRead(req, 'alice')).toBe('ok');
    expect(parse).toHaveBeenCalledTimes(1);
    expect(await checkPrivateRead(req, 'alice')).toBe('ok');
    expect(await checkPrivateRead(req, '@Alice')).toBe('ok');
    expect(await checkPrivateRead(req, 'bob')).toBe('logged');
    expect(parse).toHaveBeenCalledTimes(1);
  });

  test('without proof it says logged, or refused when enforced', async () => {
    const req = { method: 'GET', path: '/x', headers: {} };
    expect(await checkPrivateRead(req, 'alice')).toBe('logged');
    process.env.PRIVATE_READS_PROOF = 'enforce';
    expect(await checkPrivateRead(req, 'alice')).toBe('refused');
  });
});
