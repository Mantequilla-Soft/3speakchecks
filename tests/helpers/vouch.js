/**
 * The session vouch the site sends for a signed-in account (utils/progressVouch.js,
 * utils/pointsAuth.js resolvePointsUser), signed by a fake @threespeak:
 *
 *   beforeEach(() => trustThreespeak());
 *   await request(app).post('/x').set(vouchHeaders('alice')).send(...);
 *
 * trustThreespeak() puts @threespeak on the fake chain (tests/helpers/hive.js);
 * jest's restoreMocks undoes it after each test, so call it in a beforeEach.
 */
const { hiveAccount, fakeHiveChain } = require('./hive');

const threespeak = hiveAccount('threespeak');
const mallory = hiveAccount('mallory-signer');

const trustThreespeak = () => fakeHiveChain([threespeak]);

/** X-Points-* headers for `user`. `signer: mallory` is a key @threespeak does not hold. */
function vouchHeaders(user, { ts = Date.now(), signer = threespeak, kind = 'progress' } = {}) {
  return {
    'X-Points-User': user,
    'X-Points-Signature': signer.sign(`3speak-podcasts|${kind}-vouch|${user}|session|${ts}`),
    'X-Points-Timestamp': String(ts),
  };
}

/**
 * Run `fn` with CLAIMED_USER_PROOF set to `mode`, collecting the
 * `[claimed-user]` lines it logs. Restores the switch and the log state after.
 */
async function withProofMode(mode, fn) {
  const { resetClaimedUserLog } = require('../../utils/claimedUser');
  const before = process.env.CLAIMED_USER_PROOF;
  if (mode === undefined) delete process.env.CLAIMED_USER_PROOF;
  else process.env.CLAIMED_USER_PROOF = mode;
  resetClaimedUserLog();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const lines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[claimed-user]'));
  try {
    return await fn(lines);
  } finally {
    warn.mockRestore();
    resetClaimedUserLog();
    if (before === undefined) delete process.env.CLAIMED_USER_PROOF;
    else process.env.CLAIMED_USER_PROOF = before;
  }
}

module.exports = { threespeak, mallory, trustThreespeak, vouchHeaders, withProofMode };
