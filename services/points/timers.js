/**
 * The points timers, run by ONE checker instance only (the single writer).
 *
 * The checker runs in Helsinki and in the US on the same Mongo. Routes answer
 * on both (atomic Mongo updates keep two instances safe), but anything on a
 * timer that writes shared state or broadcasts to Hive (the mint queue, the
 * chain log, the spend follower, the collect keeper, award sends, resets) runs
 * where POINTS_WRITER=true (and POINTS_ENABLED=true), nowhere else.
 *
 * Every points module registers its timers here at load; server.js calls
 * startPointsTimers() once after Mongo is connected.
 */
const { pointsWriter } = require('./config');

const timers = new Map(); // name -> { fn, intervalMs, firstMs, handle, first }
let started = false;
let logger = console.log;

function run(name) {
    const t = timers.get(name);
    if (!t || t.running) return;
    t.running = true;
    Promise.resolve()
        .then(() => t.fn())
        .catch((err) => logger(`[Points] ${name} failed: ${err && err.message ? err.message : err}`))
        .finally(() => { t.running = false; });
}

function arm(name) {
    const t = timers.get(name);
    const begin = () => {
        run(name);
        t.handle = setInterval(() => run(name), t.intervalMs);
        t.handle.unref?.();
    };
    if (t.firstMs > 0) {
        t.first = setTimeout(begin, t.firstMs);
        t.first.unref?.();
    } else {
        t.handle = setInterval(() => run(name), t.intervalMs);
        t.handle.unref?.();
    }
}

/** Add (or replace) a timer: `fn` every `intervalMs`, the first run after `firstMs`
 *  (default: after one interval). Registered after the start, it starts at once. */
function registerPointsTimer(name, fn, intervalMs, { firstMs } = {}) {
    const prev = timers.get(name);
    if (prev) { clearInterval(prev.handle); clearTimeout(prev.first); }
    timers.set(name, { fn, intervalMs, firstMs: firstMs ?? 0, handle: null, first: null, running: false });
    if (started) arm(name);
}

/** Start every registered timer, on the writer only. True when started. */
function startPointsTimers(log = console.log) {
    logger = log;
    if (started) return true;
    if (!pointsWriter()) return false;
    started = true;
    for (const name of timers.keys()) arm(name);
    log(`[Points] writer: ${timers.size} timer(s) running (${[...timers.keys()].join(', ')})`);
    return true;
}

function stopPointsTimers() {
    for (const t of timers.values()) { clearInterval(t.handle); clearTimeout(t.first); t.handle = null; t.first = null; }
    started = false;
}

const pointsTimerNames = () => [...timers.keys()];
const pointsTimersStarted = () => started;

module.exports = { registerPointsTimer, startPointsTimers, stopPointsTimers, pointsTimerNames, pointsTimersStarted, runPointsTimer: run };
