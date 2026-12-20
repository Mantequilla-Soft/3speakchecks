/**
 * Put 3Speak Points into a video's Share & earn pool (services/shareBountyPoints.js).
 *
 *   POST /share-bounties/fund-points { author, permlink, amount, burnTx? } (points user + ban, 10/min)
 *        201 { ok, outcome: 'opened' | 'topped_up', balance }; 202 { pending, spendId }
 *        (poll GET /points/spends/:id); 4xx { message, code }: invalid, no_such_video,
 *        creator_declined, not_open_to_pools, below_the_minimum, or a points spend error.
 *
 * Same auth, burn and answers as promoting with points (routes/pointsPromote.js).
 */
const express = require('express');
const { pointsGate, requirePointsSpender, checkPointsBan, pointsLimiter } = require('../utils/pointsAuth');
const { sendSpendError, sendSpendPending } = require('../services/points/http');
const { PointsSpendError } = require('../services/points/token');
const sb = require('../services/shareBounties');
const { fundWithPoints } = require('../services/shareBountyPoints');

const router = express.Router();

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

router.post('/share-bounties/fund-points', pointsGate, pointsLimiter(10), requirePointsSpender, checkPointsBan, async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (typeof b.author !== 'string' || !ACCOUNT_RE.test(b.author)) return res.status(400).json({ message: 'author must be a Hive account', code: 'invalid' });
  if (typeof b.permlink !== 'string' || !PERMLINK_RE.test(b.permlink)) return res.status(400).json({ message: 'permlink is not a permlink', code: 'invalid' });
  if (!Number.isInteger(b.amount) || b.amount < 1) return res.status(400).json({ message: 'amount must be a whole number of points', code: 'invalid' });
  if (b.burnTx !== undefined && (typeof b.burnTx !== 'string' || !/^[0-9a-fA-F]{40}$/.test(b.burnTx))) return res.status(400).json({ message: 'burnTx must be a transaction id', code: 'invalid' });
  try {
    const out = await fundWithPoints({ user: req.pointsUser, author: b.author, permlink: b.permlink, amount: b.amount, burnTx: b.burnTx });
    if (out.pending) return sendSpendPending(res, out.spendId);
    return res.status(201).json({ ok: true, outcome: out.outcome, balance: out.balance });
  } catch (err) {
    if (err instanceof sb.ShareFundError) return res.status(err.status).json({ message: err.message, code: err.code });
    if (err instanceof PointsSpendError) return sendSpendError(res, err);
    console.error('POST /share-bounties/fund-points error:', err && err.message);
    return res.status(500).json({ message: 'internal', code: 'internal' });
  }
});

module.exports = router;
