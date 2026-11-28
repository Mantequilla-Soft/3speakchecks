/**
 * How a points spend answers over HTTP (the SDK and the site read these):
 * ported from the hangouts server's routes/pointsToken.ts.
 */

/** A spend that could not go through: `code` says what to do (sign: the op is
 *  in `op`; insufficient: `onChain`, `unminted`). */
function sendSpendError(res, err) {
    return res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
}

/** A spend still waiting for Magi: the client polls GET /points/spends/:id. */
function sendSpendPending(res, spendId) {
    return res.status(202).json({
        pending: true,
        spendId,
        message: 'Your points are being spent. It goes through as soon as that is confirmed.',
    });
}

module.exports = { sendSpendError, sendSpendPending };
