/**
 * Share & earn with 3Speak Points (owner, 2026-12-20): put points into a video's
 * pool. Works like promoting with points (services/points/promote.js):
 *
 *   token on   the user burns the points first (spendOnChain); the 'share-pool'
 *              completer below books them into the pool once the burn is good.
 *              A completer that throws (the creator refuses pools from others by
 *              now, the video is gone) refunds the points.
 *   token off  the Mongo balance pays, the booking follows at once, and the
 *              points come back when it is turned down.
 *
 * Everything is checked BEFORE the burn (checkPointsFunding), so a pool that
 * cannot take the points costs nothing. Sharers are paid, and the unused part
 * refunded, in points by the settlement (services/shareBounties.js).
 * The spend's ledger ref is 'share:<author>/<permlink>'.
 */
const crypto = require('crypto');
const dbModule = require('../utils/db');
const sb = require('./shareBounties');
const { applyPointsNow, spendPoints } = require('./points/points');
const { PointsSpendError, registerSpendCompleter, registerSpendUndo, spendOnChain, tokenLive } = require('./points/token');

const shareRef = (author, permlink) => `share:${author}/${permlink}`;

function getDbOrThrow() {
  const db = dbModule.getDb();
  if (!db) throw new PointsSpendError(503, 'unavailable', 'Share & earn cannot take points right now. Try again in a minute.');
  return db;
}

/**
 * Put `amount` of the user's points into the pool of author/permlink
 * ({ user, author, permlink, amount, burnTx? }): { outcome, balance }, or
 * { pending: true, spendId }. Throws ShareFundError (nothing spent) or
 * PointsSpendError.
 */
async function fundWithPoints(input) {
  if (!sb.CONFIG.enabled) throw new sb.ShareFundError(404, 'not_found', 'Not found');
  const user = String(input.user).toLowerCase();
  const author = String(input.author).toLowerCase();
  const permlink = String(input.permlink).toLowerCase();
  const amount = Number(input.amount);
  const db = getDbOrThrow();
  await sb.checkPointsFunding(db, { user, author, permlink, amount });
  const ref = shareRef(author, permlink);

  if (await tokenLive()) {
    const purpose = { type: 'share-pool', room: ref, author, permlink };
    const res = await spendOnChain(user, amount, purpose, { burnTx: input.burnTx, fast: true });
    if (res.state === 'pending') return { pending: true, spendId: res.spend.id };
    return { outcome: (res.result && res.result.outcome) || 'topped_up', balance: res.balance };
  }

  const balance = await spendPoints(user, amount, ref);
  if (balance === null) throw new PointsSpendError(400, 'insufficient', 'You do not have that many points.');
  try {
    const { outcome } = await sb.creditPointsFunding(db, { spendId: `m-${crypto.randomBytes(8).toString('hex')}`, from: user, amount, author, permlink });
    return { outcome, balance: balance };
  } catch (err) {
    // Not booked: give the points back.
    await applyPointsNow(new Map([[user, amount]]), 'refund', ref).catch(() => undefined);
    if (err instanceof sb.ShareFundError) throw err;
    throw new PointsSpendError(503, 'unavailable', 'The points could not go into the pool. Your points are back.');
  }
}

// A confirmed burn: into the pool under the spend id. A throw refunds the points.
registerSpendCompleter('share-pool', async (spend) => {
  const p = spend.purpose;
  if (p.type !== 'share-pool') throw new Error('Not a Share & earn pool.');
  return sb.creditPointsFunding(getDbOrThrow(), { spendId: spend.id, from: spend.user, amount: spend.amount, author: p.author, permlink: p.permlink });
});

// A fast answer whose burn then failed on chain: the points leave the pool again.
registerSpendUndo('share-pool', async (spend) => {
  await sb.undoPointsFunding(getDbOrThrow(), spend.id);
});

module.exports = { fundWithPoints, shareRef };
