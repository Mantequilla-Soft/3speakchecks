/**
 * The points core in one place: every module other points code builds on
 * (balances, ledger, chain log, 3SP token, transfers, live earnings), and
 * startPointsCore() for server.js.
 *
 *   const core = require('./services/points/core');
 *   core.applyPointsNow(new Map([['alice', 10]]), 'login');
 *
 * Each file can be required on its own as well (services/points/points.js, ...).
 */
const config = require('./config');
const log = require('./log');
const ledger = require('./ledger');
const points = require('./points');
const magi = require('./magi');
const chain = require('./chain');
const token = require('./token');
const transfer = require('./transfer');
const live = require('./live');
const http = require('./http');
const support = require('./support');
const timers = require('./timers');
const outside = require('./outside');

let started = false;
/**
 * Hook the chain writer up and register the core timers with timers.js (they
 * run only where POINTS_WRITER=true, see startPointsTimers):
 *   points-flush   every POINTS_BATCH_MIN: expire due balances, log rows to Hive
 *   points-mint    every minute: the 3SP mint queue
 *   points-spends  every 10 s: pending burns, orphaned stakes, live spends nobody completed
 *   points-sweep   every 10 min: the in-memory caps of past days
 *   points-outside every minute: 3SP moved on Magi outside 3Speak (outside.js)
 */
function startPointsCore(logFn = console.log) {
    if (started) return;
    started = true;
    const writer = chain.hivePointsLogWriter();
    ledger.setPointsLogWriter(writer);
    if (!writer && config.pointsWriter()) logFn('[Points] no POINTS_LOG_POSTING_KEY: ledger rows wait in Mongo for the chain log');
    token.startPointsToken(logFn);
    outside.startPointsOutside(logFn);
    timers.registerPointsTimer('points-flush', () => points.flushPoints(), points.POINTS_BATCH_MIN * 60_000);
    timers.registerPointsTimer('points-sweep', () => points.sweepPoints(), 10 * 60_000);
}

module.exports = {
    ...log, ...ledger, ...points, ...magi, ...chain, ...token, ...transfer, ...live, ...http, ...support,
    registerPointsTimer: timers.registerPointsTimer,
    startPointsTimers: timers.startPointsTimers,
    pointsEnabled: config.pointsEnabled,
    pointsWriter: config.pointsWriter,
    startPointsCore,
};
