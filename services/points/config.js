/**
 * 3Speak Points switches, read per call (tests and late env changes see the new
 * value). Names only here; the values live in the environment.
 *
 *   POINTS_ENABLED   'true' turns the points routes on (404 otherwise) and lets
 *                    a writer run the points timers. Default off.
 *   POINTS_WRITER    'true' on exactly ONE checker instance: only that one runs
 *                    the timers (mint queue, chain log, collect keeper, award
 *                    sends, resets). Routes answer on every instance; Mongo's
 *                    atomic updates keep them safe side by side.
 */
const env = (name, fallback = '') => {
    const v = process.env[name];
    return v === undefined || v === null ? fallback : String(v).trim();
};

const envInt = (name, fallback, min = 0) => {
    const n = Math.floor(Number(process.env[name]));
    return Number.isFinite(n) && n >= min && process.env[name] !== '' && process.env[name] !== undefined ? n : fallback;
};

const pointsEnabled = () => env('POINTS_ENABLED').toLowerCase() === 'true';

/** The one instance that runs the points timers (and only while Mongo writes are on). */
const pointsWriter = () => pointsEnabled()
    && env('POINTS_WRITER').toLowerCase() === 'true'
    && env('ENABLE_MONGO_WRITES').toLowerCase() !== 'false';

module.exports = { env, envInt, pointsEnabled, pointsWriter };
