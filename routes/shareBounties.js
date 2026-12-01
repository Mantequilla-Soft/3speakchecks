/**
 * Share & earn (share bounties, services/shareBounties.js).
 *
 *   GET  /share-bounties                         running bounties, most left to earn first
 *   GET  /share-bounties/video/:author/:permlink one video: its running bounty and the memo that funds it
 *   GET  /share-bounties/sharer/:name            what one sharer has running and has been paid
 *   POST /share-bounties/claim { author, permlink }  look for a funding transfer now
 *
 * Everything here is read-only except the claim, which only runs the same on-chain
 * scan the timer runs: it can find a transfer sooner, never invent one. Figures for
 * a running bounty are estimates from the views counted so far; the settlement
 * after the window closes uses the same split.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../utils/db');
const { isHiddenSync } = require('../utils/hiddenCreators');
const sb = require('../services/shareBounties');

const router = express.Router();

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;
const LIST_TTL_MS = 60 * 1000;
const CLAIM_SPACING_MS = 15 * 1000;

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: false,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests' },
});
const claimLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: false,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests' },
});

const terms = () => ({
  enabled: sb.CONFIG.enabled,
  account: sb.CONFIG.account,
  minHbd: sb.CONFIG.minHbd,
  days: sb.CONFIG.days,
  feePct: sb.CONFIG.feePct,
});

/** A running bounty as the app shows it, with the estimate from views so far. */
async function view(db, b, { sharer } = {}) {
  const t = await sb.tally(db, b);
  const p = sb.plan(b.funded, t.sharers);
  const out = {
    id: String(b._id),
    author: b.author,
    permlink: b.permlink,
    title: b.title || '',
    thumbnail: b.thumbnail || '',
    short: !!b.short,
    funded: b.funded,
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    status: b.status,
    views: t.views,
    sharers: t.sharers.length,
    // What is still up for grabs if nobody else brought a viewer.
    estRemaining: p.refund,
  };
  if (sharer) {
    const mine = t.sharers.find((s) => s.sharer === sharer);
    const reward = p.rewards.find((r) => r.to === sharer);
    out.myViews = mine ? mine.views : 0;
    out.myEstimate = reward ? reward.amount : 0;
  }
  return { out, tally: t };
}

let listCache = { at: 0, body: null };

router.get('/share-bounties', limiter, async (req, res) => {
  try {
    if (!sb.CONFIG.enabled) return res.json({ success: true, ...terms(), bounties: [] });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    if (!listCache.body || Date.now() - listCache.at > LIST_TTL_MS) {
      const db = getDb();
      const rows = await db.collection(sb.BOUNTIES)
        .find({ status: 'active', endsAt: { $gt: new Date() } })
        .sort({ funded: -1 }).limit(200).toArray();
      const visible = rows.filter((b) => !isHiddenSync(b.author));
      const bounties = [];
      for (const b of visible) bounties.push((await view(db, b)).out);
      bounties.sort((a, b) => b.estRemaining - a.estRemaining || new Date(a.endsAt) - new Date(b.endsAt));
      listCache = { at: Date.now(), body: bounties };
    }
    return res.json({ success: true, ...terms(), bounties: listCache.body.slice(0, limit) });
  } catch (err) {
    console.error('GET /share-bounties error:', err.message);
    return res.status(500).json({ success: false, error: 'internal' });
  }
});

router.get('/share-bounties/video/:author/:permlink', limiter, async (req, res) => {
  const author = String(req.params.author || '').toLowerCase();
  const permlink = String(req.params.permlink || '').toLowerCase();
  if (!ACCOUNT_RE.test(author) || !PERMLINK_RE.test(permlink)) return res.status(400).json({ success: false, error: 'Invalid author/permlink' });
  try {
    const base = { success: true, ...terms(), memo: sb.memoFor(author, permlink) };
    if (!sb.CONFIG.enabled) return res.json({ ...base, bounty: null });
    const db = getDb();
    const b = await db.collection(sb.BOUNTIES).findOne({ author, permlink, status: 'active' });
    if (!b || isHiddenSync(author)) return res.json({ ...base, bounty: null });
    const { out, tally } = await view(db, b);
    out.topSharers = tally.sharers.slice(0, 10).map((s) => ({ sharer: s.sharer, views: s.views }));
    return res.json({ ...base, bounty: out });
  } catch (err) {
    console.error('GET /share-bounties/video error:', err.message);
    return res.status(500).json({ success: false, error: 'internal' });
  }
});

router.get('/share-bounties/sharer/:name', limiter, async (req, res) => {
  const name = String(req.params.name || '').toLowerCase().replace(/^@/, '');
  if (!ACCOUNT_RE.test(name)) return res.status(400).json({ success: false, error: 'Invalid account' });
  try {
    if (!sb.CONFIG.enabled) return res.json({ success: true, ...terms(), totals: { pending: 0, paid: 0 }, active: [], paid: [] });
    const db = getDb();
    // The running bounties this sharer brought somebody to.
    const viewed = await db.collection(sb.VIEWS).aggregate([
      { $match: { sharer: name, at: { $gte: new Date(Date.now() - (sb.CONFIG.days + 1) * 86400000) } } },
      { $group: { _id: { owner: '$owner', permlink: '$permlink' } } },
      { $limit: 200 },
    ]).toArray();
    const active = [];
    if (viewed.length) {
      const bounties = await db.collection(sb.BOUNTIES).find({
        status: 'active',
        $or: viewed.map((v) => ({ playerOwner: v._id.owner, playerPermlink: v._id.permlink })),
      }).toArray();
      for (const b of bounties) {
        const { out } = await view(db, b, { sharer: name });
        if (out.myViews > 0) active.push(out);
      }
    }
    active.sort((a, b) => b.myEstimate - a.myEstimate);

    const paidRows = await db.collection(sb.PAYOUTS).find({ to: name, kind: 'reward' })
      .sort({ createdAt: -1 }).limit(100).toArray();
    const ids = [...new Set(paidRows.map((p) => p.bountyId).filter(Boolean))];
    const meta = new Map((await db.collection(sb.BOUNTIES).find({ _id: { $in: ids } }, { projection: { author: 1, permlink: 1, title: 1 } }).toArray())
      .map((b) => [String(b._id), b]));
    const paid = paidRows.map((p) => {
      const b = meta.get(String(p.bountyId)) || {};
      return { author: b.author || '', permlink: b.permlink || '', title: b.title || '', amount: p.amount, paidAt: p.paidAt || null, status: p.status === 'paid' ? 'paid' : 'pending' };
    });
    const round3 = (n) => Math.round(n * 1000) / 1000;
    const totals = {
      pending: round3(active.reduce((n, a) => n + a.myEstimate, 0) + paid.filter((p) => p.status !== 'paid').reduce((n, p) => n + p.amount, 0)),
      paid: round3(paid.filter((p) => p.status === 'paid').reduce((n, p) => n + p.amount, 0)),
    };
    return res.json({ success: true, ...terms(), totals, active, paid });
  } catch (err) {
    console.error('GET /share-bounties/sharer error:', err.message);
    return res.status(500).json({ success: false, error: 'internal' });
  }
});

let lastClaimAt = 0;
router.post('/share-bounties/claim', claimLimiter, async (req, res) => {
  const author = String((req.body && req.body.author) || '').toLowerCase().replace(/^@/, '');
  const permlink = String((req.body && req.body.permlink) || '').toLowerCase();
  if (!ACCOUNT_RE.test(author) || !PERMLINK_RE.test(permlink)) return res.status(400).json({ success: false, error: 'Invalid author/permlink' });
  if (!sb.CONFIG.enabled) return res.status(503).json({ success: false, error: 'Share & earn is not open yet' });
  try {
    const db = getDb();
    // One chain read per CLAIM_SPACING_MS however many people press the button;
    // the rest see what the last scan found.
    if (Date.now() - lastClaimAt >= CLAIM_SPACING_MS) {
      lastClaimAt = Date.now();
      await sb.scanFundings(db);
      listCache = { at: 0, body: null };
    }
    const b = await db.collection(sb.BOUNTIES).findOne({ author, permlink, status: 'active' });
    if (!b) return res.json({ success: true, found: false, bounty: null });
    return res.json({ success: true, found: true, bounty: (await view(db, b)).out });
  } catch (err) {
    console.error('POST /share-bounties/claim error:', err.message);
    return res.status(502).json({ success: false, error: 'Could not read the chain, try again in a minute' });
  }
});

router._test = { reset() { listCache = { at: 0, body: null }; lastClaimAt = 0; } };

module.exports = router;
