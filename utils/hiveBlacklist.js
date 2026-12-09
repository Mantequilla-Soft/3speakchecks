/**
 * Accounts on @hiveio's Hive blacklist are hidden from ALL of 3Speak (owner,
 * 2026-12-03). At first only the frontend did this; since 2026-12-09 the checker
 * does it as well, so every client of this API gets the same answers, and the
 * 3Speak app reads the list from here (GET /hive-blacklist) instead of asking Hive.
 *
 * The list is Hive's own: bridge.get_follow_list { observer: 'hiveio',
 * follow_type: 'blacklisted' }. One answer holds the whole list; the method takes
 * no limit or start (38 names on 2026-12-09).
 *
 * Where it applies, without touching each route:
 *   - utils/hiddenCreators.js folds the names into the hidden-creators set, so
 *     whatever hides a hidden creator hides them too: feeds, search, leaderboards,
 *     profiles, watch pages, boosts, tips, share pools and points awards.
 *   - utils/commentMutes.js folds them into the comment mutelist, so their comments
 *     are removed (not folded away behind "Show") and never counted.
 *
 * Readers never wait on Hive: they get the names held now, and a list older than
 * HIVE_BLACKLIST_TTL_MS starts a reload in the background. A failed answer keeps
 * the previous list, and so does an EMPTY one: a node that is reindexing answers []
 * and must not un-hide everyone. Until Hive first answers, SEED applies. Nothing
 * here throws.
 *
 * HIVE_BLACKLIST_OBSERVER='' turns all of it off (the test setup does).
 */
const { hiveRpcCall } = require('./hive');
const { HIVE_BLACKLIST_OBSERVER, HIVE_BLACKLIST_TTL_MS } = require('./config');

// The list as of 2026-12-09, so a fresh process hides them before Hive answers.
// The live list replaces it entirely, removals included.
const SEED = [
  'airdrop-notice', 'airdrop.notice', 'airdroprewards', 'akinventor', 'alol',
  'bemybaby', 'bunker.hive', 'communityrewards', 'daimusic95', 'danielito19',
  'der.prophet', 'dianypds', 'dreeyorr', 'grecki-bazar-ewy', 'hellene8',
  'hive-notice', 'hive-reward', 'hive.airdrop', 'hive.airdrops', 'hive.blog.reward',
  'hive.notice', 'hiveblock.reward', 'iscrak', 'jessica-khol', 'juanvelez',
  'juwel2018', 'karenb54', 'kcd', 'king.saviour', 'laestacion', 'loyalty.reward',
  'mencho', 'paul.robert', 'smogg', 'sps.airdrop', 'sps.rewards', 'stefany0720',
  'wahacoce',
];

// After a failed load, the next read may try again this much later (not at once).
const RETRY_MS = 60 * 1000;

const HIVE_RE = /^[a-z][a-z0-9.-]{2,15}$/;

/** A Hive account name, lowercased and without '@', or '' when it isn't one. */
function normalize(u) {
  const s = String(u || '').trim().replace(/^@/, '').toLowerCase();
  return HIVE_RE.test(s) ? s : '';
}

const enabled = () => !!HIVE_BLACKLIST_OBSERVER;

function initialState() {
  return {
    set: new Set(enabled() ? SEED : []),
    loadedAt: 0,   // when Hive last answered with a list (0: the seed is in force)
    triedAt: 0,    // when the last load started
    version: 0,    // goes up each time the names change
    inflight: null,
  };
}

let state = initialState();

async function load(rpc) {
  const result = await rpc('bridge.get_follow_list', {
    observer: HIVE_BLACKLIST_OBSERVER, follow_type: 'blacklisted',
  });
  if (!Array.isArray(result)) {
    console.warn('[hiveBlacklist] no answer from any Hive node, keeping the previous list');
    return state.set;
  }
  const next = new Set(result.map((r) => normalize(r && r.name)).filter(Boolean));
  if (next.size === 0) {
    console.warn('[hiveBlacklist] Hive answered an empty list, keeping the previous one');
    return state.set;
  }
  const same = next.size === state.set.size && [...next].every((n) => state.set.has(n));
  if (!same) {
    state.set = next;
    state.version += 1;
  }
  state.loadedAt = Date.now();
  return state.set;
}

/**
 * Read the list from Hive now (one load at a time). Resolves to the names held
 * afterwards; never rejects. `rpc` is for tests.
 */
function refresh({ rpc = hiveRpcCall } = {}) {
  if (!enabled()) return Promise.resolve(state.set);
  if (state.inflight) return state.inflight;
  state.triedAt = Date.now();
  state.inflight = load(rpc)
    .catch((e) => {
      console.warn('[hiveBlacklist] load failed, keeping the previous list:', e && e.message);
      return state.set;
    })
    .finally(() => { state.inflight = null; });
  return state.inflight;
}

// A stale list starts a reload in the background; the caller doesn't wait for it.
function kick() {
  if (!enabled() || state.inflight) return;
  const now = Date.now();
  if (state.loadedAt && now - state.loadedAt < HIVE_BLACKLIST_TTL_MS) return;
  if (now - state.triedAt < RETRY_MS) return;
  refresh();
}

/** The listed names (lowercased Set) held now. Starts a reload when stale. */
function blacklistedSet() {
  kick();
  return state.set;
}

/** Is this one account on the list? */
function isBlacklisted(username) {
  const n = normalize(username);
  return !!n && blacklistedSet().has(n);
}

/** Goes up each time the names change, so a cache built on them knows to rebuild. */
const version = () => state.version;

/** What GET /hive-blacklist answers. */
function snapshot() {
  const names = [...blacklistedSet()].sort();
  return {
    observer: HIVE_BLACKLIST_OBSERVER || null,
    names,
    source: !enabled() ? 'off' : (state.loadedAt ? 'hive' : 'seed'),
    updatedAt: state.loadedAt ? new Date(state.loadedAt).toISOString() : null,
  };
}

let timer = null;
/** Load now, then keep the list fresh even in a process that reads it rarely. */
function start() {
  if (!enabled()) return;
  refresh();
  if (!timer) {
    timer = setInterval(kick, Math.max(RETRY_MS, Math.floor(HIVE_BLACKLIST_TTL_MS / 4)));
    if (timer.unref) timer.unref(); // never keeps the process alive
  }
}

/** Test hook: back to the seed, nothing loaded. */
function reset() {
  if (timer) { clearInterval(timer); timer = null; }
  state = initialState();
}

module.exports = {
  blacklistedSet, isBlacklisted, version, snapshot, refresh, start, normalize,
  SEED,
  _test: { reset },
};
