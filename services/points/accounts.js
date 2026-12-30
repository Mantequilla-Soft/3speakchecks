/**
 * Which names are Hive accounts. Points are for Hive accounts only: somebody
 * warming up (a handle, no Hive account yet) never gets any (owner 2026-12-30),
 * and points for a name nobody registered could never be put on chain.
 */
const { hiveClient } = require('./hive');

const BATCH = 100;
/** Somebody may register the name any time, so a "no" is kept only briefly. */
const MISSING_TTL_MS = 10 * 60 * 1000;

const known = new Set();      // an account never goes away
const missing = new Map();    // name -> when it was looked up

/** The accounts that exist on Hive, asked fresh for every name not known yet. Throws when Hive cannot be read. */
async function existingAccounts(users) {
    const ask = users.filter((u) => !known.has(u));
    for (let i = 0; i < ask.length; i += BATCH) {
        const found = await hiveClient().database.getAccounts(ask.slice(i, i + BATCH));
        for (const a of found) known.add(a.name);
    }
    return new Set(users.filter((u) => known.has(u)));
}

/**
 * For earnings: a function telling for each of `users` 'yes', 'no' (no Hive
 * account: no points) or 'unknown' (Hive cannot be read: not paid now, the
 * sender tries again). Never throws.
 */
async function hiveAccountCheck(users, now = Date.now()) {
    for (const [u, at] of missing) if (now - at >= MISSING_TTL_MS) missing.delete(u);
    const ask = [...new Set(users)].filter((u) => !known.has(u) && !missing.has(u));
    if (ask.length) {
        try {
            const found = await existingAccounts(ask);
            for (const u of ask) if (!found.has(u)) missing.set(u, now);
        } catch { /* neither known nor missing: unknown */ }
    }
    return (u) => (known.has(u) ? 'yes' : missing.has(u) ? 'no' : 'unknown');
}

/** Tests. */
function resetKnownAccounts() { known.clear(); missing.clear(); }

module.exports = { existingAccounts, hiveAccountCheck, resetKnownAccounts, MISSING_TTL_MS };
