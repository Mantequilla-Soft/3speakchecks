/**
 * Public reads from a Mongo mirror in this instance's own data centre.
 *
 * Every checker instance uses one replica set. A feed makes several round trips to
 * its primary, so an instance far from the primary answers slowly however close it
 * is to the viewer: each trip costs the full distance. A replica-set member in the
 * instance's own data centre (priority 0, votes 0, tagged for example { dc: 'eu1' })
 * holds the same data a second or less behind, a few milliseconds away.
 *
 * MONGO_READ_TAGS=dc:eu1 turns this on for one instance; unset, nothing here runs.
 * When it is on:
 * - a GET or HEAD to one of the PUBLIC read paths below runs in a mirror context:
 *   its find / findOne / aggregate / countDocuments / distinct read from the member
 *   with those tags. secondaryPreferred, so the primary answers instead while that
 *   member is down, still copying, or more than MONGO_READ_MAX_STALENESS_S behind;
 * - everything else reads from the primary exactly as before: other paths, every
 *   other method, background jobs, and the feed caches' loads (utils/feedCache.js);
 * - writes always go to the primary (the driver never sends one to a secondary).
 *
 * Reading your own writes. The mirror runs behind the primary, so a read right after
 * a write could miss it. Three guards:
 * - once a request writes, or asks the podcast worker (which writes through its own
 *   connection), the rest of that request reads from the primary;
 * - after a viewer's write (any POST / PUT / PATCH / DELETE except the telemetry and
 *   batch reads in NO_STICKY), that viewer's requests read from the primary for
 *   MONGO_READ_STICKY_MS, so a video they just hid does not come back on the next
 *   feed load;
 * - feed caches load from the primary, so a set invalidated by a write is never
 *   rebuilt from a mirror that has not seen that write yet.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { clientIp } = require('./clientIp');

const context = new AsyncLocalStorage();
let active = false; // set by utils/db once a mirror read preference exists

/** "dc:eu1" or "dc:eu1,rack:2" -> { dc: 'eu1', rack: '2' }. Null when unset or malformed. */
function parseReadTags(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const tags = {};
  for (const part of s.split(',')) {
    const m = part.trim().match(/^([A-Za-z0-9_.-]+)\s*[:=]\s*([A-Za-z0-9_.-]+)$/);
    if (!m) return null;
    tags[m[1]] = m[2];
  }
  return tags;
}

// 90 s is the smallest maxStalenessSeconds the driver accepts.
const MIN_STALENESS_S = 90;
function maxStalenessSeconds(raw) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= MIN_STALENESS_S ? n : MIN_STALENESS_S;
}

function stickyMs(raw) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 10000;
}
const STICKY_MS = stickyMs(process.env.MONGO_READ_STICKY_MS);

// Public reads: lists and pages anyone can load, where a second of lag cannot show a
// viewer anything wrong. Personal and money pages (studio, wallet, Pro status,
// settings, inboxes, points, Scripts, ads, admin) are not here and stay on the primary.
const MIRROR_PATHS = [
  /^\/feeds(\/|$)/, // home, trending, new, related, discover, community, spotlight, ...
  /^\/feed\//,
  /^\/videos\/tag\//,
  /^\/shorts(\/|$)/,
  /^\/shortssorted\/?$/,
  /^\/search(\/|$)/,
  /^\/videodetails\//,
  /^\/api\/video\//,
  /^\/transcription-tags\//,
  /^\/viewer-tags\//,
  /^\/leaderboard(\/|$)/,
  /^\/playlists-feed\/?$/,
  /^\/snaps-feed\/?$/,
  /^\/snaps\/community\//,
  /^\/communities\/search\/?$/,
  /^\/community\//,
  /^\/sounds(\/|$)/,
  /^\/audio(\/|$)/,
  /^\/stories\/?$/,
  /^\/boosts\//,
  /^\/supports\//,
  /^\/derived\//,
  /^\/moments\/(user|stash|saved)\//,
  /^\/curation\//,
  /^\/helper\//,
  /^\/user\/[^/]+\/(trailer|counts)\/?$/,
  /^\/rss(\/|$)/,
  /^\/podcasts\/(latest|trending|charts|discover|search|person|feed|episode|art)(\/|$)/,
  /^\/announcements\/latest\/?$/,
  /^\/premieres\/upcoming\/?$/,
];

// Requests that change nothing a viewer then reads back, sent all the time while
// someone watches or scrolls. They must not put the viewer on the primary, or nobody
// watching a video would ever read from the mirror.
const NO_STICKY = [
  /^\/audio\/(play-start|play-beat)\/?$/,
  /^\/audio\/listen\/(start|beat)\/?$/,
  /^\/reach\/(seen|open)\/?$/,
  /^\/client-errors(\/|$)/,
  /^\/incubation\/(authors|replies\/for|likes\/for)\/?$/,
  /^\/views\/?$/,
  /^\/stream-stats\/(viewer|peak)\/?$/,
  /^\/m(\/|$)/,
  /^\/polls\/results\/?$/,
  /^\/users\/counts\/?$/,
  /^\/check-hidden\/?$/,
  /^\/podcasts\/progress(\/recent)?\/?$/,
  /^\/feeds\/continue-watching\/?$/,
];

const sticky = new Map(); // client address -> read from the primary until (ms)
const STICKY_MAX = 50000;

function rememberWrite(ip, now) {
  if (!ip || STICKY_MS <= 0) return;
  if (sticky.size >= STICKY_MAX) {
    for (const [k, until] of sticky) if (until <= now) sticky.delete(k);
    if (sticky.size >= STICKY_MAX) sticky.clear();
  }
  sticky.set(ip, now + STICKY_MS);
}

/** Express middleware: put public GETs in the mirror context, note viewers' writes. */
function mirrorReads(req, res, next) {
  if (!active) return next();
  const now = Date.now();
  if (req.method === 'GET' || req.method === 'HEAD') {
    const ip = clientIp(req);
    const until = sticky.get(ip);
    if (until !== undefined && until <= now) sticky.delete(ip);
    if (until > now || !MIRROR_PATHS.some((r) => r.test(req.path))) return next();
    return context.run({ mirror: true, wrote: false }, next);
  }
  if (req.method !== 'OPTIONS' && !NO_STICKY.some((r) => r.test(req.path))) rememberWrite(clientIp(req), now);
  return next();
}

/** True when a read made right now should go to the mirror. */
function readsFromMirror() {
  const s = context.getStore();
  return !!(active && s && s.mirror && !s.wrote);
}

/** The current request has written: its later reads go to the primary. */
function markWrite() {
  const s = context.getStore();
  if (s && s.mirror) s.wrote = true;
}

/** Run fn (and everything it awaits) with primary reads, whatever the caller's context. */
function onPrimary(fn) {
  return context.run({ mirror: false }, fn);
}

const READS = new Set(['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'distinct']);
const WRITES = new Set([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite',
  'initializeOrderedBulkOp', 'initializeUnorderedBulkOp',
]);
const writesFromPipeline = (pipeline) => Array.isArray(pipeline) && pipeline.some((s) => s && (s.$out || s.$merge));
const passThrough = (target, prop) => {
  const v = Reflect.get(target, prop, target);
  return typeof v === 'function' ? v.bind(target) : v;
};

// A collection that picks primary or mirror for each read when it is made, so a
// collection kept in a module variable still follows the request that uses it.
function routeCollection(primary, mirror) {
  return new Proxy(primary, {
    get(target, prop) {
      if (READS.has(prop)) {
        const c = readsFromMirror() ? mirror : target;
        return c[prop].bind(c);
      }
      if (prop === 'aggregate') {
        return (pipeline, options) => {
          if (writesFromPipeline(pipeline)) {
            markWrite();
            return target.aggregate(pipeline, options);
          }
          return (readsFromMirror() ? mirror : target).aggregate(pipeline, options);
        };
      }
      if (WRITES.has(prop)) markWrite();
      return passThrough(target, prop);
    },
  });
}

/** The app's Db: everything from the primary Db, except collections, which route reads. */
function routeDb(primaryDb, mirrorDb) {
  return new Proxy(primaryDb, {
    get(target, prop) {
      if (prop === 'collection') {
        return (name, options) => routeCollection(target.collection(name, options), mirrorDb.collection(name, options));
      }
      return passThrough(target, prop);
    },
  });
}

function setActive(on) {
  active = !!on;
  if (!active) sticky.clear();
}

module.exports = {
  parseReadTags, maxStalenessSeconds, stickyMs,
  mirrorReads, readsFromMirror, markWrite, onPrimary,
  routeDb, setActive,
  MIRROR_PATHS, NO_STICKY,
};
