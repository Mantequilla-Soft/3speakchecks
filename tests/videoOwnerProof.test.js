/**
 * utils/videoOwnerProof.js: the owner's proof on the video change routes.
 * Real signatures from a throwaway key standing in for @threespeak's posting key.
 */
jest.mock('../utils/hiveAuth', () => {
  const dhive = require('@hiveio/dhive');
  const pub = dhive.PrivateKey.fromSeed('test-threespeak-posting').createPublic().toString();
  return {
    verifyDelegateVouch: jest.fn(async ({ message, signature, delegates }) => {
      const recovered = dhive.Signature.fromString(signature)
        .recover(dhive.cryptoUtils.sha256(Buffer.from(message, 'utf8'))).toString();
      return { ok: delegates.includes('threespeak') && recovered === pub, signer: 'threespeak' };
    }),
  };
});

const dhive = require('@hiveio/dhive');
const { videoOwnerGate, proveVideoOwner, videoOwnerMessage } = require('../utils/videoOwnerProof');

const KEY = dhive.PrivateKey.fromSeed('test-threespeak-posting');
const OTHER = dhive.PrivateKey.fromSeed('someone-else');
const signWith = (key, fields, timestamp = Date.now()) => ({
  signature: key.sign(dhive.cryptoUtils.sha256(Buffer.from(videoOwnerMessage({ ...fields, timestamp }), 'utf8'))).toString(),
  timestamp,
});
const FIELDS = { action: 'listing', owner: 'alice', permlink: 'abc12345' };

afterEach(() => { delete process.env.VIDEO_OWNER_PROOF; jest.restoreAllMocks(); });

describe('proveVideoOwner', () => {
  test('a proof for this action, owner and permlink holds', async () => {
    expect(await proveVideoOwner(signWith(KEY, FIELDS), FIELDS)).toBe(true);
  });

  test.each([
    ['another action', { action: 'nsfw' }],
    ['another owner', { owner: 'mallory' }],
    ['another video', { permlink: 'zzz99999' }],
  ])('a proof for %s does not', async (_label, change) => {
    expect(await proveVideoOwner(signWith(KEY, FIELDS), { ...FIELDS, ...change })).toBe(false);
  });

  test('signed by any other key does not', async () => {
    expect(await proveVideoOwner(signWith(OTHER, FIELDS), FIELDS)).toBe(false);
  });

  test('older than 10 minutes, or from the future, does not', async () => {
    expect(await proveVideoOwner(signWith(KEY, FIELDS, Date.now() - 11 * 60 * 1000), FIELDS)).toBe(false);
    expect(await proveVideoOwner(signWith(KEY, FIELDS, Date.now() + 5 * 60 * 1000), FIELDS)).toBe(false);
    expect(await proveVideoOwner(signWith(KEY, FIELDS, Date.now() - 9 * 60 * 1000), FIELDS)).toBe(true);
  });

  test.each([
    ['nothing', undefined],
    ['a string', 'sig'],
    ['no signature', { timestamp: Date.now() }],
    ['a broken signature', { signature: 'not-a-signature', timestamp: Date.now() }],
    ['a timestamp that is not a number', { signature: 'x', timestamp: 'now' }],
  ])('%s is no proof', async (_label, proof) => {
    expect(await proveVideoOwner(proof, FIELDS)).toBe(false);
  });

  test('an owner or permlink that could blur the message is never proven', async () => {
    expect(await proveVideoOwner(signWith(KEY, { ...FIELDS, owner: 'al|ce' }), { ...FIELDS, owner: 'al|ce' })).toBe(false);
    expect(await proveVideoOwner(signWith(KEY, { ...FIELDS, permlink: 'a|b' }), { ...FIELDS, permlink: 'a|b' })).toBe(false);
  });
});

describe('videoOwnerGate', () => {
  const run = async (body) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    const next = jest.fn();
    await videoOwnerGate('listing')({ body }, res, next);
    return { res, next };
  };
  const valid = () => ({ owner: 'alice', permlink: 'abc12345', listed: false, ownerProof: signWith(KEY, FIELDS) });

  test('log (the default): a change without a proof goes through, and is logged', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { res, next } = await run({ owner: 'alice', permlink: 'abc12345', listed: false });
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('listing on @alice/abc12345 with no owner proof (log)'));
  });

  test('enforce: refused without a valid proof', async () => {
    process.env.VIDEO_OWNER_PROOF = 'enforce';
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { res, next } = await run({ owner: 'alice', permlink: 'abc12345', listed: false });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'owner_proof_required' });

    const forged = await run({ ...valid(), owner: 'bob' });
    expect(forged.res.statusCode).toBe(403);
  });

  test('enforce: a valid proof goes through, quietly', async () => {
    process.env.VIDEO_OWNER_PROOF = 'enforce';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { next } = await run(valid());
    expect(next).toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test('off: nothing is checked', async () => {
    process.env.VIDEO_OWNER_PROOF = 'off';
    const { next } = await run({ owner: 'alice', permlink: 'abc12345' });
    expect(next).toHaveBeenCalled();
  });
});
