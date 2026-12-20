/**
 * Share & earn (share bounties, services/shareBounties.js).
 *
 *   GET  /share-bounties                         running bounties, most left to earn first
 *   GET  /share-bounties/video/:author/:permlink one video: its running bounty and the memo that funds it
 *   GET  /share-bounties/sharer/:name            what one sharer has running and has been paid
 *   POST /share-bounties/claim { author, permlink }  look for a funding transfer now
 *   GET  /share-bounties/prefs/:account          the creator's setting: { acceptOthers }
 *   POST /share-bounties/prefs { user, signature, timestamp, acceptOthers }
 *   POST /share-bounties/end   { user, signature, timestamp, permlink }
 *        the creator ends a pool someone else funded on their video (settles as usual)
 *
 * The two POSTs that change something take the session vouch (utils/progressVouch.js,
 * the same proof a collab invite answer takes): they only ever act on the signed-in
 * account's own videos and never move money anywhere the rules would not send it.
 * The claim only runs the same on-chain scan the timer runs: it can find a transfer
 * sooner, never invent one. Figures for a running bounty are estimates from the
 * views counted so far; the settlement after the window closes uses the same split.
 *
 * Every bounty carries `funders`: [{ name, amount, hive, points }] (amount = HBD),
 * biggest first. Funders are public (their transfers and burns are on chain anyway)
 * and earn nothing from their pool.
 *
 * Pools hold HBD, HIVE and 3Speak Points (owner, 2026-12-20). The flat `funded`,
 * `estRemaining` and `myEstimate` stay HBD only, as before; `pots` has every
 * currency the pool holds: { HBD?, HIVE?, POINTS? } each { funded, perView,
 * estRemaining, myEstimate? }, and `viewsLeft` is how many more views it pays for.
 * The terms carry `currencies`: what opens a pool and what a view pays, per
 * currency (HIVE from the chain price feed, null until it is read). Points go in
 * through POST /share-bounties/fund-points (routes/shareBountyPoints.js).
 * The creator is told in the bell when someone else funds their video (fundingSource).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../utils/db');
const { isHiddenSync } = require('../utils/hiddenCreators');
const { proveProgressUser } = require('../utils/progressVouch');
const sb = require('../services/shareBounties');
const { pointsEnabled } = require('../services/points/config');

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

// The creator's own switches (setting, end a pool): a person clicking, never a loop.
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: false,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests' },
});

const terms = () => {
  const hive = sb.cachedHiveRates();
  return {
    enabled: sb.CONFIG.enabled,
    account: sb.CONFIG.account,
    minHbd: sb.CONFIG.minHbd,
    days: sb.CONFIG.days,
    feePct: sb.CONFIG.feePct,
    currencies: {
      HBD: { minOpen: sb.CONFIG.minHbd, perView: sb.CONFIG.maxPerView },
      HIVE: { minOpen: hive ? hive.minOpen : null, perView: hive ? hive.perView : null },
      POINTS: { minOpen: sb.CONFIG.minPoints, perView: sb.CONFIG.pointsPerView, enabled: pointsEnabled() },
    },
  };
};

/** A running bounty as the app shows it, with the estimate from views so far. */
async function view(db, b, { sharer, funders } = {}) {
  const list = funders || (await sb.contributions(db, [b._id])).get(String(b._id))
    || sb.fundersOf(b).map((name) => ({ name, amount: null }));
  const t = await sb.tally(db, b);
  const p = sb.plan(b.funded || 0, t.sharers);
  // Every pot on the same views, each at its own rate.
  const pots = {};
  let viewsLeft = 0;
  for (const symbol of sb.SYMBOLS) {
    const funded = sb.potOf(b, symbol);
    if (!(funded > 0)) continue;
    const rate = sb.rateOf(b, symbol);
    const pp = symbol === 'HBD' ? p : sb.plan(funded, t.sharers, { rate });
    const pot = { funded, perView: rate.perView || null, estRemaining: pp.refund };
    if (sharer) {
      const r = pp.rewards.find((x) => x.to === sharer);
      pot.myEstimate = r ? r.amount : 0;
    }
    pots[symbol] = pot;
    if (rate.perView > 0) viewsLeft += pp.refund / rate.perView;
  }
  const out = {
    id: String(b._id),
    author: b.author,
    permlink: b.permlink,
    title: b.title || '',
    thumbnail: b.thumbnail || '',
    short: !!b.short,
    funded: b.funded || 0,
    funders: list,
    pots,
    endedEarly: !!b.endedEarly,
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    status: b.status,
    views: t.views,
    sharers: t.sharers.length,
    // What is still up for grabs if nobody else brought a viewer.
    estRemaining: p.refund,
    viewsLeft: Math.floor(viewsLeft + 1e-9),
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
      const funders = await sb.contributions(db, visible.map((b) => b._id));
      const bounties = [];
      for (const b of visible) bounties.push((await view(db, b, { funders: funders.get(String(b._id)) })).out);
      // Most views left to pay for first, whatever the currency.
      bounties.sort((a, b) => b.viewsLeft - a.viewsLeft || b.estRemaining - a.estRemaining || new Date(a.endsAt) - new Date(b.endsAt));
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
    if (!sb.CONFIG.enabled) return res.json({ ...base, acceptsOthers: false, bounty: null });
    const db = getDb();
    // Whether someone other than the creator may fund it (their setting, and nobody
    // funds a creator or post that may not earn). The app hides the button when not.
    const video = await sb.resolveVideo(db, author, permlink);
    const refused = video ? await sb.othersRefusedFor(db, author, video) : 'no_such_video';
    base.acceptsOthers = !refused;
    if (refused) base.othersRefused = refused;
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
    const zeros = () => Object.fromEntries(sb.SYMBOLS.map((k) => [k, { pending: 0, paid: 0 }]));
    if (!sb.CONFIG.enabled) return res.json({ success: true, ...terms(), totals: { pending: 0, paid: 0 }, totalsBy: zeros(), active: [], paid: [] });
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
    active.sort((a, b) => b.myEstimate - a.myEstimate || b.myViews - a.myViews);

    const paidRows = await db.collection(sb.PAYOUTS).find({ to: name, kind: 'reward' })
      .sort({ createdAt: -1 }).limit(100).toArray();
    const ids = [...new Set(paidRows.map((p) => p.bountyId).filter(Boolean))];
    const meta = new Map((await db.collection(sb.BOUNTIES).find({ _id: { $in: ids } }, { projection: { author: 1, permlink: 1, title: 1 } }).toArray())
      .map((b) => [String(b._id), b]));
    const paid = paidRows.map((p) => {
      const b = meta.get(String(p.bountyId)) || {};
      return { author: b.author || '', permlink: b.permlink || '', title: b.title || '', amount: p.amount, symbol: p.symbol || 'HBD', paidAt: p.paidAt || null, status: p.status === 'paid' ? 'paid' : 'pending' };
    });
    const round3 = (n) => Math.round(n * 1000) / 1000;
    const totalsBy = zeros();
    for (const symbol of sb.SYMBOLS) {
      const mine = paid.filter((p) => p.symbol === symbol);
      totalsBy[symbol] = {
        pending: round3(active.reduce((n, a) => n + ((a.pots[symbol] && a.pots[symbol].myEstimate) || 0), 0) + mine.filter((p) => p.status !== 'paid').reduce((n, p) => n + p.amount, 0)),
        paid: round3(mine.filter((p) => p.status === 'paid').reduce((n, p) => n + p.amount, 0)),
      };
    }
    // `totals` stays HBD only, as before.
    const totals = totalsBy.HBD;
    return res.json({ success: true, ...terms(), totals, totalsBy, active, paid });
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

router.get('/share-bounties/prefs/:account', limiter, async (req, res) => {
  const account = String(req.params.account || '').toLowerCase().replace(/^@/, '');
  if (!ACCOUNT_RE.test(account)) return res.status(400).json({ success: false, error: 'Invalid account' });
  try {
    return res.json({ success: true, account, ...(await sb.getPrefs(getDb(), account)) });
  } catch (err) {
    console.error('GET /share-bounties/prefs error:', err.message);
    return res.status(500).json({ success: false, error: 'internal' });
  }
});

router.post('/share-bounties/prefs', writeLimiter, async (req, res) => {
  const b = req.body || {};
  const user = await proveProgressUser(b);
  if (!user) return res.status(401).json({ success: false, error: 'Invalid signature' });
  if (typeof b.acceptOthers !== 'boolean') return res.status(400).json({ success: false, error: 'acceptOthers must be true or false' });
  try {
    const prefs = await sb.setPrefs(getDb(), user, { acceptOthers: b.acceptOthers });
    return res.json({ success: true, account: user, ...prefs });
  } catch (err) {
    console.error('POST /share-bounties/prefs error:', err.message);
    return res.status(500).json({ success: false, error: 'internal' });
  }
});

router.post('/share-bounties/end', writeLimiter, async (req, res) => {
  const b = req.body || {};
  const user = await proveProgressUser(b);
  if (!user) return res.status(401).json({ success: false, error: 'Invalid signature' });
  const permlink = String(b.permlink || '').toLowerCase();
  if (!PERMLINK_RE.test(permlink)) return res.status(400).json({ success: false, error: 'Invalid permlink' });
  if (!sb.CONFIG.enabled) return res.status(503).json({ success: false, error: 'Share & earn is not open yet' });
  try {
    const db = getDb();
    const r = await sb.endEarly(db, { author: user, permlink, by: user });
    if (!r.ok) return res.status(r.error === 'no_running_pool' ? 404 : 409).json({ success: false, error: r.error });
    listCache = { at: 0, body: null };
    return res.json({ success: true, bounty: (await view(db, r.bounty)).out });
  } catch (err) {
    console.error('POST /share-bounties/end error:', err.message);
    return res.status(500).json({ success: false, error: 'internal' });
  }
});

/**
 * The bell: someone else funded a pool on one of your videos (14 days back). Read
 * from the credited funding rows, so there is nothing extra to store or expire.
 */
const FUNDED_FEED_DAYS = 14;
async function fundingSource({ user, now = Date.now() }) {
  if (!sb.CONFIG.enabled) return [];
  const db = getDb();
  const rows = await db.collection(sb.FUNDINGS).find({
    author: user, status: 'credited', from: { $ne: user }, at: { $gte: new Date(now - FUNDED_FEED_DAYS * 86400000) },
  }).sort({ at: -1 }).limit(20).toArray();
  if (!rows.length) return [];
  const meta = new Map((await db.collection(sb.BOUNTIES).find(
    { _id: { $in: rows.map((r) => r.bountyId) } }, { projection: { title: 1, thumbnail: 1 } },
  ).toArray()).map((x) => [String(x._id), x]));
  return rows.map((r) => {
    const m = meta.get(String(r.bountyId)) || {};
    return {
      id: `share-funded:${r._id}`,
      type: 'share_funded',
      actor: r.from,
      title: m.title || r.permlink,
      url: `/watch?v=${r.author}/${r.permlink}`,
      thumbnail: m.thumbnail || null,
      at: new Date(r.at).toISOString(),
      author: r.author,
      permlink: r.permlink,
      amount: r.amount,
      symbol: r.symbol || 'HBD',
    };
  });
}
require('./notify').addSource(fundingSource);

router._test = { reset() { listCache = { at: 0, body: null }; lastClaimAt = 0; } };

module.exports = router;
module.exports.fundingSource = fundingSource;
