/**
 * The few collection calls the points shop (services/points/shop.js) and its
 * neighbours make, so the same code runs on Mongo and, in tests or without a
 * database, in memory. Ported from hangouts lib/shopDb.ts.
 *
 * The memory side understands what the shop uses and nothing more: filters of
 * equal values, `$in`, `$nin`, `$ne`, `$lt`/`$lte`/`$gt`/`$gte`, and `$exists`;
 * updates of `$set`, `$inc`, `$unset`, `$push`, `$pull` and `$setOnInsert`;
 * sorting on top-level fields.
 *
 * A Col has: insertOne(doc) -> bool (false on a duplicate key), findOne(filter),
 * find(filter, { sort, limit }), count(filter), update(filter, update, { upsert })
 * -> the document after the update or null, deleteOne(filter) -> bool.
 */
const dbModule = require('../../utils/db');

const get = (doc, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), doc);

function setPath(doc, path, value) {
    const keys = path.split('.');
    let o = doc;
    for (const k of keys.slice(0, -1)) {
        if (!o[k] || typeof o[k] !== 'object') o[k] = {};
        o = o[k];
    }
    o[keys[keys.length - 1]] = value;
}

function unsetPath(doc, path) {
    const keys = path.split('.');
    const parent = keys.length === 1 ? doc : get(doc, keys.slice(0, -1).join('.'));
    if (parent && typeof parent === 'object') delete parent[keys[keys.length - 1]];
}

const cmp = (a, b) => {
    const x = a instanceof Date ? a.getTime() : a;
    const y = b instanceof Date ? b.getTime() : b;
    if (x === y) return 0;
    if (x === undefined || x === null) return -1;
    if (y === undefined || y === null) return 1;
    return x < y ? -1 : 1;
};
const same = (a, b) => (Array.isArray(a) ? a.some((v) => cmp(v, b) === 0) : cmp(a, b) === 0);

function matches(doc, filter) {
    return Object.entries(filter).every(([path, want]) => {
        const have = get(doc, path);
        if (want && typeof want === 'object' && !(want instanceof Date) && !Array.isArray(want)) {
            return Object.entries(want).every(([op, v]) => {
                switch (op) {
                    case '$in': return v.some((x) => same(have, x));
                    case '$nin': return !v.some((x) => same(have, x));
                    case '$ne': return !same(have, v);
                    case '$lt': return have !== undefined && cmp(have, v) < 0;
                    case '$lte': return have !== undefined && cmp(have, v) <= 0;
                    case '$gt': return have !== undefined && cmp(have, v) > 0;
                    case '$gte': return have !== undefined && cmp(have, v) >= 0;
                    case '$exists': return (have !== undefined) === !!v;
                    default: throw new Error(`memory collection: ${op} is not supported`);
                }
            });
        }
        return same(have, want);
    });
}

function applyUpdate(doc, update, inserting) {
    for (const [op, fields] of Object.entries(update)) {
        for (const [path, v] of Object.entries(fields)) {
            switch (op) {
                case '$set': setPath(doc, path, v); break;
                case '$setOnInsert': if (inserting) setPath(doc, path, v); break;
                case '$inc': setPath(doc, path, (get(doc, path) || 0) + v); break;
                case '$unset': unsetPath(doc, path); break;
                case '$push': setPath(doc, path, [...(get(doc, path) || []), v]); break;
                case '$pull': setPath(doc, path, (get(doc, path) || []).filter((x) => !same(x, v))); break;
                default: throw new Error(`memory collection: ${op} is not supported`);
            }
        }
    }
}

const clone = (v) => structuredClone(v);
const duplicate = () => Object.assign(new Error('duplicate key'), { code: 11000 });

/** `unique`: field sets that may appear once (like a unique index). The docs are on `.docs`. */
function memoryCol(unique = []) {
    const docs = [];
    const clash = (d, skip) => unique.some((keys) => docs.some((o) => o !== skip
        && keys.every((k) => get(o, k) !== undefined && cmp(get(o, k), get(d, k)) === 0)));
    const sorted = (list, sort) => (sort
        ? [...list].sort((a, b) => {
            for (const [k, dir] of Object.entries(sort)) { const c = cmp(get(a, k), get(b, k)); if (c) return c * dir; }
            return 0;
        })
        : list);
    return {
        docs,
        async insertOne(doc) { if (clash(doc)) return false; docs.push(clone(doc)); return true; },
        async findOne(filter) { const d = docs.find((x) => matches(x, filter)); return d ? clone(d) : null; },
        async find(filter, opts = {}) {
            const list = sorted(docs.filter((x) => matches(x, filter)), opts.sort);
            return clone(opts.limit ? list.slice(0, opts.limit) : list);
        },
        async count(filter) { return docs.filter((x) => matches(x, filter)).length; },
        async update(filter, update, opts = {}) {
            const d = docs.find((x) => matches(x, filter));
            if (d) {
                const next = clone(d);
                applyUpdate(next, update, false);
                if (clash(next, d)) throw duplicate();
                Object.assign(d, next);
                for (const k of Object.keys(d)) if (!(k in next)) delete d[k];
                return clone(d);
            }
            if (!opts.upsert) return null;
            const fresh = {};
            for (const [k, v] of Object.entries(filter)) {
                if (!k.startsWith('$') && (typeof v !== 'object' || v === null || v instanceof Date)) setPath(fresh, k, v);
            }
            applyUpdate(fresh, update, true);
            if (clash(fresh)) throw duplicate();
            docs.push(fresh);
            return clone(fresh);
        },
        async deleteOne(filter) {
            const i = docs.findIndex((x) => matches(x, filter));
            if (i < 0) return false;
            docs.splice(i, 1);
            return true;
        },
    };
}

const strip = (d) => {
    if (!d) return null;
    const { _id, ...rest } = d; // eslint-disable-line no-unused-vars
    return rest;
};

/**
 * The same calls on the checker's Mongo collection `name`, with its indexes made
 * once ({ keys, unique?, expireAfterSeconds? }). Without a connected database
 * (a script, a test that did not connect) a memory collection stands in.
 */
function mongoCol(name, indexes = []) {
    let ready = null;
    const fallback = memoryCol(indexes.filter((i) => i.unique).map((i) => Object.keys(i.keys)));
    const col = () => (ready = ready || (async () => {
        const db = dbModule.getDb();
        if (!db) { ready = null; return null; }
        const c = db.collection(name);
        for (const i of indexes) {
            await c.createIndex(i.keys, {
                ...(i.unique ? { unique: true } : {}),
                ...(i.expireAfterSeconds !== undefined ? { expireAfterSeconds: i.expireAfterSeconds } : {}),
            }).catch(() => undefined);
        }
        return c;
    })());
    return {
        name,
        async insertOne(doc) {
            const c = await col();
            if (!c) return fallback.insertOne(doc);
            try { await c.insertOne({ ...doc }); return true; } catch (err) {
                if (err && err.code === 11000) return false;
                throw err;
            }
        },
        async findOne(filter) {
            const c = await col();
            return c ? strip(await c.findOne(filter)) : fallback.findOne(filter);
        },
        async find(filter, opts = {}) {
            const c = await col();
            if (!c) return fallback.find(filter, opts);
            let cur = c.find(filter);
            if (opts.sort) cur = cur.sort(opts.sort);
            if (opts.limit) cur = cur.limit(opts.limit);
            return (await cur.toArray()).map(strip);
        },
        async count(filter) {
            const c = await col();
            return c ? c.countDocuments(filter) : fallback.count(filter);
        },
        async update(filter, update, opts = {}) {
            const c = await col();
            if (!c) return fallback.update(filter, update, opts);
            const res = await c.findOneAndUpdate(filter, update, { returnDocument: 'after', upsert: !!opts.upsert });
            return strip(res);
        },
        async deleteOne(filter) {
            const c = await col();
            if (!c) return fallback.deleteOne(filter);
            return (await c.deleteOne(filter)).deletedCount > 0;
        },
    };
}

module.exports = { memoryCol, mongoCol };
