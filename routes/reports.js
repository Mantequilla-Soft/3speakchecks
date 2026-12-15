// POST /reports: a viewer reporting a video, short, comment, account or live
// stream to the 3Speak team.
//
// Writes into the SHARED moderation collections that the curation admin page
// and its Discord poller read: `reportedusers` for an account, `reporteddatas`
// for everything else. The poller announces every row whose `notified` is not
// true, so a row written here reaches the channel the same way as one sent to
// the curation server's own /api/report.
//
// Document shape mirrors those collections:
//   { name, type, reason, comment, reportedBy, createdAt, checked, notified }
// name = "<author>/<permlink>" for a post, short or comment, the account name
// for a user, "<host>/<roomName>" for a stream.
//
// reportedBy is the account the request PROVES with the session vouch the site
// sends for a signed-in page (utils/claimedUser.js provenUser), else
// 'anonymous'. A name in the body is never taken: anyone could type one. The
// reported creator never sees it; only the moderation tools show it.
const express = require('express');
const router = express.Router();
const { getDb } = require('../utils/db');
const { clientIp } = require('../utils/clientIp');
const { provenUser } = require('../utils/claimedUser');

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// Stream reports: the live page's reasons mapped onto the moderation
// vocabulary already in use in reporteddatas. Unknown → other.
const STREAM_REASONS = {
  harassment: 'hate_speech',
  sexual: 'sexual',
  violence: 'violence',
  spam: 'spam',
  illegal: 'illegal',
  selfharm: 'selfharm',
  other: 'other',
};

// Video, short, comment and account reports: the report window's reasons,
// stored as they are (as the curation API always stored them). Unknown → other.
const CONTENT_REASONS = new Set([
  'spam', 'harassment', 'hate_speech', 'violence', 'sexual', 'copyright', 'scam', 'impersonation', 'other',
]);

const KINDS = new Set(['post', 'short', 'comment', 'user', 'stream']);

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
// A permlink: no spaces, no slash, at most Hive's 256 characters.
const PERMLINK_RE = /^[^\s/]{1,256}$/;

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** "<author>/<permlink>" or the account, cleaned; null when it is not one. */
function targetName(kind, objectId) {
  const id = str(objectId, 300).replace(/^@/, '');
  if (kind === 'user') {
    const account = id.toLowerCase();
    return ACCOUNT_RE.test(account) ? account : null;
  }
  const slash = id.indexOf('/');
  if (slash < 0) return null;
  const author = id.slice(0, slash).toLowerCase();
  const permlink = id.slice(slash + 1);
  return ACCOUNT_RE.test(author) && PERMLINK_RE.test(permlink) ? `${author}/${permlink}` : null;
}

// Tiny in-memory per-IP throttle (5 / 10 min), same as reviews.
const hits = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;
function throttled(ip) {
  if (!ip) return false;
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (arr.length >= MAX_PER_WINDOW) { hits.set(ip, arr); return true; }
  arr.push(now); hits.set(ip, arr);
  return false;
}

router.post('/reports', async (req, res) => {
  try {
    const ip = clientIp(req);
    if (throttled(ip)) return res.status(429).json({ error: 'Too many reports, please try again later' });

    const b = req.body || {};

    // The live page sent no kind before other reports came here: none = stream.
    const kind = str(b.kind, 16).toLowerCase() || 'stream';
    if (!KINDS.has(kind)) return res.status(400).json({ error: 'kind must be post, short, comment, user or stream' });

    const reasonRaw = str(b.reason, 32).toLowerCase();
    if (!reasonRaw) return res.status(400).json({ error: 'reason is required' });
    // Own keys only: "__proto__" or "constructor" is an unknown reason, not an
    // Object.prototype member.
    const reason = kind === 'stream'
      ? (own(STREAM_REASONS, reasonRaw) ? STREAM_REASONS[reasonRaw] : 'other')
      : (CONTENT_REASONS.has(reasonRaw) ? reasonRaw : 'other');

    let name;
    if (kind === 'stream') {
      const host = str(b.reported, 32);
      const room = str(b.roomName, 128);
      // "<host>/<roomName>" mirrors "<author>/<permlink>"; fall back to whichever exists.
      name = host && room ? `${host}/${room}` : (host || room || 'unknown');
    } else {
      name = targetName(kind, b.object_id);
      if (!name) return res.status(400).json({ error: kind === 'user' ? 'object_id must be an account name' : 'object_id must be "<author>/<permlink>"' });
    }

    const reporter = await provenUser(req).catch(() => null);

    // The shape the curation page and its poller read, plus a couple of harmless
    // extras (url, app_version) for moderator triage.
    const doc = {
      name,
      type: kind,
      reason,
      comment: str(typeof b.comment === 'string' ? b.comment : b.detail, 4000),
      reportedBy: reporter || 'anonymous',
      url: str(b.url, 512) || null,
      app_version: str(b.app_version, 32) || null,
      checked: false,           // triage flag
      notified: false,          // the curation poller announces it, then sets true
      createdAt: new Date(),
    };

    await getDb().collection(kind === 'user' ? 'reportedusers' : 'reporteddatas').insertOne(doc);
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error('POST /reports failed:', e.message);
    res.status(500).json({ error: 'failed to save report' });
  }
});

module.exports = router;
