/**
 * Web push plumbing: VAPID setup, the subscription store, and one sender.
 *
 * Subscriptions are keyed by (username, endpoint) — one row per browser, so a
 * person on a phone and a laptop gets both. The endpoint IS the address; it is
 * issued by the browser's own push service and is unguessable, which is what
 * makes a dead or hijacked row uninteresting to an attacker.
 *
 * ON AUTH: subscribe takes the username at face value, with no signature. That
 * is a deliberate call, not an oversight. The only thing a forged subscription
 * buys you is receiving "someone you follow posted a video" for an account that
 * isn't yours — and Hive following lists are PUBLIC on-chain, as is every video
 * we would announce. There is no private information in the payload to leak, so
 * a signing prompt on a notifications toggle would cost real friction to protect
 * nothing. If the payload ever carries something non-public (a DM, a payout, a
 * moderation notice) this has to become a signed endpoint first — see
 * utils/hiveAuth.js `verifyHiveAuthority`, which is what routes/verify.js uses.
 *
 * Chat pushes ("@x sent you a message") ARE non-public, so they only go to
 * subscriptions marked `verified`: saved with the session vouch (routes/push.js
 * proofFor) proving the browser belongs to the account. An unproven subscribe
 * still gets everything else, never chat.
 *
 * Bounds, so subscriptions under names nobody proved cannot crowd out real ones:
 *   - an endpoint must be on a known browser push service (PUSH_SERVICE_HOSTS);
 *   - one account keeps at most MAX_BROWSERS_PER_ACCOUNT browsers: a new one
 *     pushes out the least recently seen unverified browser first, and an
 *     unverified newcomer never pushes out a verified one (it is refused);
 *   - one browser (endpoint) holds at most MAX_ACCOUNTS_PER_BROWSER accounts,
 *     the least recently seen one goes;
 *   - the workers walk verified accounts first (listSubscribers).
 */
const webpush = require('web-push');
const { getDb } = require('./db');

const COLLECTION = 'push-subscriptions';
const PREFS_COLLECTION = 'push-prefs';

// What a person can be notified about. Kept here rather than in the route so the
// worker and the API can never disagree about which kinds exist.
const KINDS = [
  // from the platform: a creator you follow published something
  'videos', 'shorts', 'audio',
  // a creator you follow went live (services/liveNotify.js)
  'live',
  // an outside podcast you follow on the Podcasts tab has a new episode
  'podcasts',
  // from Hive itself: things that happened to YOU
  'replies', 'mentions', 'follows', 'votes', 'reblogs',
  // SnapieChat: a chat message to you (routes/push.js POST /chat-event)
  'chat',
];

// On by default, EXCEPT the two that scale with a post's success rather than
// with anything the reader did. One popular video is dozens of votes and
// reblogs, and a phone buzzing thirty times is how someone learns to turn
// notifications off altogether.
const DEFAULT_PREFS = {
  videos: true, shorts: true, audio: true, live: true, podcasts: true,
  replies: true, mentions: true, follows: true,
  votes: false, reblogs: false,
  chat: true,
};

const MAX_BROWSERS_PER_ACCOUNT = 10;
const MAX_ACCOUNTS_PER_BROWSER = 5;

// The push services browsers subscribe through (Chrome, Edge, Firefox, Safari and
// the browsers built on them). An endpoint anywhere else is not a browser's.
const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com', 'android.googleapis.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
];

/** Is this endpoint on a known push service (the host, or a subdomain of it)? */
function knownPushService(endpoint) {
  let host;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    host = url.hostname.toLowerCase();
  } catch (_) {
    return false;
  }
  return PUSH_SERVICE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@3speak.tv';

const configured = !!(PUBLIC_KEY && PRIVATE_KEY);
if (configured) webpush.setVapidDetails(SUBJECT, PUBLIC_KEY, PRIVATE_KEY);
else console.warn('[push] VAPID keys missing — push endpoints will report unconfigured');

function isConfigured() { return configured; }
function publicKey() { return PUBLIC_KEY; }

async function ensureIndexes() {
  if (!configured) return;
  const col = getDb().collection(COLLECTION);
  await col.createIndex({ username: 1, endpoint: 1 }, { unique: true });
  await col.createIndex({ username: 1 });
  await col.createIndex({ endpoint: 1 });
}

/**
 * `verified`: this save came with the session vouch. A later unproven save of
 * the same browser keeps the mark (only that browser knows its endpoint).
 * Resolves to true when the row is kept, false when the account already holds
 * MAX_BROWSERS_PER_ACCOUNT verified browsers and this unverified one was not kept.
 */
async function saveSubscription({ username, subscription, userAgent, verified = false }) {
  const col = getDb().collection(COLLECTION);
  const now = new Date();
  const $set = {
    username,
    endpoint: subscription.endpoint,
    keys: subscription.keys,
    userAgent: String(userAgent || '').slice(0, 200),
    updatedAt: now,
  };
  const $setOnInsert = { createdAt: now };
  if (verified) Object.assign($set, { verified: true, verifiedAt: now });
  else $setOnInsert.verified = false;
  const saved = await col.findOneAndUpdate(
    { username, endpoint: subscription.endpoint },
    { $set, $setOnInsert },
    { upsert: true, returnDocument: 'after', projection: { _id: 1 } },
  );
  const id = saved && (saved._id || (saved.value && saved.value._id));
  await trimBrowser(col, subscription.endpoint, id);
  return trimAccount(col, username, id);
}

const seenAt = (r) => (r.updatedAt ? new Date(r.updatedAt).getTime() : 0);

/** Keep the account's newest browsers, unverified ones going first. True if `keepId` stays. */
async function trimAccount(col, username, keepId) {
  const rows = await col.find({ username }, { projection: { verified: 1, updatedAt: 1 } }).toArray();
  if (rows.length <= MAX_BROWSERS_PER_ACCOUNT) return true;
  const isNew = (r) => keepId && String(r._id) === String(keepId);
  // Unverified before verified; within each, least recently seen first. The row
  // just saved is the most recent, so it only goes when nothing else may.
  const order = rows.slice().sort((a, b) => (Number(!!a.verified) - Number(!!b.verified))
    || (Number(isNew(a)) - Number(isNew(b))) || (seenAt(a) - seenAt(b)));
  const drop = order.slice(0, rows.length - MAX_BROWSERS_PER_ACCOUNT);
  await col.deleteMany({ _id: { $in: drop.map((r) => r._id) } });
  return !drop.some(isNew);
}

/** One browser, at most MAX_ACCOUNTS_PER_BROWSER accounts: the least recently seen go. */
async function trimBrowser(col, endpoint, keepId) {
  const rows = await col.find({ endpoint }, { projection: { updatedAt: 1 } }).toArray();
  if (rows.length <= MAX_ACCOUNTS_PER_BROWSER) return;
  const others = rows.filter((r) => !keepId || String(r._id) !== String(keepId)).sort((a, b) => seenAt(a) - seenAt(b));
  const drop = others.slice(0, rows.length - MAX_ACCOUNTS_PER_BROWSER);
  await col.deleteMany({ _id: { $in: drop.map((r) => r._id) } });
}

/** Of `usernames`, those with at least one verified browser (chat goes only there). */
async function verifiedSubscribers(usernames) {
  if (!configured || !usernames.length) return [];
  return getDb().collection(COLLECTION).distinct('username', { username: { $in: usernames }, verified: true });
}

async function removeSubscription({ username, endpoint }) {
  const filter = endpoint ? { endpoint } : { username };
  const res = await getDb().collection(COLLECTION).deleteMany(filter);
  return res.deletedCount;
}

/**
 * Every account with a subscription, those with a verified browser first: the
 * workers that only reach the first few hundred (services/pushHive.js,
 * services/liveNotify.js) serve proven accounts before unproven names.
 */
async function listSubscribers() {
  const col = getDb().collection(COLLECTION);
  const [proven, all] = await Promise.all([col.distinct('username', { verified: true }), col.distinct('username')]);
  const first = new Set(proven);
  return [...proven, ...all.filter((u) => !first.has(u))];
}

/** Per-person, not per-device: the choice is about content, not hardware. */
async function getPrefs(username) {
  const doc = await getDb().collection(PREFS_COLLECTION).findOne({ _id: username });
  return { ...DEFAULT_PREFS, ...(doc && doc.prefs) };
}

async function savePrefs(username, prefs) {
  const clean = {};
  for (const k of KINDS) if (typeof prefs[k] === 'boolean') clean[k] = prefs[k];
  await getDb().collection(PREFS_COLLECTION).updateOne(
    { _id: username },
    { $set: { prefs: { ...DEFAULT_PREFS, ...clean }, updatedAt: new Date() } },
    { upsert: true },
  );
  return getPrefs(username);
}

/**
 * Deliver one payload to every browser a person registered.
 *
 * 404/410 means the browser threw the subscription away (permission revoked,
 * profile wiped, app uninstalled). Those rows are deleted rather than retried:
 * left in place they would be retried forever, and the push services rate-limit
 * senders that keep pushing to dead endpoints.
 */
async function sendToUser(username, payload, { verifiedOnly = false } = {}) {
  if (!configured) return { sent: 0, gone: 0 };
  const col = getDb().collection(COLLECTION);
  const subs = await col.find(verifiedOnly ? { username, verified: true } : { username }).toArray();
  const body = JSON.stringify(payload);

  let sent = 0;
  let gone = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, { TTL: 6 * 60 * 60 });
      sent += 1;
    } catch (err) {
      const code = err && err.statusCode;
      if (code === 404 || code === 410) {
        gone += 1;
        await col.deleteOne({ _id: s._id }).catch(() => {});
      } else {
        console.warn(`[push] send failed for ${username}: ${code || (err && err.message)}`);
      }
    }
  }));
  return { sent, gone };
}

module.exports = {
  COLLECTION,
  KINDS,
  MAX_BROWSERS_PER_ACCOUNT,
  MAX_ACCOUNTS_PER_BROWSER,
  knownPushService,
  DEFAULT_PREFS,
  getPrefs,
  savePrefs,
  isConfigured,
  publicKey,
  ensureIndexes,
  saveSubscription,
  removeSubscription,
  listSubscribers,
  verifiedSubscribers,
  sendToUser,
};
