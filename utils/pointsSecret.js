/**
 * The shared secret of the points server (hangouts), POINTS_AWARD_SECRET. It is
 * the only credential on the server to server points routes: PUT /promote/points
 * (routes/promote.js) and PUT /points/grant (routes/pointsGrant.js). Read per
 * request (env can be set late, and tests set it); empty means those routes do
 * not exist (404).
 */
const crypto = require('crypto');

const pointsSecret = () => (process.env.POINTS_AWARD_SECRET || '').trim();

/** Compared as digests, so the check is timing safe at any length. */
function pointsSecretOk(provided, secret) {
    const a = crypto.createHash('sha256').update(String(provided || '')).digest();
    const b = crypto.createHash('sha256').update(secret).digest();
    return crypto.timingSafeEqual(a, b);
}

module.exports = { pointsSecret, pointsSecretOk };
