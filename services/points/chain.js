/**
 * The Hive writer for the points log (ported from the hangouts server,
 * lib/pointsChain.ts): custom_json `3speak_points` (or `3sp_points` once the
 * 3SP token is live, log.js) from POINTS_LOG_ACCOUNT (@threespeak-pro). Its
 * posting key (POINTS_LOG_POSTING_KEY) signs it; without one, the boost
 * wallet's active key (BOOST_PLATFORM_ACTIVE_KEY) when that is the same
 * account (BOOST_PLATFORM_ACCOUNT; a custom_json under required_auths then).
 * Null when neither is set: the ledger rows wait in Mongo until a key is set.
 */
const { PrivateKey } = require('@hiveio/dhive');
const { env } = require('./config');
const { hiveClient } = require('./hive');

function hivePointsLogWriter() {
    const account = env('POINTS_LOG_ACCOUNT', 'threespeak-pro').toLowerCase();
    if (!account) return null;
    const posting = env('POINTS_LOG_POSTING_KEY');
    const active = env('BOOST_PLATFORM_ACCOUNT').toLowerCase() === account ? env('BOOST_PLATFORM_ACTIVE_KEY') : '';
    if (!posting && !active) return null;
    const key = PrivateKey.fromString(posting || active);
    return async (json, id) => {
        const res = await hiveClient().broadcast.json({
            id,
            json,
            required_auths: posting ? [] : [account],
            required_posting_auths: posting ? [account] : [],
        }, key);
        return res.id;
    };
}

module.exports = { hivePointsLogWriter };
