/**
 * The points collections on the checker's Mongo (utils/db.js), each with its
 * indexes made once per connection. Null while no database is connected: the
 * stores then fall back to memory, as the hangouts server did without Mongo.
 */
const { getDb } = require('../../utils/db');

let dbOverride = null;
/** Scripts with a client of their own (scripts/points-airdrop.js) point the stores at it. */
function setPointsDb(db) { dbOverride = db || null; }

/** `build(db)` makes the handles and their indexes; the result is cached per db object. */
function lazyCollections(build) {
    let forDb = null;
    let pending = null;
    return async function collections() {
        const db = dbOverride || getDb();
        if (!db) return null;
        if (forDb !== db || !pending) {
            forDb = db;
            pending = build(db).catch((err) => { pending = null; throw err; });
        }
        return pending;
    };
}

/** createIndex that never fails a request (an index that exists differently stays). */
const ensureIndex = (col, spec, opts = {}) => col.createIndex(spec, opts).catch(() => undefined);

/** A duplicate key error (a unique index said no). */
const isDuplicate = (err) => !!err && (err.code === 11000 || (Array.isArray(err.writeErrors) && err.writeErrors.length > 0
    && err.writeErrors.every((e) => (e.code ?? (e.err && e.err.code)) === 11000)));

module.exports = { lazyCollections, ensureIndex, isDuplicate, setPointsDb };
