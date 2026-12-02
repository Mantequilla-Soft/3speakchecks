/**
 * "Points spent on a channel" for its supporters list (points-support), which
 * agent C's services/points/shop.js keeps (recordSupport). Core calls it for
 * transfers, points tips and the live spends hangouts completes. Lazy, so the
 * core loads without the shop; setRecordSupport overrides (tests).
 */
let override = null;
function setRecordSupport(fn) { override = fn || null; }

async function recordSupport(user, channel, points, at = Date.now()) {
    if (!channel) return undefined;
    if (override) return override(user, channel, points, at);
    let shop;
    try {
        shop = require('./shop');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && /['"]\.\/shop['"]/.test(err.message)) return undefined;
        throw err;
    }
    return typeof shop.recordSupport === 'function' ? shop.recordSupport(user, channel, points, at) : undefined;
}

/** Take back what recordSupport counted (a fast spend that failed on chain). The
 *  test override sees it as a negative amount. */
async function takeBackSupport(user, channel, points, at = Date.now()) {
    if (!channel) return undefined;
    if (override) return override(user, channel, -points, at);
    let shop;
    try {
        shop = require('./shop');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && /['"]\.\/shop['"]/.test(err.message)) return undefined;
        throw err;
    }
    return typeof shop.takeBackSupport === 'function' ? shop.takeBackSupport(user, channel, points, at) : undefined;
}

module.exports = { recordSupport, takeBackSupport, setRecordSupport };
