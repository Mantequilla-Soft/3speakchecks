/**
 * Share bounties ("Share & earn"): anyone funds a video, the people who share it
 * are paid for the viewers they bring.
 *
 *   1. FUNDING. Anyone sends HBD or HIVE to the bounty account with the memo
 *      `share-bounty @author/permlink`: the creator for their own video, or anybody
 *      else for any video (owner, 2026-12-01). Found by the scan here (every few
 *      minutes, and at once from POST /share-bounties/claim), verified on chain,
 *      never taken from a client. 3Speak Points go in through POST
 *      /share-bounties/fund-points (services/shareBountyPoints.js): the points are
 *      burned like any points spend and booked here once the burn is confirmed
 *      (owner, 2026-12-20). A pool holds up to three POTS, one per currency
 *      (HBD in `funded`, HIVE in `fundedHive`, points in `fundedPoints`), and each
 *      pot pays out in its own currency. The first funding (at least the opening
 *      minimum of its currency) opens a bounty for SHARE_BOUNTY_DAYS; later ones
 *      while it runs top it up, in any currency, from anyone. A transfer that
 *      cannot fund anything (no such video, below the minimum) is sent back, and
 *      so is money from someone else when the
 *      creator refuses pools from others (their setting, default: accept) or the
 *      creator or post may not earn at all (reward-blocked, payout declined, hidden).
 *      The creator is told when someone else funds their video (bell + push).
 *      Every account that funded a pool is listed with it and earns nothing from it.
 *   2. VIEWS. A share link (`?v=author/permlink&s=alice`) is passed into the player's
 *      watch session, and the PLAYER writes a `share_views` row once that session's
 *      own measured on-screen time passes 30 s (snapievideoplayer shareViews.js). A
 *      row carries the sharer, a per-day viewer hash and whether the viewer's login
 *      was proven. tally() turns rows into counted views: crawlers out, each viewer
 *      once per video per day (first sharer wins). No cap per sharer (owner,
 *      2026-11-29): the per-view rate below already bounds what a pool pays. The
 *      player only writes rows for sessions watched on 3speak.tv itself, never an
 *      embed on another site. Every counted view is worth the same, signed in or
 *      not (owner, 2026-11-29): a proven login only makes a viewer count once a day
 *      on any device, instead of once per connection.
 *   3. SETTLEMENT, after the window closes. Sharers are paid by views, each view
 *      worth at most SHARE_BOUNTY_MAX_PER_VIEW HBD (so one viewer cannot take a
 *      whole pool), from the pool less the fee share. Every pot is split the same
 *      way on the same views, at its own rate: HIVE at what SHARE_BOUNTY_MAX_PER_VIEW
 *      HBD was worth in HIVE (chain price feed) when the pool first got HIVE, points
 *      at SHARE_BOUNTY_POINTS_PER_VIEW, both locked on the pool so a sharer's rate
 *      never moves. 3Speak keeps SHARE_BOUNTY_FEE_PCT
 *      of what is SPENT (paid out plus fee), not of the pool: a bounty nobody earned
 *      costs its funders nothing. Payouts below SHARE_BOUNTY_MIN_PAYOUT, sharers who
 *      are not real Hive accounts and everything unearned go back to the funders,
 *      split by what each put in.
 *   4. ENDING EARLY. The creator can end a pool that holds someone else's money on
 *      their video (endEarly): the window closes now and it settles like any other,
 *      so sharers keep what they earned so far, the fee is still only on that, and
 *      the rest goes back to the funders.
 *
 * DRY RUN unless an active key for the bounty account is set: the plan is written
 * and logged, nothing moves. Off entirely unless SHARE_BOUNTIES_ENABLED=true.
 *
 * Env:
 *   SHARE_BOUNTIES_ENABLED          default false
 *   SHARE_BOUNTY_ACCOUNT            default AD_PAYOUT_SOURCE, then AD_PAYMENT_ACCOUNT
 *   SHARE_BOUNTY_ACTIVE_KEY         default AD_PAYOUT_ACTIVE_KEY when the account is
 *                                   the ad payout account
 *   SHARE_BOUNTY_MIN_HBD            default 1
 *   SHARE_BOUNTY_DAYS               default 7
 *   SHARE_BOUNTY_FEE_PCT            default 10
 *   SHARE_BOUNTY_MIN_PAYOUT         default 0.005 (one view pays)
 *   SHARE_BOUNTY_MAX_PER_VIEW       default 0.005 (HBD per view; HIVE: the same worth)
 *   SHARE_BOUNTY_MIN_POINTS         default 1000 (points to open a pool)
 *   SHARE_BOUNTY_POINTS_PER_VIEW    default 10 (one view pays)
 *   SHARE_BOUNTIES_COLLECTION, SHARE_BOUNTY_FUNDINGS_COLLECTION, SHARE_BOUNTY_PAYOUTS_COLLECTION,
 *   SHARE_VIEWS_COLLECTION, SHARE_BOUNTY_PREFS_COLLECTION
 *                                   collection names (a test setup can keep its rows apart)
 *   SHARE_BOUNTY_INTERVAL_MIN       default 3
 */
const { Client, PrivateKey } = require('@hiveio/dhive');
const { getDb } = require('../utils/db');
const { transfersSince, sentTransferFinder, sentTransfersSince } = require('../utils/hive');
const { HIVE_RPC_ENDPOINTS, AD_PAYMENT_ACCOUNT } = require('../utils/config');
const { isCrawlerUa } = require('../utils/crawlerUa');
const { isHiddenSync } = require('../utils/hiddenCreators');
const { creatorRewardBlocked, contentDeclinesRewards } = require('../utils/rewardRefusal');

const num = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);
const AD_SOURCE = (process.env.AD_PAYOUT_SOURCE || AD_PAYMENT_ACCOUNT || '').trim();
const ACCOUNT = (process.env.SHARE_BOUNTY_ACCOUNT || AD_SOURCE).trim().toLowerCase();
const ACTIVE_KEY = (process.env.SHARE_BOUNTY_ACTIVE_KEY
  || (ACCOUNT === AD_SOURCE.toLowerCase() ? process.env.AD_PAYOUT_ACTIVE_KEY : '') || '').trim();
const CONFIG = {
  enabled: String(process.env.SHARE_BOUNTIES_ENABLED || '').toLowerCase() === 'true',
  account: ACCOUNT,
  minHbd: Math.max(0.001, num(process.env.SHARE_BOUNTY_MIN_HBD, 1)),
  days: Math.max(1, num(process.env.SHARE_BOUNTY_DAYS, 7)),
  feePct: Math.min(90, Math.max(0, num(process.env.SHARE_BOUNTY_FEE_PCT, 10))),
  minPayout: Math.max(0.001, num(process.env.SHARE_BOUNTY_MIN_PAYOUT, 0.005)),
  maxPerView: Math.max(0.001, num(process.env.SHARE_BOUNTY_MAX_PER_VIEW, 0.005)),
  minPoints: Math.max(1, Math.floor(num(process.env.SHARE_BOUNTY_MIN_POINTS, 1000))),
  pointsPerView: Math.max(1, Math.floor(num(process.env.SHARE_BOUNTY_POINTS_PER_VIEW, 10))),
  intervalMin: Math.max(1, num(process.env.SHARE_BOUNTY_INTERVAL_MIN, 3)),
};

const BOUNTIES = process.env.SHARE_BOUNTIES_COLLECTION || 'share_bounties';
const FUNDINGS = process.env.SHARE_BOUNTY_FUNDINGS_COLLECTION || 'share_bounty_fundings';
const PAYOUTS = process.env.SHARE_BOUNTY_PAYOUTS_COLLECTION || 'share_bounty_payouts';
const VIEWS = process.env.SHARE_VIEWS_COLLECTION || 'share_views';
// The creator's choice about pools from other people: { _id: account, acceptOthers }.
const PREFS = process.env.SHARE_BOUNTY_PREFS_COLLECTION || 'share_bounty_prefs';

const DAY_MS = 24 * 60 * 60 * 1000;
// The last beats of a session that started before the window closed still land a
// minute or two later; settle only once they have.
const SETTLE_GRACE_MS = 15 * 60 * 1000;
// Re-read this much before where the last scan stopped (clock skew, a block landing
// mid-scan). Harmless: a counted transfer is skipped on its txid.
const OVERLAP_MS = 10 * 60 * 1000;
// How far back the first scan after a restart reaches. Older fundings are still
// picked up by a claim, which reads the same window.
const FIRST_SCAN_MS = 3 * DAY_MS;
// A row left `sending` this long had its broadcast interrupted: whether it landed
// is for a person to check, never for a retry to guess.
const STALE_SENDING_MS = 30 * 60 * 1000;
const PAYOUT_MAX_ATTEMPTS = 3;
// Before resending after a failed attempt, the chain is searched from this long
// before that attempt started (clock skew between this box and the block time).
const CHAIN_CHECK_SLACK_MS = 60 * 1000;

const MEMO_RE = /^share-bounty\s+@?([a-z0-9][a-z0-9.-]{1,15})\/([a-z0-9][a-z0-9-]{0,254})\s*$/i;
const NAME_RE = /^[a-z][a-z0-9.-]{2,15}$/;

const round3 = (n) => Math.round(n * 1000) / 1000;
const floor3 = (n) => Math.floor(n * 1000 + 1e-6) / 1000;
const fmt3 = (n) => round3(n).toFixed(3);
// Amounts in a currency's own steps: 0.001 for HBD and HIVE, whole points.
const roundTo = (n, dp) => { const f = 10 ** dp; return Math.round(n * f) / f; };
const floorTo = (n, dp) => { const f = 10 ** dp; return Math.floor(n * f + 1e-6) / f; };

/** The pots of a pool: the currency, the bounty field holding it and its decimals. */
const POTS = {
  HBD: { field: 'funded', dp: 3 },
  HIVE: { field: 'fundedHive', dp: 3 },
  POINTS: { field: 'fundedPoints', dp: 0 },
};
const SYMBOLS = Object.keys(POTS);
/** What a pool holds in one currency. */
const potOf = (b, symbol) => Number((b && b[POTS[symbol].field]) || 0);
/** "2.000 HBD", "50.000 HIVE", "1,000 points". */
const fmtAmount = (amount, symbol) => (symbol === 'POINTS'
  ? `${Math.round(amount).toLocaleString('en-US')} points`
  : `${fmt3(amount)} ${symbol}`);

/* HIVE is priced off the chain's median feed (HBD per HIVE), read at most every
 * PRICE_TTL_MS and kept when a read fails, so a node hiccup never blocks a scan
 * once a price is known. */
const PRICE_TTL_MS = 30 * 60 * 1000;
let priceCache = { at: 0, price: 0 };
function parsePrice(feed) {
  const base = parseAsset(feed && feed.base);
  const quote = parseAsset(feed && feed.quote);
  if (base.symbol !== 'HBD' || quote.symbol !== 'HIVE' || !(base.amount > 0) || !(quote.amount > 0)) return 0;
  return base.amount / quote.amount;
}
async function hivePrice(deps = {}) {
  if (deps.hivePrice) return deps.hivePrice();
  if (priceCache.price && Date.now() - priceCache.at < PRICE_TTL_MS) return priceCache.price;
  try {
    const price = parsePrice(await (deps.client || getClient()).call('condenser_api', 'get_current_median_history_price', []));
    if (price > 0) priceCache = { at: Date.now(), price };
  } catch (err) {
    if (!priceCache.price) throw err;
    console.warn(`[share-bounty] price feed read failed (${err.message}), keeping the last price`);
  }
  if (!priceCache.price) throw new Error('no HIVE price');
  return priceCache.price;
}
/** The HIVE terms at a price: what a view pays and what opens a pool. */
function hiveRatesAt(price) {
  if (!(price > 0)) return null;
  return { perView: Math.max(0.001, round3(CONFIG.maxPerView / price)), minOpen: Math.max(0.001, round3(CONFIG.minHbd / price)) };
}
/** The HIVE terms from the last price read, or null; never waits (the routes' terms). */
function cachedHiveRates() {
  if (!priceCache.price || Date.now() - priceCache.at > PRICE_TTL_MS) hivePrice().catch(() => undefined);
  return hiveRatesAt(priceCache.price);
}

/**
 * A pot's terms on one pool: what one view pays (`perView`), the smallest payout
 * (`minPayout`: one view) and its decimals. HIVE and points use the rate locked on
 * the pool when it first got that currency; pools from before carry none.
 */
function rateOf(b, symbol) {
  if (symbol === 'HIVE') {
    const perView = Number(b && b.hivePerView) || 0;
    return { perView, minPayout: perView, dp: 3 };
  }
  if (symbol === 'POINTS') {
    const perView = Number(b && b.pointsPerView) || CONFIG.pointsPerView;
    return { perView, minPayout: perView, dp: 0 };
  }
  return { perView: CONFIG.maxPerView, minPayout: CONFIG.minPayout, dp: 3 };
}

/** The memo that funds a video. */
const memoFor = (author, permlink) => `share-bounty @${author}/${permlink}`;

function parseMemo(memo) {
  const m = MEMO_RE.exec(String(memo || '').trim());
  return m ? { author: m[1].toLowerCase(), permlink: m[2].toLowerCase() } : null;
}

function parseAsset(s) {
  const [amount, symbol] = String(s || '').trim().split(/\s+/);
  return { amount: parseFloat(amount) || 0, symbol: (symbol || '').toUpperCase() };
}

let indexesEnsured = false;
async function ensureIndexes(db) {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    // One running bounty per video; settled ones stay as the record.
    await db.collection(BOUNTIES).createIndex(
      { author: 1, permlink: 1 },
      { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_per_video' },
    );
    await db.collection(BOUNTIES).createIndex({ status: 1, endsAt: 1 });
    await db.collection(BOUNTIES).createIndex({ author: 1, createdAt: -1 });
    await db.collection(FUNDINGS).createIndex({ bountyId: 1 });
    await db.collection(FUNDINGS).createIndex({ author: 1, at: -1 });
    await db.collection(PAYOUTS).createIndex({ status: 1 });
    await db.collection(PAYOUTS).createIndex({ to: 1, kind: 1, paidAt: -1 });
  } catch (err) {
    indexesEnsured = false;
    console.error('[share-bounty] index setup failed:', err.message);
  }
}

/**
 * The video a memo names, and the keys the player files its views under. The Hive
 * post's author/permlink is what the memo and the share link carry; an upload's
 * views are filed under its asset id.
 */
async function resolveVideo(db, author, permlink) {
  const embed = await db.collection('embed-video').findOne(
    { hive_author: author, hive_permlink: permlink },
    { projection: { owner: 1, permlink: 1, hive_title: 1, thumbnail_url: 1, short: 1, status: 1 } },
  );
  if (embed) {
    return {
      playerOwner: embed.owner, playerPermlink: embed.permlink, playerType: 'embed',
      title: embed.hive_title || '', thumbnail: embed.thumbnail_url || '', short: !!embed.short,
    };
  }
  const legacy = await db.collection('videos').findOne(
    { owner: author, permlink },
    { projection: { owner: 1, permlink: 1, title: 1, thumbnail: 1, isShort: 1 } },
  );
  if (legacy) {
    return {
      playerOwner: legacy.owner, playerPermlink: legacy.permlink, playerType: 'legacy',
      title: legacy.title || '', thumbnail: legacy.thumbnail || '', short: !!legacy.isShort,
    };
  }
  return null;
}

/** The creator's Share & earn settings. Default: pools from others are welcome. */
async function getPrefs(db, account) {
  const doc = await db.collection(PREFS).findOne({ _id: account }, { projection: { acceptOthers: 1 } });
  return { acceptOthers: !doc || doc.acceptOthers !== false };
}

async function setPrefs(db, account, { acceptOthers }) {
  await db.collection(PREFS).updateOne(
    { _id: account },
    { $set: { acceptOthers: acceptOthers !== false, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true },
  );
  return getPrefs(db, account);
}

/**
 * May someone other than the creator fund this video? Null when yes, else why not:
 *   creator_declined   the creator's setting refuses pools from others
 *   not_open_to_pools  nobody may earn from this creator or post (reward-blocked by
 *                      an admin, the post declines payouts, or the creator is hidden)
 * `video` is resolveVideo's answer (its player keys find a declined post).
 */
async function othersRefusedFor(db, author, video, deps = {}) {
  if ((deps.isHidden || isHiddenSync)(author)) return 'not_open_to_pools';
  const blocked = deps.rewardBlocked || creatorRewardBlocked;
  const declines = deps.declinesRewards || contentDeclinesRewards;
  const [prefs, isBlocked, isDeclined] = await Promise.all([
    getPrefs(db, author),
    blocked(author),
    video ? declines({ kind: 'video', owner: video.playerOwner, permlink: video.playerPermlink }) : false,
  ]);
  if (isBlocked || isDeclined) return 'not_open_to_pools';
  if (!prefs.acceptOthers) return 'creator_declined';
  return null;
}

/**
 * Tell the creator that someone else put money on their video: one push to their
 * browsers. The bell reads the funding rows themselves (fundingSource). Never
 * throws: a missed buzz must not undo a credited transfer.
 */
async function notifyCreator(f, video) {
  try {
    // Loaded here so the service does not need web push configured to run.
    // eslint-disable-next-line global-require
    const push = require('../utils/webPush');
    await push.sendToUser(f.author, {
      title: `@${f.from} funded Share & earn on your video`,
      body: `${fmtAmount(f.amount, f.symbol || 'HBD')} for the people who share "${(video && video.title) || f.permlink}"`,
      url: `/watch?v=${f.author}/${f.permlink}`,
      tag: `share-funded:${f._id}`,
    });
  } catch (err) {
    console.warn(`[share-bounty] could not notify @${f.author}: ${err && err.message}`);
  }
}

/** Queue a transfer back to its sender. Idempotent on the txid. */
async function queueReturn(db, f, reason) {
  await db.collection(FUNDINGS).updateOne({ _id: f._id }, { $set: { status: 'returned', reason } });
  await db.collection(PAYOUTS).updateOne(
    { _id: `return:${f._id}` },
    {
      $setOnInsert: {
        kind: 'return', to: f.from, amount: f.amount, symbol: f.symbol, fundingId: f._id,
        memo: `3Speak Share & earn: your transfer is returned (${reason.replace(/_/g, ' ')})`,
        status: 'pending', attempts: 0, createdAt: new Date(),
      },
    },
    { upsert: true },
  );
}

/**
 * Credit one transfer to the bounty account. Exactly once per txid: the funding
 * row's _id IS the txid, so a second scan, a claim racing the scan, or a restart
 * re-reading the same block all stop at the insert.
 *
 * @returns {Promise<string>} what happened: 'opened' | 'topped_up' | 'returned' | 'seen' | 'ignored'
 */
async function creditTransfer(db, entry, deps = {}) {
  const e = entry && entry[1];
  const op = e && e.op;
  if (!op || op[0] !== 'transfer' || !e.trx_id) return 'ignored';
  const t = op[1];
  if (String(t.to || '').toLowerCase() !== CONFIG.account) return 'ignored';
  const target = parseMemo(t.memo);
  if (!target) return 'ignored';

  const asset = parseAsset(t.amount);
  // HIVE is priced BEFORE the row is written: a price that cannot be read fails
  // the scan, which reads this transfer again next run (a written row would stop it).
  const hiveRates = asset.symbol === 'HIVE' && asset.amount > 0 ? hiveRatesAt(await hivePrice(deps)) : null;
  const at = e.timestamp ? new Date(`${e.timestamp}Z`) : new Date();
  const f = {
    _id: e.trx_id, from: String(t.from || '').toLowerCase(), amount: round3(asset.amount), symbol: asset.symbol,
    memo: String(t.memo || '').slice(0, 300), author: target.author, permlink: target.permlink,
    at, status: 'new', createdAt: new Date(),
  };
  try {
    await db.collection(FUNDINGS).insertOne(f);
  } catch (err) {
    if (err && err.code === 11000) return 'seen';
    throw err;
  }

  if ((asset.symbol !== 'HBD' && asset.symbol !== 'HIVE') || !(f.amount > 0)) { await queueReturn(db, f, 'only_hbd_or_hive'); return 'returned'; }
  const video = await (deps.resolveVideo || resolveVideo)(db, target.author, target.permlink);
  if (!video) { await queueReturn(db, f, 'no_such_video'); return 'returned'; }
  if (f.from !== target.author) {
    const refused = await othersRefusedFor(db, target.author, video, deps);
    if (refused) { await queueReturn(db, f, refused); return 'returned'; }
  }
  const how = await creditFunding(db, f, video, { hiveRates }, deps);
  if (how === 'below_the_minimum') { await queueReturn(db, f, 'below_the_minimum'); return 'returned'; }
  return how;
}

/** What it takes to open a pool in a currency (null: HIVE without a price). */
function minOpenOf(symbol, { hiveRates } = {}) {
  if (symbol === 'HIVE') return hiveRates ? hiveRates.minOpen : null;
  if (symbol === 'POINTS') return CONFIG.minPoints;
  return CONFIG.minHbd;
}

/**
 * Put one checked funding row (`f`, already in FUNDINGS with status 'new') into
 * the video's running pool, or open one with it. Any currency tops up a running
 * pool; opening takes the currency's minimum. The first HIVE or points of a pool
 * lock that pot's rate (rateOf). Returns 'opened' | 'topped_up', or
 * 'below_the_minimum' (nothing credited: the caller returns the money).
 */
async function creditFunding(db, f, video, { hiveRates } = {}, deps = {}) {
  const pot = POTS[f.symbol];
  if (!pot) throw new Error(`no pot for ${f.symbol}`);
  const fromOther = f.from !== f.author;
  const locks = {};
  if (f.symbol === 'HIVE' && hiveRates) locks.hivePerView = hiveRates.perView;
  if (f.symbol === 'POINTS') locks.pointsPerView = CONFIG.pointsPerView;
  const credited = async (bountyId, how) => {
    await db.collection(FUNDINGS).updateOne({ _id: f._id }, { $set: { status: 'credited', bountyId } });
    if (fromOther) await (deps.notifyCreator || notifyCreator)(f, video);
    return how;
  };

  const bounties = db.collection(BOUNTIES);
  // Twice at most: a top-up, or an open that loses a race to another open and
  // becomes a top-up of the winner.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const topped = await bounties.findOneAndUpdate(
      { author: f.author, permlink: f.permlink, status: 'active' },
      { $inc: { [pot.field]: f.amount, fundings: 1 }, $addToSet: { funders: f.from }, $set: { updatedAt: new Date() } },
      { returnDocument: 'after' },
    );
    const doc = topped && (topped.value !== undefined ? topped.value : topped);
    if (doc && doc._id) {
      // The first of a currency on this pool sets its rate; a later one never moves it.
      for (const [k, v] of Object.entries(locks)) {
        if (!doc[k]) await bounties.updateOne({ _id: doc._id, [k]: { $exists: false } }, { $set: { [k]: v } });
      }
      return credited(doc._id, 'topped_up');
    }
    const min = minOpenOf(f.symbol, { hiveRates });
    if (min === null || f.amount < min) return 'below_the_minimum';
    const startsAt = f.at;
    const bounty = {
      author: f.author, permlink: f.permlink, funder: f.from, funders: [f.from], ...video,
      funded: 0, fundedHive: 0, fundedPoints: 0, [pot.field]: f.amount, ...locks,
      fundings: 1, startsAt, endsAt: new Date(startsAt.getTime() + CONFIG.days * DAY_MS),
      feePct: CONFIG.feePct, status: 'active', createdAt: new Date(), updatedAt: new Date(),
    };
    try {
      const res = await bounties.insertOne(bounty);
      return credited(res.insertedId, 'opened');
    } catch (err) {
      if (!(err && err.code === 11000)) throw err;
    }
  }
  throw new Error(`could not credit ${f._id}`);
}

/** A points funding that cannot go in: the spend refunds the points. */
class ShareFundError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const POINTS_REFUSALS = {
  no_such_video: [404, 'That video cannot be found.'],
  creator_declined: [409, 'This creator does not take pools from others.'],
  not_open_to_pools: [409, 'This video cannot have a pool.'],
  below_the_minimum: [409, 'That is below what it takes to open a pool.'],
  invalid: [400, 'Points come in whole numbers.'],
};
const shareFundError = (code) => new ShareFundError(POINTS_REFUSALS[code][0], code, POINTS_REFUSALS[code][1]);

/**
 * Whether `user` may put `amount` points into the pool of author/permlink, checked
 * BEFORE the burn so a refusal costs nothing. Returns the video, or throws a
 * ShareFundError. The completer checks again (a setting may change meanwhile).
 */
async function checkPointsFunding(db, { user, author, permlink, amount }, deps = {}) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 10000000) throw shareFundError('invalid');
  const video = await (deps.resolveVideo || resolveVideo)(db, author, permlink);
  if (!video) throw shareFundError('no_such_video');
  if (user !== author) {
    const refused = await othersRefusedFor(db, author, video, deps);
    if (refused) throw shareFundError(refused);
  }
  if (amount < CONFIG.minPoints) {
    const running = await db.collection(BOUNTIES).countDocuments({ author, permlink, status: 'active' }, { limit: 1 });
    if (!running) throw shareFundError('below_the_minimum');
  }
  return video;
}

/**
 * Book a paid points spend into the pool: exactly once per spend id (the funding
 * row's _id is `points:<spendId>`). Throws ShareFundError when it cannot go in any
 * more, so the points spend refunds. Returns { outcome: 'opened' | 'topped_up' }.
 */
async function creditPointsFunding(db, { spendId, from, amount, author, permlink }, deps = {}) {
  const user = String(from).toLowerCase();
  const f = {
    _id: `points:${spendId}`, from: user, amount: Math.floor(Number(amount)), symbol: 'POINTS', spendId: String(spendId),
    memo: '', author, permlink, at: deps.now || new Date(), status: 'new', createdAt: new Date(),
  };
  try {
    await db.collection(FUNDINGS).insertOne(f);
  } catch (err) {
    if (!(err && err.code === 11000)) throw err;
    const prev = await db.collection(FUNDINGS).findOne({ _id: f._id });
    if (prev && prev.status === 'credited') return { outcome: prev.outcome || 'topped_up' };
    throw shareFundError(prev && prev.reason && POINTS_REFUSALS[prev.reason] ? prev.reason : 'not_open_to_pools');
  }
  const refuse = async (code) => {
    await db.collection(FUNDINGS).updateOne({ _id: f._id }, { $set: { status: 'refused', reason: code } });
    throw shareFundError(code);
  };
  let video;
  try {
    video = await checkPointsFunding(db, { user, author, permlink, amount: f.amount }, deps);
  } catch (err) {
    if (err instanceof ShareFundError) return refuse(err.code);
    throw err;
  }
  const how = await creditFunding(db, f, video, {}, deps);
  if (how === 'below_the_minimum') return refuse('below_the_minimum');
  await db.collection(FUNDINGS).updateOne({ _id: f._id }, { $set: { outcome: how } });
  return { outcome: how };
}

/** A points burn that failed on chain after a fast answer: its points leave the pool again. */
async function undoPointsFunding(db, spendId) {
  const res = await db.collection(FUNDINGS).findOneAndUpdate(
    { _id: `points:${spendId}`, status: 'credited' },
    { $set: { status: 'reversed', reversedAt: new Date() } },
  );
  const f = res && (res.value !== undefined ? res.value : res);
  if (!f || !f._id) return false;
  await db.collection(BOUNTIES).updateOne(
    { _id: f.bountyId, status: 'active' },
    { $inc: { fundedPoints: -f.amount, fundings: -1 }, $set: { updatedAt: new Date() } },
  );
  return true;
}

/* Where the last scan reached, in memory: after a restart the first scan reads
 * FIRST_SCAN_MS back. One scan at a time, shared by the timer and claims. */
let coveredUntilMs = 0;
let scanning = null;

async function scanFundings(db = getDb(), deps = {}) {
  if (scanning) return scanning;
  scanning = (async () => {
    const started = Date.now();
    const since = coveredUntilMs ? coveredUntilMs - OVERLAP_MS : started - FIRST_SCAN_MS;
    const ops = await (deps.transfersSince || transfersSince)(CONFIG.account, since, { pageSize: coveredUntilMs ? 200 : 1000 });
    await ensureIndexes(db);
    const counts = {};
    for (const entry of ops || []) {
      const r = await creditTransfer(db, entry, deps);
      counts[r] = (counts[r] || 0) + 1;
    }
    coveredUntilMs = started;
    const moved = (counts.opened || 0) + (counts.topped_up || 0) + (counts.returned || 0);
    if (moved) console.log(`[share-bounty] fundings: ${counts.opened || 0} opened, ${counts.topped_up || 0} topped up, ${counts.returned || 0} returned`);
    return counts;
  })();
  try {
    return await scanning;
  } finally {
    scanning = null;
  }
}

/** Everyone who funded a bounty. Pools opened before `funders` existed have the opener only. */
function fundersOf(bounty) {
  if (Array.isArray(bounty.funders) && bounty.funders.length) return bounty.funders;
  return bounty.funder ? [bounty.funder] : [];
}

/** A funder's entry per currency: `amount` is HBD (as before HIVE and points existed). */
const CONTRIBUTION_KEY = { HBD: 'amount', HIVE: 'hive', POINTS: 'points' };

/**
 * What each account put into each bounty, from the credited funding rows:
 * Map(String(bountyId) -> [{ name, amount, hive, points }]), biggest first (HBD,
 * then HIVE, then points). One read for a list.
 */
async function contributions(db, bountyIds) {
  const out = new Map();
  if (!bountyIds.length) return out;
  const rows = await db.collection(FUNDINGS).aggregate([
    { $match: { bountyId: { $in: bountyIds }, status: 'credited' } },
    { $group: { _id: { b: '$bountyId', from: '$from', symbol: '$symbol' }, amount: { $sum: '$amount' } } },
  ]).toArray();
  const byKey = new Map();
  for (const r of rows) {
    const k = String(r._id.b);
    const key = CONTRIBUTION_KEY[r._id.symbol || 'HBD'];
    if (!key) continue;
    if (!out.has(k)) out.set(k, []);
    const id = `${k}\u0000${r._id.from}`;
    let entry = byKey.get(id);
    if (!entry) {
      entry = { name: r._id.from, amount: 0, hive: 0, points: 0 };
      byKey.set(id, entry);
      out.get(k).push(entry);
    }
    entry[key] = key === 'points' ? Math.round(entry[key] + r.amount) : round3(entry[key] + r.amount);
  }
  for (const list of out.values()) {
    list.sort((a, b) => b.amount - a.amount || b.hive - a.hive || b.points - a.points || a.name.localeCompare(b.name));
  }
  return out;
}

/**
 * The refund split by what each funder put in. Pure. Each share is rounded down to
 * the currency's step (0.001, or a whole point with `dp` 0) and the remainder goes
 * to the biggest funder, so the parts add up to the refund exactly. `parts` is
 * [{ name, amount }]; nothing to split = [].
 */
function splitRefund(refund, parts, dp = 3) {
  const step = 10 ** -dp;
  const total = parts.reduce((n, p) => n + p.amount, 0);
  if (!(refund >= step - 1e-9) || !(total > 0)) return [];
  const byName = new Map();
  for (const p of parts) byName.set(p.name, (byName.get(p.name) || 0) + p.amount);
  const list = [...byName.entries()].map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
  const shares = list.map((p) => ({ to: p.name, amount: floorTo((refund * p.amount) / total, dp) }));
  const rest = roundTo(refund - shares.reduce((n, s) => n + s.amount, 0), dp);
  shares[0].amount = roundTo(shares[0].amount + rest, dp);
  return shares.filter((s) => s.amount >= step - 1e-9);
}

/**
 * Counted views for one bounty, by sharer. `until` caps the window (default: now,
 * or the bounty's end).
 */
async function tally(db, bounty, { until } = {}) {
  const end = new Date(Math.min((until || new Date()).getTime(), new Date(bounty.endsAt).getTime()));
  const rows = await db.collection(VIEWS).find(
    { owner: bounty.playerOwner, permlink: bounty.playerPermlink, at: { $gte: new Date(bounty.startsAt), $lt: end } },
    { projection: { sharer: 1, key: 1, signed: 1, day: 1, userAgent: 1, at: 1 } },
  ).sort({ at: 1 }).toArray();

  // Neither the creator nor anyone who put money in earns from the pool.
  const excluded = new Set([bounty.author, ...fundersOf(bounty)]);
  const seen = new Set();
  const sharers = new Map();
  let views = 0;
  let weight = 0;
  for (const r of rows) {
    const sharer = String(r.sharer || '').toLowerCase();
    if (!NAME_RE.test(sharer) || excluded.has(sharer)) continue;
    if (!r.key || isCrawlerUa(r.userAgent)) continue;
    const day = r.day || new Date(r.at).toISOString().slice(0, 10);
    const viewer = `${day}:${r.key}`;
    if (seen.has(viewer)) continue;           // this viewer already counted today
    seen.add(viewer);
    const s = sharers.get(sharer) || { sharer, views: 0, signedViews: 0, weight: 0 };
    s.views += 1;
    if (r.signed) s.signedViews += 1;
    s.weight += 1;
    sharers.set(sharer, s);
    views += 1;
    weight += 1;
  }
  return { views, weight, sharers: [...sharers.values()].sort((a, b) => b.weight - a.weight || a.sharer.localeCompare(b.sharer)) };
}

/**
 * The split for a pool and a tally. Pure: used for the live estimate and the
 * settlement alike, so what a sharer is shown is what the settlement would pay.
 * `valid` limits payees to names known to be real accounts. `rate` is the pot's
 * terms (rateOf): what a view pays, the smallest payout and the decimals; HBD by
 * default.
 */
function plan(funded, sharers, { valid, rate } = {}) {
  const { perView, minPayout, dp } = rate || rateOf(null, 'HBD');
  const fee = CONFIG.feePct / 100;
  const net = funded * (1 - fee);
  const payees = sharers.filter((s) => s.weight > 0 && (!valid || valid.has(s.sharer)));
  const totalWeight = payees.reduce((n, s) => n + s.weight, 0);
  // A pot without a rate (HIVE on a pool from before the rate was kept) splits by share alone.
  const capped = perView > 0 && totalWeight * perView <= net;
  const rewards = [];
  for (const s of payees) {
    const amount = floorTo(capped ? s.weight * perView : (net * s.weight) / totalWeight, dp);
    if (amount >= minPayout - 1e-9 && amount > 0) rewards.push({ to: s.sharer, amount, views: s.views, weight: s.weight });
  }
  const paid = roundTo(rewards.reduce((n, r) => n + r.amount, 0), dp);
  const feeAmount = fee > 0 ? Math.min(roundTo((paid * fee) / (1 - fee), dp), roundTo(funded - paid, dp)) : 0;
  const refund = Math.max(0, roundTo(funded - paid - feeAmount, dp));
  return { rewards, paid, fee: feeAmount, refund };
}

/** Which of these names are Hive accounts. Throws when it cannot tell. */
let hiveClient = null;
function getClient() {
  if (hiveClient) return hiveClient;
  const nodes = HIVE_RPC_ENDPOINTS.filter((u) => /^https?:\/\//.test(u) && !/testnet/.test(u));
  hiveClient = new Client(nodes.length ? nodes : ['https://api.hive.blog']);
  return hiveClient;
}

async function existingAccounts(names, deps = {}) {
  const client = deps.client || getClient();
  const found = new Set();
  for (let i = 0; i < names.length; i += 100) {
    const accounts = await client.database.getAccounts(names.slice(i, i + 100));
    for (const a of accounts || []) if (a && a.name) found.add(String(a.name).toLowerCase());
  }
  return found;
}

/**
 * Settle every bounty whose window has closed. Claim-then-plan: the status flips
 * to `settling` first, so two runs never plan one bounty twice; the payout rows'
 * ids are deterministic, so a crash mid-plan re-plans onto the same rows.
 */
async function settleDue(db = getDb(), deps = {}) {
  const now = deps.now || new Date();
  const bounties = db.collection(BOUNTIES);
  const due = await bounties.find({
    $or: [
      { status: 'active', endsAt: { $lte: new Date(now.getTime() - SETTLE_GRACE_MS) } },
      { status: 'settling' }, // a run that stopped half way
    ],
  }).limit(50).toArray();
  let settled = 0;
  for (const b of due) {
    if (b.status === 'active') {
      const claimed = await bounties.updateOne({ _id: b._id, status: 'active' }, { $set: { status: 'settling', updatedAt: new Date() } });
      if (!claimed.modifiedCount) continue;
    }
    const t = await tally(db, b, { until: new Date(b.endsAt) });
    let valid;
    try {
      valid = t.sharers.length ? await existingAccounts(t.sharers.map((s) => s.sharer), deps) : new Set();
    } catch (err) {
      // Cannot confirm anybody: try again next run rather than pay on an assumption
      // or refund what sharers earned.
      console.warn(`[share-bounty] ${b.author}/${b.permlink}: account check failed (${err.message}), settling next run`);
      continue;
    }
    const ops = [];
    const bySymbol = {};
    const parts = (await contributions(db, [b._id])).get(String(b._id)) || [];
    const ref = `share:${b.author}/${b.permlink}`;
    // One plan per pot, on the same views. HBD rows keep their ids from before
    // the other pots existed (a pool settling across a deploy re-plans onto them).
    for (const symbol of SYMBOLS) {
      const funded = potOf(b, symbol);
      if (!(funded > 0)) continue;
      const rate = rateOf(b, symbol);
      const p = plan(funded, t.sharers, { valid, rate });
      const tag = symbol === 'HBD' ? '' : `${symbol.toLowerCase()}:`;
      for (const r of p.rewards) {
        ops.push({
          updateOne: {
            filter: { _id: `${b._id}:reward:${tag}${r.to}` },
            update: {
              $setOnInsert: {
                kind: 'reward', bountyId: b._id, to: r.to, amount: r.amount, symbol, ref,
                memo: `3Speak Share & earn: your reward for sharing @${b.author}/${b.permlink}`,
                views: r.views, status: 'pending', attempts: 0, createdAt: new Date(),
              },
            },
            upsert: true,
          },
        });
      }
      // What nobody earned goes back to everyone who put this currency in, by what each put in.
      const key = CONTRIBUTION_KEY[symbol];
      let own = parts.map((x) => ({ name: x.name, amount: x[key] || 0 })).filter((x) => x.amount > 0);
      if (!own.length && symbol === 'HBD' && b.funder) own = [{ name: b.funder, amount: funded }];
      const refunds = splitRefund(p.refund, own, rate.dp);
      for (const r of refunds) {
        ops.push({
          updateOne: {
            filter: { _id: `${b._id}:refund:${tag}${r.to}` },
            update: {
              $setOnInsert: {
                kind: 'refund', bountyId: b._id, to: r.to, amount: r.amount, symbol, ref,
                memo: `3Speak Share & earn: the unused part of what you put into the pool for @${b.author}/${b.permlink}`,
                status: 'pending', attempts: 0, createdAt: new Date(),
              },
            },
            upsert: true,
          },
        });
      }
      bySymbol[symbol] = { sharers: p.rewards.length, paid: p.paid, fee: p.fee, refund: p.refund, refunds: refunds.length, refundTo: refunds.map((r) => r.to) };
    }
    if (ops.length) await db.collection(PAYOUTS).bulkWrite(ops, { ordered: false });
    const hbd = bySymbol.HBD || { sharers: 0, paid: 0, fee: 0, refund: 0, refunds: 0 };
    await bounties.updateOne({ _id: b._id }, {
      $set: {
        status: 'settled', settledAt: new Date(), updatedAt: new Date(),
        result: {
          views: t.views, weight: t.weight, sharers: hbd.sharers, paid: hbd.paid, fee: hbd.fee, refund: hbd.refund, refunds: hbd.refunds,
          bySymbol: Object.fromEntries(Object.entries(bySymbol).map(([k, v]) => [k, { sharers: v.sharers, paid: v.paid, fee: v.fee, refund: v.refund, refunds: v.refunds }])),
        },
      },
    });
    const said = Object.entries(bySymbol).map(([k, v]) => `${fmtAmount(v.paid, k)} to ${v.sharers} sharer(s), fee ${fmtAmount(v.fee, k)}, ${fmtAmount(v.refund, k)} back to ${v.refundTo.map((n) => `@${n}`).join(', ') || 'nobody'}`);
    console.log(`[share-bounty] settled ${b.author}/${b.permlink}: ${t.views} views; ${said.join('; ') || 'nothing in it'}`);
    settled += 1;
  }
  return settled;
}

/**
 * The creator ends a pool that holds someone else's money on their video. The
 * window closes now; settleDue takes it after the usual grace, so it is paid
 * exactly like a pool that ran its course: sharers keep what they earned, the fee
 * is only on that, the rest goes back to the funders. A pool only the creator
 * funded is theirs to let run: ending it early is refused (`own_pool`).
 *
 * @returns {Promise<{ ok: boolean, error?: string, bounty?: object }>}
 */
async function endEarly(db, { author, permlink, by, now = new Date() }) {
  if (by !== author) return { ok: false, error: 'not_the_creator' };
  const b = await db.collection(BOUNTIES).findOne({ author, permlink, status: 'active' });
  if (!b) return { ok: false, error: 'no_running_pool' };
  if (!fundersOf(b).some((n) => n !== author)) return { ok: false, error: 'own_pool' };
  const endsAt = new Date(Math.min(now.getTime(), new Date(b.endsAt).getTime()));
  const res = await db.collection(BOUNTIES).findOneAndUpdate(
    { _id: b._id, status: 'active' },
    { $set: { endsAt, endedEarly: true, endedBy: by, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  const doc = res && (res.value !== undefined ? res.value : res);
  if (!doc || !doc._id) return { ok: false, error: 'no_running_pool' };
  console.log(`[share-bounty] @${by} ended the pool on @${author}/${permlink} early`);
  return { ok: true, bounty: doc };
}

/**
 * Pay the pending points rows: into the points ledger (rewards as 'payout', the
 * unused part as 'refund'), never a Hive transfer. Claim-then-apply per row, so a
 * row is applied once; one stopped between the two is left `sending` and goes to
 * review like a transfer. Waits while points are off on this instance.
 */
async function payPointsPending(db, deps = {}) {
  // Loaded here: the service runs without the points module wherever points are off.
  /* eslint-disable global-require */
  const enabled = deps.pointsEnabled || require('./points/config').pointsEnabled;
  if (!enabled()) return 0;
  const apply = deps.applyPoints || require('./points/points').applyPointsNow;
  /* eslint-enable global-require */
  const payouts = db.collection(PAYOUTS);
  const rows = await payouts.find({ status: 'pending', symbol: 'POINTS' }).limit(200).toArray();
  let paid = 0;
  for (const p of rows) {
    const claim = await payouts.findOneAndUpdate(
      { _id: p._id, status: 'pending' },
      { $set: { status: 'sending', sendStartedAt: new Date() }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    const row = claim && (claim.value !== undefined ? claim.value : claim);
    if (!row || row.status !== 'sending') continue;
    try {
      await apply(new Map([[row.to, Math.floor(row.amount)]]), row.kind === 'reward' ? 'payout' : 'refund', row.ref || 'share');
      await payouts.updateOne({ _id: row._id }, { $set: { status: 'paid', paidAt: new Date() }, $unset: { lastError: '' } });
      paid += 1;
    } catch (err) {
      // Not applied (the store refused): safe to try again.
      await payouts.updateOne({ _id: row._id }, {
        $set: { status: (row.attempts || 1) >= PAYOUT_MAX_ATTEMPTS ? 'review' : 'pending', lastError: String(err && err.message).slice(0, 300), lastTriedAt: new Date() },
      });
      console.error(`[share-bounty] ${row.amount} points to @${row.to} failed (attempt ${row.attempts}): ${err && err.message}`);
    }
  }
  return paid;
}

/** Send what is pending. Claim-then-send per row, like the ad payouts. Points rows go to the ledger (payPointsPending). */
async function payPending(db = getDb(), deps = {}) {
  const payouts = db.collection(PAYOUTS);
  await payouts.updateMany(
    { status: 'sending', sendStartedAt: { $lt: new Date(Date.now() - STALE_SENDING_MS) } },
    { $set: { status: 'review', lastError: 'interrupted while sending: check the chain (or the points ledger) before resending' } },
  );
  const pointsPaid = await payPointsPending(db, deps).catch((e) => {
    console.error('[share-bounty] points payouts failed:', e && e.message);
    return 0;
  });
  const pending = await payouts.find({ status: 'pending', symbol: { $ne: 'POINTS' } }).limit(200).toArray();
  if (!pending.length) return { sent: 0, pointsPaid, dryRun: !ACTIVE_KEY && !deps.client };
  if (!ACTIVE_KEY && !deps.client) {
    console.log(`[share-bounty] DRY RUN: ${pending.length} transfer(s) totalling ${SYMBOLS.filter((k) => k !== 'POINTS').map((k) => fmtAmount(pending.filter((p) => p.symbol === k).reduce((n, p) => n + p.amount, 0), k)).join(' + ')} would be sent from @${CONFIG.account}`);
    return { sent: 0, pointsPaid, dryRun: true };
  }
  const client = deps.client || getClient();
  const key = deps.key || PrivateKey.fromString(ACTIVE_KEY);
  // What the bounty account already sent, read once per run and only for rows with
  // a failed attempt behind them. `deps.sentTransfersSince` is the tests' chain.
  const findSent = sentTransferFinder(CONFIG.account, { read: deps.sentTransfersSince || sentTransfersSince });
  let sent = 0;
  for (const p of pending) {
    const claim = await payouts.findOneAndUpdate(
      { _id: p._id, status: 'pending' },
      { $set: { status: 'sending', sendStartedAt: new Date() }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    const row = claim && (claim.value !== undefined ? claim.value : claim);
    if (!row || row.status !== 'sending') continue;
    const amount = `${fmt3(row.amount)} ${row.symbol}`;
    const paid = (trxId) => payouts.updateOne({ _id: row._id }, {
      $set: { status: 'paid', paidAt: new Date(), ...(trxId ? { trxId } : {}) }, $unset: { lastError: '', lastCheckError: '' },
    });

    /* 🚨 An earlier attempt failed, and may have landed anyway (a node can broadcast
     * and still answer with an error). Look on chain first; a transfer another row
     * already owns (same recipient, amount and memo) is not this one. If the chain
     * cannot be read, nothing is sent: the row waits for the next run. */
    const earlier = row.firstSendAt || (p.lastError ? p.sendStartedAt : null);
    if (earlier) {
      let landed = null;
      try {
        const candidates = await findSent({ to: row.to, amount, memo: row.memo, sinceMs: new Date(earlier).getTime() - CHAIN_CHECK_SLACK_MS });
        for (const t of candidates) {
          if (!(await payouts.countDocuments({ trxId: t.trx_id, _id: { $ne: row._id } }, { limit: 1 }))) { landed = t; break; }
        }
      } catch (err) {
        const msg = String(err && err.message).slice(0, 300);
        await payouts.updateOne({ _id: row._id }, {
          $set: { status: 'pending', lastTriedAt: new Date(), lastCheckError: msg }, $inc: { attempts: -1 },
        });
        console.error(`[share-bounty] transfer to @${row.to} held: could not check the chain for an earlier attempt (${msg}), next run`);
        continue;
      }
      if (landed) {
        await paid(landed.trx_id);
        sent += 1;
        console.log(`[share-bounty] ${amount} to @${row.to} landed on an earlier attempt (trx ${landed.trx_id}), not sent again`);
        continue;
      }
    }

    // When this row was first tried, written BEFORE the broadcast (kept on retries).
    await payouts.updateOne({ _id: row._id }, { $min: { firstSendAt: new Date() } });
    try {
      const result = await client.broadcast.sendOperations([['transfer', {
        from: CONFIG.account, to: row.to, amount, memo: row.memo,
      }]], key);
      await paid(result && result.id);
      sent += 1;
    } catch (err) {
      const park = (row.attempts || 1) >= PAYOUT_MAX_ATTEMPTS;
      await payouts.updateOne({ _id: row._id }, {
        $set: { status: park ? 'review' : 'pending', lastError: String(err && err.message).slice(0, 300), lastTriedAt: new Date() },
      });
      console.error(`[share-bounty] transfer to @${row.to} failed (attempt ${row.attempts}): ${err && err.message}`);
    }
  }
  return { sent, pointsPaid, dryRun: false };
}

let running = false;
async function runOnce(deps = {}) {
  if (!CONFIG.enabled || running) return;
  running = true;
  try {
    const db = getDb();
    await ensureIndexes(db);
    await scanFundings(db, deps).catch((e) => console.error('[share-bounty] scan failed:', e && e.message));
    await settleDue(db, deps).catch((e) => console.error('[share-bounty] settle failed:', e && e.message));
    await payPending(db, deps).catch((e) => console.error('[share-bounty] pay failed:', e && e.message));
  } finally {
    running = false;
  }
}

function schedule() {
  if (!CONFIG.enabled) {
    console.log('Share bounties disabled (SHARE_BOUNTIES_ENABLED is not true)');
    return null;
  }
  const ms = CONFIG.intervalMin * 60 * 1000;
  const first = setTimeout(() => {
    runOnce();
    setInterval(() => runOnce(), ms).unref?.();
  }, 90 * 1000);
  first.unref?.();
  console.log(`Share bounties: scan + settle every ${CONFIG.intervalMin} min (first run in 90 s)${ACTIVE_KEY ? '' : ', DRY RUN (no active key)'}`);
  return first;
}

module.exports = {
  CONFIG, BOUNTIES, FUNDINGS, PAYOUTS, VIEWS, PREFS, POTS, SYMBOLS,
  memoFor, parseMemo, resolveVideo, creditTransfer, scanFundings, tally, plan, settleDue, payPending,
  runOnce, schedule, ensureIndexes,
  getPrefs, setPrefs, othersRefusedFor, fundersOf, contributions, splitRefund, endEarly, notifyCreator,
  potOf, rateOf, fmtAmount, hivePrice, hiveRatesAt, cachedHiveRates, parsePrice,
  ShareFundError, checkPointsFunding, creditPointsFunding, undoPointsFunding,
  _test: {
    reset() { coveredUntilMs = 0; scanning = null; running = false; indexesEnsured = false; priceCache = { at: 0, price: 0 }; },
    setPrice(price) { priceCache = { at: Date.now(), price }; },
  },
};
