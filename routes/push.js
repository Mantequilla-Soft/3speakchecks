/**
 * Web push subscription endpoints.
 *
 *   GET  /push/vapid-key            → the public key a browser needs to subscribe
 *   POST /push/subscribe            → { username, subscription, signature?, timestamp? }
 *                                     (with the vouch the browser is marked verified: chat goes only there)
 *   POST /push/unsubscribe          → { username, endpoint? }  (no endpoint = all their devices)
 *   POST /push/prefs                → { username, prefs, signature, timestamp }
 *   POST /push/test                 → admin-only, sends one notification to a user
 *   POST /push/chat-event           → SnapieChat's signed webhook (see below): who got a chat message
 *
 * See utils/webPush.js for why subscribe is unsigned.
 *
 * Switching notifications OFF for an account does affect that account, so the two
 * writes that act on an account as a whole need proof that the caller is it:
 *   - unsubscribe without an endpoint (every browser of the account): always.
 *     The app only ever unsubscribes its own endpoint, which needs no proof.
 *   - saving preferences: when PUSH_REQUIRE_PROOF=true (or CLAIMED_USER_PROOF=
 *     enforce, the switch of the other routes that act for a named account).
 *     Until then an unproven save is still taken and logged once per account.
 *
 * Subscribing stays open without proof (an unproven browser gets no chat), but
 * bounded: a known push service only, a per-IP limit, and the per-account and
 * per-browser caps in utils/webPush.js.
 *
 * The proof is the same session vouch our API (3speak.tv server/index.cjs,
 * POST /api/podcasts/signature { action: 'push', payload: 'session' }) signs for
 * listening progress and listener rewards: "we verified a session for @x", signed
 * with @threespeak's own posting key (AD_SIGNING_DELEGATES), reusable for a day.
 * Every login type gets one without a wallet prompt.
 */
const crypto = require('crypto');
const express = require('express');
const { rateLimit, ipKeyGenerator, MemoryStore } = require('express-rate-limit');
const router = express.Router();
const push = require('../utils/webPush');
const { clientIp } = require('../utils/clientIp');
const { verifyDelegateVouch } = require('../utils/hiveAuth');
const { AD_SIGNING_DELEGATES } = require('../utils/config');

const HIVE_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const ADMIN_KEY = process.env.PUSH_ADMIN_KEY || '';

const { asText } = require('../utils/input');

const cleanUser = (u) => asText(u).trim().toLowerCase().replace(/^@/, '');

// Read per request so the switch is visible in one place; flipping it still
// means a restart like any other env change.
const proofRequired = () => String(process.env.PUSH_REQUIRE_PROOF || '').trim().toLowerCase() === 'true'
  || String(process.env.CLAIMED_USER_PROOF || '').trim().toLowerCase() === 'enforce';

// Subscribes per address: a page load re-asserts its browser once (the site's
// syncPushSubscription), so this leaves room for a busy household or office.
const subscribeStore = new MemoryStore();
const subscribeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  store: subscribeStore,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(clientIp(req) || ''),
  validate: { xForwardedForHeader: false, ip: false },
  message: { success: false, error: 'Too many requests' },
});

const VOUCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Must match the vouch our API signs (signVouch in 3speak.tv server/index.cjs).
const pushVouchMessage = (user, timestamp) => ['3speak-podcasts', 'push-vouch', user, 'session', String(timestamp)].join('|');

/** 'ok', or why not: 'missing', 'expired', 'invalid'. Never throws. */
async function proofFor(body, user) {
  const signature = typeof body.signature === 'string' ? body.signature.slice(0, 200) : '';
  const timestamp = parseInt(asText(body.timestamp), 10);
  if (!signature || !Number.isFinite(timestamp)) return 'missing';
  if (Math.abs(Date.now() - timestamp) > VOUCH_MAX_AGE_MS) return 'expired';
  try {
    const v = await verifyDelegateVouch({ message: pushVouchMessage(user, timestamp), signature, delegates: AD_SIGNING_DELEGATES });
    return v.ok ? 'ok' : 'invalid';
  } catch (_) {
    return 'invalid'; // a signature that does not even parse
  }
}

// One log line per account while unproven saves are still let through.
const loggedUnproven = new Set();
function logUnproven(user, why) {
  if (loggedUnproven.has(user)) return;
  if (loggedUnproven.size >= 5000) loggedUnproven.clear();
  loggedUnproven.add(user);
  console.warn(`[push] prefs saved for @${user} without a valid session vouch (${why}); PUSH_REQUIRE_PROOF is off`);
}

const proofError = (why) => (why === 'missing' ? 'Signature required' : why === 'expired' ? 'timestamp out of tolerance' : 'Invalid signature');

function validSubscription(sub) {
  return !!(sub
    && typeof sub.endpoint === 'string'
    && /^https:\/\//.test(sub.endpoint)
    && sub.endpoint.length < 1000
    && sub.keys
    && typeof sub.keys.p256dh === 'string'
    && typeof sub.keys.auth === 'string');
}

router.get('/vapid-key', (_req, res) => {
  if (!push.isConfigured()) return res.status(503).json({ success: false, error: 'push not configured' });
  res.set('Cache-Control', 'public, max-age=3600');
  res.json({ success: true, publicKey: push.publicKey() });
});

// One log line per push service host we refused (so a real browser's can be added).
const loggedHosts = new Set();

router.post('/subscribe', subscribeLimiter, async (req, res) => {
  try {
    if (!push.isConfigured()) return res.status(503).json({ success: false, error: 'push not configured' });
    const username = cleanUser(req.body && req.body.username);
    const subscription = req.body && req.body.subscription;
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    if (!validSubscription(subscription)) return res.status(400).json({ success: false, error: 'invalid subscription' });
    if (!push.knownPushService(subscription.endpoint)) {
      let host = '?';
      try { host = new URL(subscription.endpoint).hostname.slice(0, 100); } catch (_) { /* logged as ? */ }
      if (!loggedHosts.has(host) && loggedHosts.size < 500) {
        loggedHosts.add(host);
        console.warn(`[push] subscribe refused: ${host} is not a known push service`);
      }
      return res.status(400).json({ success: false, error: 'unsupported push service' });
    }

    // The vouch is optional here; with it, this browser may also get chat pushes.
    const verified = !!(req.body && req.body.signature) && (await proofFor(req.body, username)) === 'ok';
    const kept = await push.saveSubscription({ username, subscription, userAgent: req.headers['user-agent'], verified });
    if (kept === false) {
      return res.status(409).json({ success: false, error: 'This account has the most browsers it can have. Remove one first.', code: 'limit' });
    }
    res.json({ success: true, verified });
  } catch (err) {
    console.error('[push] subscribe error:', err.message);
    res.status(500).json({ success: false, error: 'could not save subscription' });
  }
});

router.post('/unsubscribe', async (req, res) => {
  try {
    const username = cleanUser(req.body && req.body.username);
    const endpoint = req.body && req.body.endpoint;
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    // Deleting by endpoint alone is safe: it is unguessable, and whoever holds
    // it is the browser that owns it. Every browser of an account at once is
    // only for the account itself.
    const byEndpoint = typeof endpoint === 'string' && endpoint ? endpoint : null;
    if (!byEndpoint) {
      const why = await proofFor(req.body || {}, username);
      if (why !== 'ok') return res.status(401).json({ success: false, error: proofError(why) });
    }
    const removed = await push.removeSubscription({ username, endpoint: byEndpoint });
    res.json({ success: true, removed });
  } catch (err) {
    console.error('[push] unsubscribe error:', err.message);
    res.status(500).json({ success: false, error: 'could not remove subscription' });
  }
});

// Preferences are readable without auth for the same reason subscribe is
// unsigned (see utils/webPush.js): "does @x want to hear about new shorts" is
// not information worth protecting, and the UI needs it before any signing
// prompt would make sense.
router.get('/prefs', async (req, res) => {
  const username = cleanUser(req.query.username);
  if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
  res.json({ success: true, kinds: push.KINDS, prefs: await push.getPrefs(username) });
});

router.post('/prefs', async (req, res) => {
  try {
    const username = cleanUser(req.body && req.body.username);
    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
    const prefs = (req.body && req.body.prefs) || {};
    if (typeof prefs !== 'object') return res.status(400).json({ success: false, error: 'invalid prefs' });
    const why = await proofFor(req.body || {}, username);
    if (why !== 'ok') {
      if (proofRequired()) return res.status(401).json({ success: false, error: proofError(why) });
      logUnproven(username, why);
    }
    res.json({ success: true, prefs: await push.savePrefs(username, prefs) });
  } catch (err) {
    console.error('[push] prefs error:', err.message);
    res.status(500).json({ success: false, error: 'could not save preferences' });
  }
});

router.post('/test', async (req, res) => {
  if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) {
    return res.status(403).json({ success: false, error: 'forbidden' });
  }
  const username = cleanUser(req.body && req.body.username);
  if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'invalid username' });
  const result = await push.sendToUser(username, {
    title: '3Speak',
    body: (req.body && req.body.body) || 'Test notification',
    url: '/',
    tag: 'test',
  });
  res.json({ success: true, ...result });
});

/*
 * SnapieChat's webhook (snapie-io lib/chat/webhook.ts): who just got a chat
 * message. No message text, only who wrote, to whom and where. Off (404) unless
 * CHAT_WEBHOOK_SECRET is set; the body must carry its HMAC-SHA256 under that
 * secret (X-Snapie-Signature: sha256=<hex>) and be at most CHAT_EVENT_MAX_AGE_MS
 * old, and a message id is pushed once. Each recipient with the Chat messages
 * switch on gets one push per conversation per CHAT_COOLDOWN_MS (the tag makes a
 * new one replace the last), and only on browsers proven theirs (`verified`).
 */
const CHAT_EVENT_MAX_AGE_MS = 10 * 60 * 1000;
const CHAT_COOLDOWN_MS = 60 * 1000;
const CHAT_KINDS = new Set(['dm', 'group', 'mention']);
const MAX_CHAT_RECIPIENTS = 500;
const seenChatMessages = new Map(); // messageId -> when
const lastChatPush = new Map(); // `${user}|${conversationId}` -> when

const chatSecret = () => String(process.env.CHAT_WEBHOOK_SECRET || '');

function chatSignatureOk(raw, header) {
  const secret = chatSecret();
  if (!secret || !raw || typeof header !== 'string') return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`);
  const given = Buffer.from(header);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function forget(map, maxAge, now) {
  for (const [k, at] of map) if (now - at > maxAge) map.delete(k);
}

const clip = (v, n) => asText(v).replace(/\s+/g, ' ').trim().slice(0, n);

/** The notification for one chat event (English, like the other pushes). */
function chatPayload(ev) {
  const sender = cleanUser(ev.sender);
  const hive = HIVE_RE.test(sender);
  const who = hive ? `@${sender}` : (clip(ev.senderName, 40) || 'Someone');
  const where = clip(ev.conversationName, 60) || 'a group';
  const title = ev.kind === 'dm' ? `${who} sent you a message`
    : ev.kind === 'mention' ? `${who} mentioned you in ${where}`
      : `${who} in ${where}`;
  return {
    title,
    body: 'Open the chat on 3Speak.',
    url: ev.kind === 'dm' && hive ? `/chat?dm=${encodeURIComponent(sender)}` : '/chat',
    tag: `chat:${clip(ev.conversationId, 200)}`,
  };
}

async function deliverChatEvent(ev) {
  const now = Date.now();
  forget(lastChatPush, CHAT_COOLDOWN_MS, now);
  const named = Array.isArray(ev.recipients) ? ev.recipients.map(cleanUser) : [];
  // Hive accounts only: a warm-up `~id` has no push subscription here.
  const recipients = [...new Set(named.filter((u) => HIVE_RE.test(u)))].slice(0, MAX_CHAT_RECIPIENTS);
  const reachable = await push.verifiedSubscribers(recipients);
  const payload = chatPayload(ev);
  let sent = 0;
  for (const user of reachable) {
    const key = `${user}|${payload.tag}`;
    if (lastChatPush.has(key)) continue;
    const prefs = await push.getPrefs(user);
    if (prefs.chat === false) continue;
    lastChatPush.set(key, now);
    sent += (await push.sendToUser(user, payload, { verifiedOnly: true })).sent;
  }
  return sent;
}

router.post('/chat-event', express.json({ limit: '64kb', verify: (req, _res, buf) => { req.rawBody = buf; } }), async (req, res) => {
  if (!chatSecret() || !push.isConfigured()) return res.status(404).json({ success: false, error: 'off' });
  if (!chatSignatureOk(req.rawBody, req.headers['x-snapie-signature'])) {
    return res.status(401).json({ success: false, error: 'Invalid signature' });
  }
  const ev = req.body || {};
  const at = Date.parse(asText(ev.at));
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > CHAT_EVENT_MAX_AGE_MS) {
    return res.status(400).json({ success: false, error: 'stale event' });
  }
  const messageId = clip(ev.messageId, 64);
  if (!messageId || !CHAT_KINDS.has(ev.kind) || !clip(ev.conversationId, 200)) {
    return res.status(400).json({ success: false, error: 'invalid event' });
  }
  forget(seenChatMessages, CHAT_EVENT_MAX_AGE_MS * 2, Date.now());
  if (seenChatMessages.has(messageId)) return res.json({ success: true, duplicate: true });
  seenChatMessages.set(messageId, Date.now());
  try {
    res.json({ success: true, sent: await deliverChatEvent(ev) });
  } catch (err) {
    console.error('[push] chat event error:', err.message);
    res.status(500).json({ success: false, error: 'could not deliver' });
  }
});

module.exports = router;
/** Tests: forget the pushed message ids and cooldowns. */
module.exports.resetChatState = () => { seenChatMessages.clear(); lastChatPush.clear(); };
/** Tests: forget the per-address subscribe counts and the refused hosts. */
module.exports.resetLimits = () => { subscribeStore.resetAll(); loggedHosts.clear(); };
