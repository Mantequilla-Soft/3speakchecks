/**
 * The points commerce timers (shop, promotions, memberships), registered with
 * the single-writer gate (services/points/timers.js) when this file loads; the
 * commerce routes require it. They run only on the ONE checker instance with
 * POINTS_ENABLED=true and POINTS_WRITER=true (server.js startPointsTimers):
 *
 *   points-shop-sweep      every minute: held shop orders nobody decided on in time
 *   points-member-pays     every 10 seconds: open membership payments
 *   points-member-collect  every minute: open collects, and every
 *                          POINTS_MEMBERSHIP_COLLECT_MIN minutes a new collect run
 *
 * Requiring it also loads every shop item and the 'shop' and 'promote' spend
 * completers, so a burn confirmed by the writer's spend follower finds them.
 */
const { registerPointsTimer } = require('./timers');
const { sweepShop } = require('./shopItems');
require('./promote');
const { memberPayTick } = require('./membershipPay');
const { collectTick } = require('./membershipCollect');

const COMMERCE_TIMERS = ['points-shop-sweep', 'points-member-pays', 'points-member-collect'];

registerPointsTimer('points-shop-sweep', () => sweepShop(), 60 * 1000);
registerPointsTimer('points-member-pays', () => memberPayTick(), 10 * 1000);
registerPointsTimer('points-member-collect', () => collectTick(), 60 * 1000);

module.exports = { COMMERCE_TIMERS };
