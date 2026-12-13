/**
 * Pays creators (and the communities they post in) for ads their videos carried.
 *
 * WHY A PERIOD POOL, AND NOT PER CAMPAIGN
 * The obvious design — take a campaign's fee, divide by the impressions that
 * campaign delivered, pay those creators — is wrong, and wrong in a way creators
 * would notice immediately. Per-impression value would then depend on the campaign
 * that happened to be shown, not on the audience the creator brought:
 *
 *     50 HBD over 7 days delivering   100 plays → 0.2500 HBD per play
 *     50 HBD over 90 days delivering 2000 plays → 0.0125 HBD per play
 *
 * Two creators with identical delivery would be paid twenty times differently
 * because the rotation gave one of them the short expensive flight. So instead:
 * every campaign accrues revenue PRO RATA over its own flight, all accruals inside
 * a period are pooled, and that pool is divided by every impression in the period.
 * One rate for everyone, per period.
 *
 * It also fixes the other half of the problem — WHEN. Settling at flight end meant
 * a creator could wait up to 90 days for a share of a campaign that finished on
 * someone else's schedule. Periods close on a fixed cadence and pay everyone
 * together, whether or not any particular flight has ended.
 *
 * A period with no impressions does not lose the money: its pool carries into the
 * next period, because the advertiser paid for the time either way and the pool
 * belongs to the creator side regardless of when it gets distributed.
 *
 * DRY RUN unless AD_PAYOUT_ACTIVE_KEY is set — and note a Hive `transfer` needs the
 * ACTIVE authority, not the posting key everything else here uses. Without it the
 * plan is computed, stored and logged, and nothing moves. That is the correct
 * default for code that sends money.
 */
const { Client, PrivateKey } = require('@hiveio/dhive');
const { getDb } = require('../utils/db');
const {
  HIVE_RPC_ENDPOINTS, AD_CAMPAIGNS_COLLECTION, AD_IMPRESSIONS_COLLECTION,
  AD_PAYOUTS_COLLECTION, AD_PAYOUT_PERIODS_COLLECTION, AD_CREATOR_POOL_PCT,
  AD_EXCLUDED_ACCOUNTS, AD_REWARD_FLAG_COLLECTION, AD_PAYOUT_MIN_REPUTATION,
  AD_DEFAULT_COMMUNITY_PCT, AD_CREATOR_PREFS_COLLECTION, AD_PAYMENT_ACCOUNT,
  AD_PAYOUTS_ENABLED, AD_PAYOUT_INTERVAL_H, AD_PAYOUT_RETRY_MIN, AD_PAYOUT_MIN_HBD, AD_CREDIT_MIN_HBD, AD_PAYOUT_PERIOD_DAYS, AD_PAYOUT_PERIOD_OFFSET_MIN, AD_PAYMENTS_COLLECTION, AD_BOOKING_EXPIRY_DAYS,
  AD_VIEWER_POOL_PCT, AD_VIEWER_WATCH_COLLECTION, AD_REFERRAL_POOL_PCT,
  AD_ENCODER_POOL_PCT, AD_ENCODER_ACCOUNT,
  AD_LISTENER_LISTEN_COLLECTION,
  AD_EARNER_REFERRAL_PCT, AD_EARNER_REFERRAL_DAYS,
} = require('../utils/config');

const { STATES } = require('../utils/adModel');
// The chain is the authority on which community a post was published to — see
// resolveCommunities() for why a Mongo read alone was not enough.
const { hiveRpcBatch, sentTransferFinder, sentTransfersSince } = require('../utils/hive');
const { isNoSuchPost } = require('../utils/adVideoExists');

const ACTIVE_KEY = (process.env.AD_PAYOUT_ACTIVE_KEY || '').trim();
const SOURCE_ACCOUNT = (process.env.AD_PAYOUT_SOURCE || AD_PAYMENT_ACCOUNT || '').trim();
const DAY_MS = 24 * 60 * 60 * 1000;
const { referrersFor, referralsFor, PAID_SOURCES } = require('./adReferrals');

const PERIOD_MS = () => AD_PAYOUT_PERIOD_DAYS * DAY_MS;
const fmt3 = (n) => (Math.round(n * 1000) / 1000).toFixed(3);
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);

let hiveClient = null;
// Retry a transient RPC failure this many times, then stop and let a person check the
// chain rather than keep firing transfers at it. Used by both broadcast paths.
const PAYOUT_MAX_ATTEMPTS = 3;
// Before resending after a failed attempt, the chain is searched from this long
// before that attempt started (clock skew between this box and the block time).
const CHAIN_CHECK_SLACK_MS = 60 * 1000;

function getClient() {
  if (hiveClient) return hiveClient;
  const nodes = HIVE_RPC_ENDPOINTS.filter((u) => /^https?:\/\//.test(u) && !/testnet/.test(u));
  hiveClient = new Client(nodes.length ? nodes : ['https://api.hive.blog']);
  return hiveClient;
}

/**
 * Period boundaries are absolute so they never drift, anchored to the epoch PLUS an
 * offset. The offset is what moves them off 00:00 UTC — see AD_PAYOUT_PERIOD_OFFSET_MIN.
 *
 * Wrapped into one period's width, so an offset larger than the period (or a negative
 * one) shifts the boundary rather than skipping periods entirely.
 */
function periodOffsetMs() {
  const span = PERIOD_MS();
  const raw = (Number(AD_PAYOUT_PERIOD_OFFSET_MIN) || 0) * 60 * 1000;
  return ((raw % span) + span) % span;
}

function periodContaining(ts) {
  const span = PERIOD_MS();
  const off = periodOffsetMs();
  const start = Math.floor((ts - off) / span) * span + off;
  return { start: new Date(start), end: new Date(start + span), key: dayKey(start) };
}

/**
 * Revenue a campaign accrues inside [start, end).
 *
 * Pro rata by TIME, not by delivery: a flat booking buys the slot for the flight,
 * so each day of that flight is worth the same whether it delivered well or badly.
 * Paying by delivery instead would quietly move money from quiet weeks to busy
 * ones and make a creator's rate depend on other people's traffic.
 */
function accrualFor(campaign, start, end) {
  const fs = new Date(campaign.startAt || 0).getTime();
  const fe = new Date(campaign.endAt || 0).getTime();
  if (!fs || !fe || fe <= fs) return 0;
  const overlap = Math.max(0, Math.min(fe, end.getTime()) - Math.max(fs, start.getTime()));
  if (overlap <= 0) return 0;
  // Never accrue more than was actually paid, however the flight window was edited.
  const earned = Math.min(campaign.paidHbd || 0, campaign.priceHbd || campaign.paidHbd || 0);
  return earned * (overlap / (fe - fs));
}

/**
 * The same accrual, but in the ASSETS the advertiser actually sent.
 *
 * 🚨 `paidHbd` is a valuation. An advertiser may pay in HIVE, and then an
 * HBD-denominated payout is not merely awkward, it is impossible — the transfer
 * fails for want of HBD. So a campaign's asset mix rides through settlement and
 * everyone is paid IN KIND, proportionally.
 *
 * Scaled by the same time fraction as the HBD figure, so the two always agree about
 * how much of a flight has been earned. Campaigns booked before `paidAssets`
 * existed report nothing here; `assetSplitOf()` falls back to HBD for those.
 */
function accrualAssetsFor(campaign, start, end) {
  const fs = new Date(campaign.startAt || 0).getTime();
  const fe = new Date(campaign.endAt || 0).getTime();
  if (!fs || !fe || fe <= fs) return {};
  const overlap = Math.max(0, Math.min(fe, end.getTime()) - Math.max(fs, start.getTime()));
  if (overlap <= 0) return {};
  const fraction = overlap / (fe - fs);
  const out = {};
  for (const [symbol, amount] of Object.entries(campaign.paidAssets || {})) {
    const n = Number(amount);
    if (Number.isFinite(n) && n > 0) out[symbol] = n * fraction;
  }
  return out;
}

/**
 * Turn a pool's asset totals into the fractions each asset represents.
 *
 * Falls back to all-HBD when a period's campaigns predate `paidAssets`, which keeps
 * historical settlements behaving exactly as they did.
 */
function assetSplitOf(assetTotals) {
  const total = Object.values(assetTotals).reduce((a, n) => a + n, 0);
  if (!(total > 0)) return { HBD: 1 };
  const out = {};
  for (const [symbol, n] of Object.entries(assetTotals)) if (n > 0) out[symbol] = n / total;
  return out;
}

/**
 * A recipient's payout, in the NATIVE units of each asset the pool holds.
 *
 * 🚨 Takes a SHARE OF THE POOL, not an HBD figure, and multiplies it by each asset's
 * own native pool. This is the whole point and it is easy to get wrong: "7 HBD worth
 * of HIVE" is not "7 HIVE", so splitting an HBD number by a value ratio and labelling
 * the pieces with symbols would silently overpay or underpay the HIVE leg by the
 * exchange rate. Scaling native pools needs no rate at all, so the platform never
 * takes a currency position and nothing depends on a price at payout time.
 */
function splitAmounts(shareOfPool, assetPool) {
  return Object.entries(assetPool)
    .map(([symbol, poolAmount]) => ({
      symbol,
      amount: Math.round(shareOfPool * poolAmount * 1000) / 1000,
    }))
    .filter((leg) => leg.amount > 0);
}

/**
 * Each asset's share of a pool, in native units.
 *
 * `poolHbd` may exceed this period's own accruals because dust carried in from an
 * earlier period rides along with it. That carry has no asset of its own — it is a
 * remainder of an HBD figure — so it is paid in THIS period's mix, which is what the
 * scale factor does. Without it the legs would not add up to what the recipient is
 * owed.
 */
function assetPoolFor(assetTotals, sharePct, poolHbd, revenueHbd) {
  const own = revenueHbd * (sharePct / 100);
  const scale = own > 0 ? (poolHbd / own) : 1;
  const out = {};
  for (const [symbol, n] of Object.entries(assetTotals)) {
    const v = n * (sharePct / 100) * scale;
    if (v > 0) out[symbol] = v;
  }
  return Object.keys(out).length ? out : { HBD: poolHbd };
}

/**
 * Add two native-asset pools together, dropping anything that has rounded away.
 *
 * Used to put a carry back alongside a period's own accruals. The carry keeps the
 * assets it arrived as: money received in HIVE has to leave as HIVE, and folding it
 * into whatever this period happened to be funded in would have us send HBD we never
 * took in.
 */
function mergeAssets(...pools) {
  const out = {};
  for (const pool of pools) {
    for (const [symbol, n] of Object.entries(pool || {})) {
      const v = Number(n);
      if (Number.isFinite(v) && v > 0) out[symbol] = (out[symbol] || 0) + v;
    }
  }
  return out;
}

/** A fraction of a native-asset pool, as a pool. The object form of splitAmounts(). */
function scaleAssets(pool, fraction) {
  const f = Number.isFinite(fraction) && fraction > 0 ? fraction : 0;
  const out = {};
  for (const [symbol, n] of Object.entries(pool || {})) {
    const v = (Number(n) || 0) * f;
    if (v > 0) out[symbol] = v;
  }
  return out;
}

/** Merge two `amounts` leg arrays by symbol. */
function mergeLegs(...legLists) {
  const bySymbol = {};
  for (const legs of legLists) {
    for (const leg of legs || []) {
      const n = Number(leg?.amount) || 0;
      if (leg?.symbol && n > 0) bySymbol[leg.symbol] = (bySymbol[leg.symbol] || 0) + n;
    }
  }
  return Object.entries(bySymbol)
    .map(([symbol, amount]) => ({ symbol, amount: Math.round(amount * 1000) / 1000 }))
    .filter((l) => l.amount > 0);
}

/**
 * Which of these names are real Hive accounts?
 *
 * 🚨 The gate between a typed name and a transfer. `referredBy` is whatever the
 * user wrote in a form -- Butter Auth checks its SHAPE and nothing more -- so
 * without this we would broadcast to whatever they typed. A misspelling sends
 * somebody else's money to a stranger, or to an account a squatter registered
 * precisely because it is a plausible typo.
 *
 * Fails CLOSED, unlike the rest of the referral path: an unreachable node means
 * we cannot confirm anybody, so nobody is paid and the platform keeps the share
 * for this period. Failing open here would be broadcasting on an assumption.
 */
async function existingHiveAccounts(names, deps = {}) {
  const wanted = [...new Set(names.filter(Boolean))];
  if (!wanted.length) return new Set();
  try {
    const client = deps.client || getClient();
    const found = new Set();
    // getAccounts caps a lookup; chunk rather than trust one big call.
    for (let i = 0; i < wanted.length; i += 100) {
      const accounts = await client.database.getAccounts(wanted.slice(i, i + 100));
      for (const a of accounts || []) if (a?.name) found.add(String(a.name).toLowerCase());
    }
    return found;
  } catch (err) {
    console.warn(`[adPayout] could not verify referrer accounts (${err.message}) — paying none this period`);
    return new Set();
  }
}

/**
 * What each referrer is owed for this period, in native units.
 *
 * Per CAMPAIGN, not per period: the question is whether the advertiser who
 * booked THIS campaign was referred, so the cut has to be taken from that
 * campaign's own accrual. A period-level percentage would pay a referrer out of
 * revenue from advertisers they never introduced.
 *
 * 🚨 Native assets throughout, never an HBD figure split by a value ratio. Each
 * campaign's accrual already knows which assets it was funded in, so a
 * referrer's legs are that campaign's own assets scaled -- no exchange rate is
 * involved at any point. See splitAmounts() for why that matters.
 *
 * 🚨 Comes out of the platform's own share. The creator and viewer pools are
 * computed from their own percentages of revenue and must not move because an
 * advertiser happened to have been referred.
 */
async function planReferralPayouts(db, campaigns, period, deps = {}) {
  const empty = { rows: [], poolHbd: 0, skipped: [] };
  if (!(AD_REFERRAL_POOL_PCT > 0)) return empty;

  const byAdvertiser = new Map();
  for (const c of campaigns) {
    const acct = String(c.hiveAccount || '').trim().toLowerCase();
    if (!acct) continue;
    const hbd = accrualFor(c, period.start, period.end);
    if (!(hbd > 0)) continue;
    const cur = byAdvertiser.get(acct) || { hbd: 0, assets: {} };
    cur.hbd += hbd;
    cur.assets = mergeAssets(cur.assets, accrualAssetsFor(c, period.start, period.end));
    byAdvertiser.set(acct, cur);
  }
  if (!byAdvertiser.size) return empty;

  const referrers = deps.referrersFor
    ? await deps.referrersFor([...byAdvertiser.keys()])
    : await referrersFor([...byAdvertiser.keys()]);
  if (!referrers.size) return empty;

  const names = [...new Set(referrers.values())];
  const real = await existingHiveAccounts(names, deps);
  const blocked = await rewardBlockedSet(db, names);

  const owed = new Map();
  const skipped = [];
  const fraction = AD_REFERRAL_POOL_PCT / 100;
  for (const [advertiser, referrer] of referrers) {
    const acc = byAdvertiser.get(advertiser);
    if (!acc) continue;
    // Self-referral is refused at write time in Butter Auth; checked again
    // because this is the side that spends money on the answer.
    if (referrer === advertiser) { skipped.push({ advertiser, referrer, why: 'self' }); continue; }
    if (!real.has(referrer)) { skipped.push({ advertiser, referrer, why: 'no_such_account' }); continue; }
    if (blocked.has(referrer)) { skipped.push({ advertiser, referrer, why: 'reward_blocked' }); continue; }
    const cur = owed.get(referrer) || { hbd: 0, assets: {} };
    cur.hbd += acc.hbd * fraction;
    cur.assets = mergeAssets(cur.assets, scaleAssets(acc.assets, fraction));
    owed.set(referrer, cur);
  }

  const rows = [...owed.entries()]
    .map(([account, v]) => ({
      account,
      hbd: Math.round(v.hbd * 1000) / 1000,
      amounts: splitAmounts(1, v.assets),
      kind: 'referral',
    }))
    .filter((r) => r.hbd > 0 && r.amounts.length);
  return { rows, poolHbd: Math.round(rows.reduce((a, r) => a + r.hbd, 0) * 1000) / 1000, skipped };
}

// What a referred user earns that counts toward their referrer's bonus: their OWN
// creator (streamer), viewer (stream viewer) and listener money. Never community rows (another party's
// money) and never referral rows of any kind, so a bonus is never the basis of
// another bonus (single level, owner 2026-11-04).
// 'listener-audio' / 'listener-podcast' are the labels from before listeners joined
// the viewer pool (2026-11-09), kept so an older row still reads right.
const EARNER_KINDS = new Set(['creator', 'streamer', 'viewer', 'stream-viewer', 'listener', 'listener-audio', 'listener-podcast']);

/**
 * The earner referral bonus for this period, in native units.
 *
 * Whoever referred a user (link or invite only) gets AD_EARNER_REFERRAL_PCT of
 * that user's own earner payouts while the user is within AD_EARNER_REFERRAL_DAYS
 * of being referred (= signup: Butter Auth records it at the naming step). A
 * period counts when it STARTS inside that window.
 *
 * 🚨 PAID ON TOP, BY THE PLATFORM. The earner rows are not touched: the referred
 * user keeps 100%. Rows are kind 'earner-referral' and go through the same one
 * merged write as everything else (unique on periodKey + account).
 *
 * 🚨 NEVER MORE THAN THE PLATFORM HAS LEFT. `roomHbd` is what the platform keeps
 * from this period's shown revenue after every other share; if the bonuses add up
 * to more, all of them are scaled down by the same factor.
 *
 * Same gates as the advertiser referral: the referrer must be a real Hive account
 * (fails CLOSED), not reward-blocked, and not the earner. Butter Auth unreachable
 * = no bonus this period (fails OPEN, the earner is unaffected either way).
 */
async function planEarnerReferralBonus(db, earnerRows, period, roomHbd, deps = {}) {
  const empty = { rows: [], poolHbd: 0, skipped: [], scaled: 1 };
  if (!(AD_EARNER_REFERRAL_PCT > 0) || !(AD_EARNER_REFERRAL_DAYS > 0) || !(roomHbd > 0)) return empty;

  // Per earner: total HBD-equivalent and the assets it is actually paid in.
  const byEarner = new Map();
  for (const r of earnerRows || []) {
    if (!r || !EARNER_KINDS.has(r.kind) || !(r.hbd > 0)) continue;
    const acct = String(r.account || '').trim().toLowerCase();
    if (!acct) continue;
    const cur = byEarner.get(acct) || { hbd: 0, assets: {} };
    cur.hbd += r.hbd;
    for (const leg of r.amounts || []) {
      const n = Number(leg?.amount) || 0;
      if (leg?.symbol && n > 0) cur.assets[leg.symbol] = (cur.assets[leg.symbol] || 0) + n;
    }
    byEarner.set(acct, cur);
  }
  if (!byEarner.size) return empty;

  const referrals = deps.referralsFor
    ? await deps.referralsFor([...byEarner.keys()])
    : await referralsFor([...byEarner.keys()]);
  if (!referrals.size) return empty;

  const windowMs = AD_EARNER_REFERRAL_DAYS * 864e5;
  const candidates = [];
  const skipped = [];
  for (const [earner, ref] of referrals) {
    if (!byEarner.has(earner) || !ref?.referrer) continue;
    const referrer = String(ref.referrer).trim().toLowerCase();
    if (!PAID_SOURCES.has(ref.source)) { skipped.push({ earner, referrer, why: `source_${ref.source || 'unknown'}` }); continue; }
    const at = ref.referredAt instanceof Date ? ref.referredAt.getTime() : NaN;
    if (!Number.isFinite(at)) { skipped.push({ earner, referrer, why: 'no_date' }); continue; }
    if (period.start.getTime() >= at + windowMs) continue; // window over: not a skip, just done
    if (referrer === earner) { skipped.push({ earner, referrer, why: 'self' }); continue; }
    candidates.push({ earner, referrer });
  }
  if (!candidates.length) return { ...empty, skipped };

  const names = [...new Set(candidates.map((c) => c.referrer))];
  const real = await existingHiveAccounts(names, deps);
  const blocked = await rewardBlockedSet(db, names);

  const fraction = AD_EARNER_REFERRAL_PCT / 100;
  const owed = new Map();
  for (const { earner, referrer } of candidates) {
    if (!real.has(referrer)) { skipped.push({ earner, referrer, why: 'no_such_account' }); continue; }
    if (blocked.has(referrer)) { skipped.push({ earner, referrer, why: 'reward_blocked' }); continue; }
    const acc = byEarner.get(earner);
    const cur = owed.get(referrer) || { hbd: 0, assets: {} };
    cur.hbd += acc.hbd * fraction;
    cur.assets = mergeAssets(cur.assets, scaleAssets(acc.assets, fraction));
    owed.set(referrer, cur);
  }

  const wantHbd = [...owed.values()].reduce((a, v) => a + v.hbd, 0);
  const scaled = wantHbd > roomHbd ? roomHbd / wantHbd : 1;
  if (scaled < 1) {
    console.warn(`[adPayout] period ${period.key}: earner referral bonuses ${fmt3(wantHbd)} HBD exceed the platform's `
      + `${fmt3(roomHbd)} HBD left — all scaled by ${scaled.toFixed(4)}`);
  }

  const rows = [...owed.entries()]
    .map(([account, v]) => ({
      account,
      hbd: Math.floor(v.hbd * scaled * 1000) / 1000,
      amounts: splitAmounts(scaled, Object.fromEntries(
        Object.entries(v.assets).map(([sym, n]) => [sym, Math.floor(n * 1000) / 1000]),
      )),
      kind: 'earner-referral',
    }))
    .filter((r) => r.hbd > 0 && r.amounts.length);
  return { rows, poolHbd: Math.round(rows.reduce((a, r) => a + r.hbd, 0) * 1000) / 1000, skipped, scaled };
}

/**
 * The encoders' cut for this period: AD_ENCODER_POOL_PCT of the revenue, as one
 * row for AD_ENCODER_ACCOUNT, in the assets the advertisers paid.
 *
 * 🚨 Out of the platform's slice, like the viewer and referrer shares. The creator
 * and viewer pools are computed from their own percentages and do not move.
 *
 * Taken from THIS period's revenue only, never from a carry: dust carried into a
 * period is the creator pool's or the viewers', and is not ours to cut again.
 */
function planEncoderPayout(revenue, assetTotals) {
  const empty = { rows: [], poolHbd: 0 };
  if (!(AD_ENCODER_POOL_PCT > 0) || !AD_ENCODER_ACCOUNT || !(revenue > 0)) return empty;
  const hbd = Math.round(revenue * (AD_ENCODER_POOL_PCT / 100) * 1000) / 1000;
  const amounts = splitAmounts(1, assetPoolFor(assetTotals, AD_ENCODER_POOL_PCT, hbd, revenue));
  if (!(hbd > 0) || !amounts.length) return empty;
  return { rows: [{ account: AD_ENCODER_ACCOUNT, hbd, amounts, kind: 'encoder' }], poolHbd: hbd };
}

const isCommunity = (cat) => /^hive-\d+$/.test(String(cat || ''));

/**
 * Which community each video belongs to, for every video in a settlement.
 *
 * 🚨 THE CHAIN IS THE SOURCE OF TRUTH, NOT OUR DATABASE.
 * This decides where money goes, and `embed-video.category` is a denormalised copy of
 * something Hive already knows authoritatively. It was the only source until
 * 2026-08-31, and it silently underpaid communities: the field is missing on a small
 * share of videos that ARE in a community on chain (99 of 5,453 eligible on
 * 2026-08-30, across BOTH the 3speak-tv and ecency upload paths, so a sporadic write
 * failure rather than one broken client). A missing category read as "not in a
 * community", the creator was paid 100%, and nothing said otherwise.
 *
 * Mongo is now used only to find WHICH post to ask about, never for the answer. A
 * sample of 60 videos that did have a stored value found 60 agreeing with the chain,
 * so this is not fixing a present-day mismatch — it removes the dependency on a copy
 * that has already been wrong once by omission and could drift again silently.
 *
 * ⚠️ FALLBACK WHEN HIVE IS UNREACHABLE. Requiring the chain unconditionally would let
 * an RPC outage halt every payout, including the ~98% whose stored value was measured
 * accurate. So on a failed batch a stored community is used, loudly, and only a video
 * with NO stored value is left unresolved. That keeps an outage from stopping
 * everyone while still refusing to guess where there is nothing to guess from.
 *
 * 🚨 AND WHY THE THREE-WAY RESULT MATTERS
 * `null` (definitely no community — an upload with no Hive post) and "we could not
 * find out" are completely different, and collapsing them is the original bug: an
 * unknown treated as a null pays the community's share to the creator, in a
 * settlement that is idempotent and therefore never revisited. `hiveRpcBatch` returns
 * [] when every endpoint fails, which is indistinguishable from "no posts found", so
 * that case is caught here rather than read as data.
 *
 * Resolved in one pass rather than per impression: a period holds thousands of
 * impressions over far fewer videos, and the lookups batch.
 */
async function resolveCommunities(db, pairs) {
  const map = new Map();
  const unresolved = [];
  // Videos we hold no row for whose post the chain says does not exist: nothing
  // backs those impressions, so settlement pays nobody for them.
  const missing = new Set();
  if (!pairs.length) return { map, unresolved, missing };

  const parsed = pairs.map((key) => {
    const i = key.indexOf('/');
    return { key, owner: key.slice(0, i), permlink: key.slice(i + 1) };
  });

  // One query, to find each video's Hive post — not its category.
  const rows = await db.collection('embed-video').find(
    { $or: parsed.flatMap((p) => [
      { owner: p.owner, permlink: p.permlink },
      { hive_author: p.owner, hive_permlink: p.permlink },
    ]) },
    { projection: { owner: 1, permlink: 1, hive_author: 1, hive_permlink: 1, category: 1 } },
  ).toArray();

  const byKey = new Map();
  for (const r of rows) {
    if (r.owner && r.permlink) byKey.set(`${r.owner}/${r.permlink}`, r);
    if (r.hive_author && r.hive_permlink) byKey.set(`${r.hive_author}/${r.hive_permlink}`, r);
  }

  const needChain = [];
  for (const p of parsed) {
    const row = byKey.get(p.key);
    const stored = isCommunity(row?.category) ? String(row.category) : null;

    if (row?.hive_author && row?.hive_permlink) {
      needChain.push({ ...p, author: row.hive_author, hivePermlink: row.hive_permlink, stored });
      continue;
    }
    if (row) {
      // An embed row with no Hive post: nothing was ever published, so there is no
      // community. A stored category on such a row cannot outrank that.
      map.set(p.key, null);
      continue;
    }
    // No embed row at all. That is a LEGACY video, whose `owner`/`permlink` are the
    // Hive author and permlink directly — so the impression already carries the
    // coordinates of the post and we can just ask.
    //
    // Deliberately NOT checked against the legacy `videos` collection first. Ads
    // serve on legacy videos (routes/adServe.js looks embed-video up for duration
    // but does not require a row) and the inventory forecast counts them, so they
    // earn — and a video we happen to have no local record of has earned just the
    // same. The chain answers "no such post" definitively if there is nothing there,
    // which is a better test than the absence of a row in our own database.
    //
    // A legacy row's own category is a plain tag ("general", "crypto") and never a
    // community, so consulting it could only ever produce a wrong answer anyway.
    needChain.push({ ...p, author: p.owner, hivePermlink: p.permlink, stored: null, noRow: true });
  }

  // Batched, in chunks, so one settlement cannot build a single enormous request.
  const CHUNK = 25;
  let fromChain = 0; let fellBack = 0; let disagreed = 0;
  for (let i = 0; i < needChain.length; i += CHUNK) {
    const slice = needChain.slice(i, i + CHUNK);
    let res = [];
    try {
      res = await hiveRpcBatch(slice.map((s, n) => ({
        jsonrpc: '2.0',
        method: 'condenser_api.get_content',
        params: [s.author, s.hivePermlink],
        id: n + 1,
      })));
    } catch (_) { res = []; }

    // Empty or short means the RPC failed — NOT that these posts do not exist.
    if (!Array.isArray(res) || res.length !== slice.length) {
      slice.forEach((s) => {
        if (s.stored) { map.set(s.key, s.stored); fellBack += 1; } else unresolved.push(s.key);
      });
      continue;
    }
    slice.forEach((s, n) => {
      const post = res[n]?.result;
      if (!post || !post.author) {
        // The RPC answered and has no such post. That is a real answer: an upload
        // whose Hive post was deleted or never landed has no community.
        map.set(s.key, null);
        // Withheld only on the explicit answer: an error that is not "does not exist"
        // must never cost a real post its earnings.
        if (s.noRow && isNoSuchPost(res[n])) missing.add(s.key);
        return;
      }
      const chain = isCommunity(post.category) ? String(post.category) : null;
      // A divergence means our copy has drifted. It changes nothing here — the chain
      // wins — but it is the signal that something upstream is writing badly.
      if (s.stored && s.stored !== chain) {
        disagreed += 1;
        console.warn(`[adPayout] community mismatch @${s.author}/${s.hivePermlink}: stored ${s.stored}, chain ${chain} — using the chain`);
      }
      map.set(s.key, chain);
      fromChain += 1;
    });
  }

  if (needChain.length) {
    console.log(
      `[adPayout] community lookup: ${needChain.length} video(s) checked against Hive — `
      + `${fromChain} answered${disagreed ? `, ${disagreed} disagreed with our copy` : ''}`
      + `${fellBack ? `, ${fellBack} fell back to the stored value (RPC unreachable)` : ''}`
      + `${unresolved.length ? `, ${unresolved.length} unresolved` : ''}`,
    );
  }
  return { map, unresolved, missing };
}

/**
 * Accounts that must not RECEIVE a payout this run.
 *
 * Two sources, one answer:
 *   - AD_EXCLUDED_ACCOUNTS, the platform's own accounts (badadib), from config.
 *   - `contentcreators.adRewardDisabled: true`, set per account by an admin.
 *
 * Since 2026-11-12 a blocked creator's content carries NO ads at all
 * (utils/rewardRefusal.js, read by utils/adEligibility.js), so this mostly catches
 * impressions recorded before the flag was set, or within the serve path's cache.
 * It stays the authoritative check for MONEY: whatever reached the impressions, a
 * blocked account is not paid. Opting OUT of ads (ad_creator_prefs) is still a
 * different switch: it is the creator's to set, this one is ours.
 *
 * Batched deliberately. A settlement can hold thousands of impressions over a few
 * hundred accounts, and a per-row lookup would be a round trip each.
 *
 * The flag is read as `=== true`, so a malformed value cannot silently withhold
 * somebody's money — this decides whether a real person gets paid.
 *
 * Since 2026-11-18 a third source: accounts whose Hive reputation is below
 * AD_PAYOUT_MIN_REPUTATION (15) at settlement time, see hiveStandingOf().
 *
 * Since 2026-11-28 a fourth: names with NO Hive account. That is every warm-up
 * (incubating) user: owner, 2026-11-28, "the warmup accounts should not generate any
 * revenue". A warm-up uploader's videos carried ads, so settlement credited the handle,
 * and the transfer could only fail ("Account X doesn't exist") until the row was parked
 * for review: 74 such rows by then. Now the share is withheld at settlement like any
 * other blocked account, and on the viewer side their seconds leave the pool.
 */
async function rewardBlockedSet(db, accounts) {
  const blocked = new Set(AD_EXCLUDED_ACCOUNTS);
  const names = [...new Set(
    accounts.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean),
  )];
  if (!names.length) return blocked;
  try {
    const rows = await db.collection(AD_REWARD_FLAG_COLLECTION)
      .find({ username: { $in: names }, adRewardDisabled: true }, { projection: { username: 1 } })
      .toArray();
    for (const r of rows) blocked.add(String(r.username).trim().toLowerCase());
  } catch (err) {
    // Failing open would pay someone an admin has said not to pay. Failing closed
    // would withhold from everyone. Neither is acceptable silently, so refuse the
    // settlement and let the next run retry — the money is not going anywhere.
    console.error(`[adPayout] could not read reward flags: ${err && err.message}`);
    throw err;
  }
  // Throws when the chain cannot answer, for the same reason as the flag read above.
  const { low, missing } = await hiveStandingOf(names.filter((n) => !blocked.has(n)));
  const list = (set) => `${[...set].slice(0, 20).join(', ')}${set.size > 20 ? ', …' : ''}`;
  if (missing.size) {
    console.log(`[adPayout] ${missing.size} account(s) with no Hive account (warm-up) are not paid: ${list(missing)}`);
    for (const n of missing) blocked.add(n);
  }
  if (low.size) {
    console.log(`[adPayout] ${low.size} account(s) below reputation ${AD_PAYOUT_MIN_REPUTATION} are not paid: ${list(low)}`);
    for (const n of low) blocked.add(n);
  }
  return blocked;
}

const REPUTATION_BATCH = 50;
const ACCOUNTS_BATCH = 100;
// hivemind's answer for a name with no Hive account behind it.
const NO_SUCH_ACCOUNT = /does not exist|invalid account/i;

/**
 * Two answers from one hivemind pass over `names`:
 *
 *   low:     reputation (the human score, 25 for a new account) below
 *             AD_PAYOUT_MIN_REPUTATION. Owner 2026-11-18: "let us not pay users with
 *             hive reputation below 15 anymore for ad revenue". Read from hivemind
 *             (`bridge.get_profile`), because `condenser_api.get_accounts` reports 0
 *             for everybody since reputation moved out of hived.
 *   missing: no Hive account at all (warm-up users, see rewardBlockedSet).
 *
 * 🚨 "missing" is CONFIRMED against hived (`condenser_api.get_accounts`) before it
 * withholds anything. hivemind trails the chain, and a user who graduated minutes
 * before settlement must not lose a period's money because the index had not caught
 * up. Only a name hived also does not know is treated as missing. (Not through
 * existingHiveAccounts(): that answers "nobody" when the node fails, which is right
 * for a referral and here would withhold everyone's money.)
 *
 * Fails CLOSED, like the flag read: if any account cannot be read, the whole
 * settlement is refused and the next run retries. Paying on a guess is the thing
 * this check exists to stop, and the money is not going anywhere.
 */
async function hiveStandingOf(names) {
  const low = new Set();
  const missing = new Set();
  if (!names.length) return { low, missing };
  const checkRep = AD_PAYOUT_MIN_REPUTATION !== null && AD_PAYOUT_MIN_REPUTATION !== undefined;
  const unknown = [];
  const notInHivemind = [];
  for (let i = 0; i < names.length; i += REPUTATION_BATCH) {
    const chunk = names.slice(i, i + REPUTATION_BATCH);
    const results = await hiveRpcBatch(chunk.map((account, n) => ({
      jsonrpc: '2.0', id: n, method: 'bridge.get_profile', params: { account },
    })));
    const byId = new Map((results || []).filter(Boolean).map((r) => [r.id, r]));
    chunk.forEach((account, n) => {
      const r = byId.get(n);
      const rep = r && r.result && r.result.reputation;
      if (typeof rep === 'number' && Number.isFinite(rep)) {
        if (checkRep && rep < AD_PAYOUT_MIN_REPUTATION) low.add(account);
        return;
      }
      if (r && r.error && NO_SUCH_ACCOUNT.test(String(r.error.message || ''))) { notInHivemind.push(account); return; }
      unknown.push(account);
    });
  }
  for (let i = 0; i < notInHivemind.length && !unknown.length; i += ACCOUNTS_BATCH) {
    const chunk = notInHivemind.slice(i, i + ACCOUNTS_BATCH);
    const [r] = await hiveRpcBatch([{ jsonrpc: '2.0', id: 1, method: 'condenser_api.get_accounts', params: [chunk] }]);
    if (!r || !Array.isArray(r.result)) { unknown.push(...chunk); break; }
    const onChain = new Set(r.result.map((a) => String(a && a.name).toLowerCase()));
    // On chain but not indexed yet: paid normally. Its reputation is a new account's
    // 25, which is above the threshold anyway.
    for (const account of chunk) if (!onChain.has(account)) missing.add(account);
  }
  if (unknown.length) {
    const msg = `could not read Hive reputation for ${unknown.length} account(s) (${unknown.slice(0, 3).join(', ')}${unknown.length > 3 ? ', …' : ''})`;
    console.error(`[adPayout] ${msg}; not settling on a guess, retrying next run`);
    throw new Error(msg);
  }
  return { low, missing };
}

async function communitySharePctOf(db, owner) {
  const doc = await db.collection(AD_CREATOR_PREFS_COLLECTION)
    .findOne({ _id: owner }, { projection: { communitySharePct: 1 } });
  const stored = doc && doc.communitySharePct;
  // Nullish, not falsy: a stored 0 is a creator who chose to keep the whole pool.
  const pct = (stored === undefined || stored === null) ? AD_DEFAULT_COMMUNITY_PCT : stored;

  /* 🚨 CLAMPED, because the arithmetic downstream cannot survive a bad value.
   *
   * settlePeriod computes `communityCut = rate * (pct / AD_CREATOR_POOL_PCT)`. Above
   * AD_CREATOR_POOL_PCT that exceeds `rate`: the creator's own credit goes negative and
   * is silently dropped by add(), while the community is credited MORE than the
   * impression earned. The period then allocates more than its pool holds, and the
   * platform pays out money it never took in.
   *
   * The write endpoint validates the range (routes/advertise.js), but this is the only
   * place the number is READ, and it can arrive from two paths that endpoint never saw:
   * AD_DEFAULT_COMMUNITY_PCT, which config.js bounds only at zero, and a value written
   * straight into Mongo. Clamping here covers all three at once.
   */
  const n = Number(pct);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, AD_CREATOR_POOL_PCT);
}

/**
 * The transfer memo. An earner referral bonus is named "referral bonus" (owner,
 * 2026-11-04) so the recipient can tell it apart from their own earnings; a row
 * that is ONLY a bonus says so outright.
 */
function payoutMemo(p) {
  const kinds = String(p.kind || '').split('+').filter(Boolean);
  if (kinds.length === 1 && kinds[0] === 'earner-referral') return `3Speak referral bonus - ${p.periodKey}`;
  const label = kinds.map((k) => (k === 'earner-referral' ? 'referral bonus' : k)).join('+');
  return `3Speak ad revenue share (${label}) - ${p.periodKey}`;
}

/**
 * One account's share, split back into a row per label.
 *
 * An account can earn the same pool two ways in one period: a creator whose
 * videos AND live streams carried ads ('creator' + 'streamer'), a viewer who
 * watched videos AND streams ('viewer' + 'stream-viewer'). The minimum sendable
 * amount is decided on the account's TOTAL, as before, so splitting the label
 * never turns a payable share into dust. Each part is rounded on its own and the
 * largest absorbs the rounding difference, so the parts add up to exactly the
 * rounded total; writePayoutRows then merges them into the one transfer with a
 * per-label `parts` breakdown and a memo like "creator+streamer".
 */
function rowsByKind(account, totalHbd, byKind, toAmounts) {
  const total = Math.round(totalHbd * 1000) / 1000;
  const parts = [...byKind.entries()]
    .filter(([, exact]) => exact > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([kind, exact]) => ({ kind, hbd: Math.round(exact * 1000) / 1000 }));
  if (!parts.length) return [];
  const drift = Math.round((total - parts.reduce((a, p) => a + p.hbd, 0)) * 1000) / 1000;
  parts[0].hbd = Math.round((parts[0].hbd + drift) * 1000) / 1000;
  return parts
    .filter((p) => p.hbd > 0)
    .map((p) => ({ account, hbd: p.hbd, amounts: toAmounts(p.hbd), kind: p.kind }));
}

/** Settle one closed period. Idempotent — a settled period is skipped. */
/**
 * Write payout rows, merging anything owed to the same account.
 *
 * 🚨 MERGED, NOT WRITTEN TWICE. `ad_payouts` is uniquely indexed on
 * (periodKey, account), so an account that earned as a creator AND is owed as a
 * referrer in the same period would have had its first row OVERWRITTEN by the
 * second -- silently paying them one and losing the other. Merging is also what
 * the chain wants: one transfer per account per period.
 */
async function writePayoutRows(db, periodKey, rows) {
  const byAccount = new Map();
  for (const r of rows) {
    const cur = byAccount.get(r.account);
    if (!cur) { byAccount.set(r.account, { ...r, parts: { [r.kind]: r.hbd } }); continue; }
    cur.hbd = Math.round((cur.hbd + r.hbd) * 1000) / 1000;
    cur.amounts = mergeLegs(cur.amounts, r.amounts);
    // One account, two reasons. Named so a payout report can say which.
    // The label so far may already be merged ("creator+viewer"): split it before
    // adding, so each reason is named once and the order never depends on arrival.
    cur.kind = [...new Set([...String(cur.kind).split('+'), r.kind])].sort().join('+');
    // ...and how much for each, so a merged row can still be split again (listener
    // money from 3Speak audio vs outside podcasts, viewer vs creator).
    cur.parts[r.kind] = Math.round(((cur.parts[r.kind] || 0) + r.hbd) * 1000) / 1000;
  }
  for (const r of byAccount.values()) {
    await db.collection(AD_PAYOUTS_COLLECTION).updateOne(
      { periodKey, account: r.account },
      {
        $set: { hbd: r.hbd, amounts: r.amounts, kind: r.kind, parts: r.parts, updatedAt: new Date() },
        $setOnInsert: { status: 'pending', createdAt: new Date() },
      },
      { upsert: true },
    );
  }
  return [...byAccount.values()];
}

async function settlePeriod(db, period, deps = {}) {
  const periods = db.collection(AD_PAYOUT_PERIODS_COLLECTION);
  const existing = await periods.findOne({ _id: period.key });
  if (existing && existing.status === 'settled') return null;

  // Every campaign whose flight overlaps this period, whatever its status now —
  // a campaign that has since completed still earned during the window it ran.
  const campaigns = await db.collection(AD_CAMPAIGNS_COLLECTION).find({
    startAt: { $lt: period.end },
    endAt: { $gt: period.start },
    paidHbd: { $gt: 0 },
  }).toArray();

  const revenue = campaigns.reduce((sum, c) => sum + accrualFor(c, period.start, period.end), 0);
  // The same accrual expressed in the assets advertisers actually sent, so everyone
  // is paid in kind rather than in an HBD figure we may not hold.
  const assetTotals = {};
  for (const c of campaigns) {
    for (const [sym, n] of Object.entries(accrualAssetsFor(c, period.start, period.end))) {
      assetTotals[sym] = (assetTotals[sym] || 0) + n;
    }
  }
  const assetSplit = assetSplitOf(assetTotals);
  // Anything a previous period could not distribute rolls in here — both the HBD
  // figure and the assets it is actually made of.
  const prior = await periods.findOne({ carryTo: period.key });
  const carriedIn = prior?.carriedOut || 0;
  const carriedInAssets = prior?.carriedOutAssets || null;
  /* Listeners had pools of their own until 2026-11-09 (`listeners.<kind>` on the
   * period). Whatever such a period carried for them is still theirs, and the viewer
   * pool pays them now, so it rolls in here with the viewer carry. */
  const priorListeners = Object.values(prior?.listeners || {});
  const viewerCarriedIn = Math.round(((prior?.viewerCarriedOut || 0)
    + priorListeners.reduce((a, l) => a + (Number(l?.carriedOut) || 0), 0)) * 1000) / 1000;
  const viewerCarriedInAssets = priorListeners.length
    ? mergeAssets(prior?.viewerCarriedOutAssets, ...priorListeners.map((l) => l?.carriedOutAssets))
    : (prior?.viewerCarriedOutAssets || null);

  const ownPool = revenue * (AD_CREATOR_POOL_PCT / 100);
  const pool = ownPool + carriedIn;
  // Native-unit pool per asset, so payouts need no exchange rate at all.
  //
  // 🚨 The carry is MERGED, not scaled in. Passing `pool` here instead of `ownPool`
  // would spread the carried amount across THIS period's asset mix — so a HIVE-funded
  // period carrying into an HBD-funded one would pay out HBD that nobody ever sent us.
  const creatorAssetPool = mergeAssets(
    assetPoolFor(assetTotals, AD_CREATOR_POOL_PCT, ownPool, revenue),
    carriedInAssets,
  );

  const impressions = await db.collection(AD_IMPRESSIONS_COLLECTION).find({
    completed: true,
    payoutId: null,
    completedAt: { $gte: period.start, $lt: period.end },
  }).toArray();

  /* ─── only money from ads that were SHOWN funds the platform-side cuts ───
   * The viewer, referrer and encoder shares are taken from campaigns with at least
   * one completed impression in this period, never from every booked flight.
   *
   * 🚨 Why: a campaign that under-delivers gets its shortfall back as advertiser
   * credit at close (closeFinishedCampaigns), and that credit is covered by what the
   * platform kept. Paying these cuts on an ad nobody saw meant the platform paid them
   * out of its own pocket on money it later handed back. A period with no ad views
   * therefore pays none of them; carries from earlier periods still go out, since
   * those came from ads that were shown. (Owner's call, 2026-10-14.)
   */
  const shownIds = new Set(impressions.map((i) => String(i.campaignId)));
  const shown = campaigns.filter((c) => shownIds.has(String(c._id)));
  const shownRevenue = shown.reduce((sum, c) => sum + accrualFor(c, period.start, period.end), 0);
  const shownAssetTotals = {};
  for (const c of shown) {
    for (const [sym, n] of Object.entries(accrualAssetsFor(c, period.start, period.end))) {
      shownAssetTotals[sym] = (shownAssetTotals[sym] || 0) + n;
    }
  }

  /* ─── viewer share ──────────────────────────────────────────────────────
   * AD_VIEWER_POOL_PCT of the revenue from ads that were shown, set aside for the
   * people who watched.
   *
   * 🚨 Taken from what WE keep, never from `pool`. The creator side must not notice
   * this exists — funding viewer rewards out of the creator pool would be paying
   * viewers with creators' money. The platform's own share is the remainder,
   * 100 - AD_CREATOR_POOL_PCT - AD_VIEWER_POOL_PCT, and config.js will not let those
   * two add up past 100.
   *
   * ⚠️ This was `platformPool * (AD_VIEWER_POOL_PCT / 100)` until 2026-09-04, which
   * made the 10 mean 5 points of the whole. Periods settled before that date hold a
   * viewerPoolHbd computed at half the current rate.
   *
   * ⚠️ EARMARKED, NOT DISTRIBUTED. The metric we pay on is still an open question
   * (completed ad views? verified seconds? distinct days?), so this records what is
   * owed to viewers collectively and stops there. Recording it from day one means
   * that when the metric lands there is a real, auditable balance to pay out of,
   * rather than a number reconstructed after the fact from periods nobody measured.
   * Nothing is lost by waiting: it stays in the platform's own share until claimed.
   */
  const ownViewerPool = Math.round(shownRevenue * (AD_VIEWER_POOL_PCT / 100) * 1000) / 1000;
  // Viewers carry too. A period where nobody cleared the minimum sendable amount has
  // not stopped owing them; the money waits with the seconds that earned it.
  const viewerPoolHbd = Math.round((ownViewerPool + viewerCarriedIn) * 1000) / 1000;
  const viewerAssetPool = mergeAssets(
    assetPoolFor(shownAssetTotals, AD_VIEWER_POOL_PCT, ownViewerPool, shownRevenue),
    viewerCarriedInAssets,
  );

  /* ─── referrer share ────────────────────────────────────────────────────
   * If the ADVERTISER who booked a campaign was themselves referred here, the
   * person who brought them takes AD_REFERRAL_POOL_PCT of that campaign's
   * accrual.
   *
   * 🚨 Out of the platform's slice, like the viewer share and for the same
   * reason: creators must not fund it. With the defaults the split becomes
   * 50 creator / 10 viewer / 2 referrer / 38 platform.
   *
   * Only campaigns that were shown this period (see above): a referrer is not
   * paid out of a booking that was later credited back to the advertiser.
   */
  const referral = await planReferralPayouts(db, shown, period, deps);
  if (referral.skipped.length) {
    for (const sk of referral.skipped) {
      console.warn(`[adPayout] period ${period.key}: referral for @${sk.advertiser} not paid to @${sk.referrer} (${sk.why})`);
    }
  }

  /* ─── encoder share ─────────────────────────────────────────────────────
   * AD_ENCODER_POOL_PCT of the revenue from ads that were shown, to
   * AD_ENCODER_ACCOUNT, out of the platform's slice.
   */
  const encoder = planEncoderPayout(shownRevenue, shownAssetTotals);

  /* What the platform keeps from this period's SHOWN revenue after every other
   * share: the ceiling for the earner referral bonus, which the platform pays on
   * top (see planEarnerReferralBonus). */
  const platformRoomHbd = Math.max(0,
    shownRevenue * ((100 - AD_CREATOR_POOL_PCT - AD_VIEWER_POOL_PCT) / 100)
    - referral.poolHbd - encoder.poolHbd);
  const planEarnerBonus = async (earnerRows) => {
    const b = await planEarnerReferralBonus(db, earnerRows, period, platformRoomHbd, deps);
    for (const sk of b.skipped) {
      if (sk.why !== 'source_typed') console.warn(`[adPayout] period ${period.key}: earner referral for @${sk.earner} not paid to @${sk.referrer} (${sk.why})`);
    }
    if (b.poolHbd > 0) console.log(`[adPayout] period ${period.key}: ${fmt3(b.poolHbd)} HBD earner referral bonus to ${b.rows.length} referrer(s)`);
    return b;
  };
  const earnerBonusSummary = (b) => ({
    earnerReferralPoolHbd: b.poolHbd,
    earnerReferralRecipients: b.rows.length,
    earnerReferralScaled: b.scaled,
    earnerReferralSkipped: b.skipped.filter((sk) => sk.why !== 'source_typed'),
  });

  if (!impressions.length) {
    // No ad was shown, so this period adds nothing to the viewer pool; only a
    // carry from an earlier period (money from ads that WERE shown) can go out.
    const viewerPaidNoImp = await payViewers(db, period, viewerPoolHbd, viewerAssetPool, { defer: true });
    // Referral, encoder and earner-bonus rows are empty here (nothing was shown,
    // so the platform has no room); kept in the ONE merged write so the shape
    // matches the normal path.
    const earnerBonusNoImp = await planEarnerBonus([...viewerPaidNoImp.rows]);
    await writePayoutRows(db, period.key, [...referral.rows, ...encoder.rows, ...viewerPaidNoImp.rows, ...earnerBonusNoImp.rows]);
    // Nothing delivered. The money is not ours to keep — carry it forward, in the
    // assets it arrived as so the next period can actually send it.
    await periods.updateOne({ _id: period.key }, {
      $set: {
        startAt: period.start, endAt: period.end, revenueHbd: revenue, poolHbd: pool,
        assetTotals,
        assetSplit,
        viewerPoolHbd,
        viewerPoolStatus: viewerPaidNoImp.recipients ? 'paid' : 'earmarked',
        viewerRecipients: viewerPaidNoImp.recipients,
        viewerPaidHbd: viewerPaidNoImp.paidHbd,
        viewerCarriedIn,
        viewerCarriedOut: viewerPaidNoImp.carriedOut,
        viewerCarriedOutAssets: scaleAssets(viewerAssetPool, viewerPoolHbd > 0 ? viewerPaidNoImp.carriedOut / viewerPoolHbd : 0),
        referralPoolHbd: referral.poolHbd,
        referralRecipients: referral.rows.length,
        referralSkipped: referral.skipped,
        ...earnerBonusSummary(earnerBonusNoImp),
      encoderPoolHbd: encoder.poolHbd,
      shownRevenueHbd: Math.round(shownRevenue * 1000) / 1000,
      encoderAccount: encoder.rows.length ? AD_ENCODER_ACCOUNT : null,
        impressions: 0, ratePerImpression: 0, carriedIn, carriedOut: pool,
        carriedOutAssets: creatorAssetPool,
        carryTo: periodContaining(period.end.getTime()).key,
        status: 'settled', settledAt: new Date(),
      },
    }, { upsert: true });
    if (pool > 0) console.log(`[adPayout] period ${period.key}: ${fmt3(pool)} HBD pool, 0 impressions → carried forward`);
    return { periodKey: period.key, recipients: 0, totalHbd: 0, carriedOut: pool };
  }

  const rate = pool / impressions.length;

  // A period can hold thousands of impressions across a handful of creators; each
  // lookup is a round trip, so cache by the key that actually varies.
  const prefCache = new Map();

  // Resolved up front, and BEFORE anything is written. A video whose community
  // cannot be determined must not be settled at a guess: settlement is idempotent
  // and marks its impressions paid, so a wrong split here is never revisited. Better
  // to leave the period unsettled and pick it up on the next run — the money is not
  // going anywhere, and the impressions keep `payoutId: null` so the walk retries.
  const { map: communityCache, unresolved, missing } = await resolveCommunities(
    db,
    [...new Set(impressions.filter((i) => i.owner).map((i) => `${i.owner}/${i.permlink}`))],
  );
  if (unresolved.length) {
    console.error(
      `[adPayout] period ${period.key} NOT settled: could not determine the community for `
      + `${unresolved.length} video(s) (${unresolved.slice(0, 3).join(', ')}${unresolved.length > 3 ? ', …' : ''}). `
      + 'Hive RPC is unreachable — retrying next run rather than paying a guess.',
    );
    return null;
  }

  /* Who must not be paid. Resolved BEFORE anything is credited, and applied at the one
   * funnel every credit goes through, so a creator, a community or anything added here
   * later cannot bypass it.
   *
   * 🚨 The impression still counts in `rate` above. A blocked account's videos really
   * did carry the ad and the advertiser really did pay for it, so withholding must not
   * change what every OTHER creator earns per impression. Only the credit is dropped;
   * that money stays with the platform. */
  const blocked = await rewardBlockedSet(
    db,
    impressions.map((i) => i.owner).concat([...communityCache.values()]),
  );

  const owed = new Map();
  const withheld = [];
  let withheldHbd = 0;
  const add = (account, hbd, kind) => {
    if (!account || hbd <= 0) return;
    if (blocked.has(String(account).trim().toLowerCase())) { withheld.push(account); withheldHbd += hbd; return; }
    // Per label as well as in total: see rowsByKind.
    const cur = owed.get(account) || { hbd: 0, kinds: new Map() };
    cur.hbd += hbd;
    cur.kinds.set(kind, (cur.kinds.get(kind) || 0) + hbd);
    owed.set(account, cur);
  };

  for (const imp of impressions) {
    const owner = imp.owner;
    // No creator (an ad on an outside podcast episode, routes/adServe.js): the
    // impression counts in `rate` but credits nobody, so its share stays with the platform.
    if (!owner) continue;
    // No video behind it (no row of ours, no post on chain): counted in `rate` like a
    // blocked account's impression, credited to nobody. A live room never has a post
    // and is checked against the streaming server when its ad is served instead.
    if (imp.live !== true && missing.has(`${owner}/${imp.permlink}`)) {
      withheld.push(owner);
      withheldHbd += rate;
      continue;
    }
    if (!prefCache.has(owner)) prefCache.set(owner, await communitySharePctOf(db, owner));
    const communityPct = prefCache.get(owner);

    const community = communityCache.get(`${owner}/${imp.permlink}`) || null;

    const communityCut = rate * (communityPct / AD_CREATOR_POOL_PCT);
    // An ad shown on a live stream pays its host as a STREAMER (owner, 2026-11-09):
    // same pool, same rate, its own label on the payout. A stream room has no Hive
    // post, so it never resolves to a community and the whole share is the host's.
    const ownKind = imp.live === true ? 'streamer' : 'creator';
    if (community) {
      // The community is a different party, blocked or paid on its own terms: a blocked
      // creator's videos still earn their community whatever that creator configured,
      // and a blocked community does not cost the creator their own share.
      add(owner, rate - communityCut, ownKind);
      add(community, communityCut, 'community');
    } else {
      // No community to pay — the whole share goes to the creator. They are the
      // other party to the split they configured, and keeping it would be the
      // self-serving reading of a choice they made for someone else's benefit.
      add(owner, rate, ownKind);
    }
  }

  const rows = [...owed.entries()]
    .map(([account, v]) => ({ account, hbd: Math.round(v.hbd * 1000) / 1000, exact: v.hbd, kinds: v.kinds }))
    .sort((a, b) => b.hbd - a.hbd);
  const payable = rows.filter((r) => r.hbd >= AD_PAYOUT_MIN_HBD);
  // Dust below Hive's 0.001 precision would round to nothing if sent. Carry it
  // rather than dropping it: across a long tail of small creators that is real money.
  // 🚨 Summed from the UNROUNDED shares: a share under 0.0005 rounds to 0, so a sum
  // of rounded shares carried nothing at all. Only rows that are not sent are
  // counted, so nothing paid this period is also carried.
  const dust = rows.filter((r) => r.hbd < AD_PAYOUT_MIN_HBD).reduce((a, r) => a + r.exact, 0);

  // `hbd` stays the HBD-equivalent total — it is what every report, test and dust
  // threshold is expressed in. `amounts` is what actually gets sent.
  const creatorRows = payable.flatMap((r) => rowsByKind(
    r.account, r.exact, r.kinds,
    (hbd) => splitAmounts(pool > 0 ? hbd / pool : 0, creatorAssetPool),
  ));

  /* Referral rows join the creator rows HERE, after the creator dust threshold
   * has already been applied to the creator pool.
   *
   * They are deliberately not put through that threshold as creator money: a
   * referral too small to send is not creator dust and must not roll into
   * `carriedOut`, which is the creator pool's carry. An unsendable referral
   * simply stays with the platform this period -- payPending marks a row it
   * cannot send as `review` rather than paying it, so nothing is lost quietly. */
  // Viewers settle from the platform's slice, independently of the creator pool
  // above: a period can owe viewers even when it owed creators nothing.
  // 🚨 Deferred and folded into the ONE write below. Writing viewer rows separately
  // replaced the creator row of anyone who was both (unique on periodKey+account).
  // Listeners are in it too (payViewers), labelled 'listener'.
  const viewerPaid = await payViewers(db, period, viewerPoolHbd, viewerAssetPool, { defer: true });

  // Computed from the earner rows as they will be paid (after dust thresholds),
  // and added on top: nobody's own row is reduced.
  const earnerBonus = await planEarnerBonus([...creatorRows, ...viewerPaid.rows]);

  const written = await writePayoutRows(db, period.key, [...creatorRows, ...referral.rows, ...encoder.rows, ...viewerPaid.rows, ...earnerBonus.rows]);
  const referralPaidHbd = Math.round(referral.rows.reduce((a, r) => a + r.hbd, 0) * 1000) / 1000;
  if (referralPaidHbd > 0) {
    console.log(`[adPayout] period ${period.key}: ${fmt3(referralPaidHbd)} HBD to ${referral.rows.length} referrer(s)`);
  }
  if (encoder.poolHbd > 0) {
    console.log(`[adPayout] period ${period.key}: ${fmt3(encoder.poolHbd)} HBD to @${AD_ENCODER_ACCOUNT} (encoders)`);
  }
  void written;

  await db.collection(AD_IMPRESSIONS_COLLECTION).updateMany(
    { _id: { $in: impressions.map((i) => i._id) } },
    { $set: { payoutId: period.key } },
  );

  await periods.updateOne({ _id: period.key }, {
    $set: {
      startAt: period.start, endAt: period.end, revenueHbd: revenue, poolHbd: pool,
      assetTotals,
      assetSplit,
      referralPoolHbd: referral.poolHbd,
      referralRecipients: referral.rows.length,
      referralSkipped: referral.skipped,
      ...earnerBonusSummary(earnerBonus),
      encoderPoolHbd: encoder.poolHbd,
      shownRevenueHbd: Math.round(shownRevenue * 1000) / 1000,
      encoderAccount: encoder.rows.length ? AD_ENCODER_ACCOUNT : null,
      viewerPoolHbd,
      viewerPoolStatus: viewerPaid.recipients ? 'paid' : 'earmarked',
      viewerRecipients: viewerPaid.recipients,
      viewerPaidHbd: viewerPaid.paidHbd,
      viewerCarriedIn,
      viewerCarriedOut: viewerPaid.carriedOut,
      viewerCarriedOutAssets: scaleAssets(viewerAssetPool, viewerPoolHbd > 0 ? viewerPaid.carriedOut / viewerPoolHbd : 0),
      impressions: impressions.length, ratePerImpression: rate, carriedIn,
      /* What blocked accounts would have been paid, and were not. Neither sent nor
       * carried — it stays with the platform — so without this the money simply
       * disappears from the period's own arithmetic and only a log line explains the
       * gap between the pool and what was allocated. */
      withheldHbd: Math.round(withheldHbd * 1000) / 1000,
      withheldFrom: [...new Set(withheld)],
      carriedOut: dust,
      // Dust keeps the assets it is a remainder of, so it can be sent when it grows.
      carriedOutAssets: scaleAssets(creatorAssetPool, pool > 0 ? dust / pool : 0),
      carryTo: periodContaining(period.end.getTime()).key,
      recipients: payable.length, status: 'settled', settledAt: new Date(),
    },
  }, { upsert: true });

  const total = payable.reduce((a, r) => a + r.hbd, 0);
  if (withheld.length) {
    console.log(`[adPayout] period ${period.key}: withheld from ${[...new Set(withheld)].map((a) => `@${a}`).join(', ')} (reward disabled, or no video behind the impression)`);
  }
  console.log(
    `[adPayout] period ${period.key}: ${fmt3(pool)} HBD pool / ${impressions.length} impressions `
    + `= ${rate.toFixed(5)} HBD each → ${payable.length} recipient(s), ${fmt3(total)} HBD`
    + (dust > 0 ? ` (${fmt3(dust)} dust carried)` : ''),
  );
  return { periodKey: period.key, recipients: payable.length, totalHbd: total, ratePerImpression: rate };
}

/**
 * Close ended flights and work out what, if anything, is owed back.
 *
 * A flat booking buys the slot for a period, so a campaign that delivered nothing
 * bought nothing. Leaving that money with us because the advertiser did not chase it
 * is not a policy, it is an oversight with a profit motive — so every ended campaign
 * gets an explicit refund figure, computed the same way for everyone:
 *
 *   owed back = what they paid × (1 − delivered / forecast)
 *
 * `forecast` is what the inventory said the slot would deliver over the flight, so
 * an advertiser is made whole for the shortfall against what we told them to expect,
 * not against an unbounded promise.
 *
 * The shortfall is kept as CREDIT against their next campaign rather than transferred
 * back — see utils/adBalance.js for why, and for why the balance is derived from these
 * fields instead of being a counter. An advertiser who never books again and asks for
 * the money is a conversation, not an automated transfer: `balanceOf()` says exactly
 * what they are owed.
 *
 * 🚨 The status transition is the LOCK. The update is guarded on the campaign still
 * being scheduled/running, and the credit is written inside that same update — so two
 * concurrent runs cannot both close one campaign and bank its shortfall twice.
 */
async function closeFinishedCampaigns(db) {
  const ended = await db.collection(AD_CAMPAIGNS_COLLECTION).find({
    status: { $in: [STATES.SCHEDULED, STATES.RUNNING] },
    endAt: { $lte: new Date() },
  }).toArray();

  let closed = 0;
  for (const c of ended) {
    const delivered = c.deliveredImpressions || 0;
    const forecast = c.forecastImpressions || 0;
    // No forecast recorded (booked before we started storing it) → we cannot say
    // what was promised, so we do not invent a shortfall. Flag it for a human.
    const shortfall = forecast > 0 ? Math.max(0, 1 - delivered / forecast) : null;
    const owedHbd = shortfall === null ? null : Math.round((c.paidHbd || 0) * shortfall * 1000) / 1000;
    // Its own floor, not the chain's — see AD_CREDIT_MIN_HBD in config.
    const bankable = owedHbd !== null && owedHbd >= AD_CREDIT_MIN_HBD;

    const res = await db.collection(AD_CAMPAIGNS_COLLECTION).updateOne(
      // The guard: whoever flips it out of scheduled/running owns the close.
      { _id: c._id, status: { $in: [STATES.SCHEDULED, STATES.RUNNING] } },
      {
        $set: {
          status: STATES.COMPLETE,
          closedAt: new Date(),
          updatedAt: new Date(),
          undelivered: delivered <= 0,
          deliveryRate: forecast > 0 ? Math.round((delivered / forecast) * 1000) / 1000 : null,
          // What the shortfall came to, whether or not it cleared the minimum.
          refundHbd: owedHbd,
          // What was actually banked as spendable credit. Written here, in the same
          // atomic update as the status change, so the derived balance in
          // utils/adBalance.js can never disagree with what happened.
          creditHbd: bankable ? owedHbd : 0,
          // 'none' keeps the zero case explicit rather than absent — "we checked and
          // owe nothing" and "nobody looked" must not be the same state.
          refundStatus: owedHbd === null ? 'review' : (bankable ? 'credited' : 'none'),
        },
      },
    );
    if (res.modifiedCount !== 1) continue;   // another run closed it first
    closed += 1;

    if (bankable) {
      console.log(
        `[adPayout] campaign ${c._id} under-delivered: ${delivered}/${forecast} `
        + `→ ${fmt3(owedHbd)} HBD credited to @${c.hiveAccount} for their next campaign`,
      );
    } else if (owedHbd === null) {
      console.log(`[adPayout] campaign ${c._id} closed with no forecast on record — needs a human`);
    }
  }
  return closed;
}

async function payPending(db, deps = {}) {
  // `deps.client` exists so a test can drive a failing leg without broadcasting real
  // money. Production never passes it.
  const client = deps.client || getClient();
  const payouts = db.collection(AD_PAYOUTS_COLLECTION);
  const pending = await payouts.find({ status: 'pending' }).toArray();
  if (!pending.length) return { sent: 0, dryRun: !ACTIVE_KEY };

  if (!ACTIVE_KEY && !deps.client) {
    console.log(`[adPayout] DRY RUN — ${pending.length} payout(s) totalling ${fmt3(pending.reduce((a, p) => a + p.hbd, 0))} HBD would be sent from @${SOURCE_ACCOUNT}`);
    return { sent: 0, dryRun: true };
  }

  const key = deps.key || PrivateKey.fromString(ACTIVE_KEY);
  // What the payout account already sent, read once per run and only for rows
  // with a failed attempt behind them. `deps.sentTransfersSince` is the tests' chain.
  const findSent = sentTransferFinder(SOURCE_ACCOUNT, { read: deps.sentTransfersSince || sentTransfersSince });
  let sent = 0;
  let retrying = 0; // failed this pass, back to pending (not parked): see scheduleQuickRetry
  for (const p of pending) {
    /* Pay in the assets the advertisers actually sent. `amounts` is written by
     * settlePeriod; a row from before this existed has none, and falls back to the
     * HBD figure so old pending rows still settle correctly. */
    const legs = (Array.isArray(p.amounts) && p.amounts.length)
      ? p.amounts
      : [{ symbol: 'HBD', amount: p.hbd }];

    // Nothing sendable: every leg rounds below Hive's precision. Marking this paid
    // would record a transfer that never happened, so it waits to be carried instead.
    const sendable = legs.filter((l) => Math.round((Number(l.amount) || 0) * 1000) / 1000 >= AD_PAYOUT_MIN_HBD);
    if (!sendable.length) {
      await payouts.updateOne({ _id: p._id }, {
        $set: { status: 'review', lastError: `no leg reaches the ${AD_PAYOUT_MIN_HBD} minimum`, lastTriedAt: new Date() },
      });
      continue;
    }

    /* 🚨 CLAIM-THEN-SEND, and mark each leg as it lands.
     *
     * This used to broadcast every leg and then mark the row paid. A two-leg payout —
     * which is what a campaign funded in both HBD and HIVE produces — whose second leg
     * threw left the row `pending` with no record that the first had gone out, so the
     * next run sent BOTH again. `sentLegs` is what makes a retry safe. */
    const claim = await payouts.findOneAndUpdate(
      { _id: p._id, status: 'pending' },
      { $set: { status: 'sending', sendStartedAt: new Date() }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    const claimed = claim && (claim.value || claim);
    if (!claimed || claimed.status !== 'sending') continue; // another run has it

    const already = new Set(claimed.sentLegs || []);
    // A row that failed before legFirstSendAt existed: its legs may have landed
    // any time since that attempt was claimed.
    const legacyStart = !claimed.legFirstSendAt && p.lastError ? p.sendStartedAt : null;
    let failure = null;
    let unchecked = null;
    for (const leg of sendable) {
      const symbol = String(leg.symbol || '').toUpperCase();
      if (already.has(symbol)) continue; // landed on an earlier attempt
      const amt = Math.round((Number(leg.amount) || 0) * 1000) / 1000;
      const amount = `${fmt3(amt)} ${symbol}`;
      const memo = payoutMemo(p);
      /* 🚨 An earlier attempt at this leg failed. A node can broadcast a transfer and
       * still answer with an error ("Unable to parse endpoint data"), so look on chain
       * before sending it again. If the chain cannot be read, nothing is sent: the row
       * waits for the next run. */
      const earlier = (claimed.legFirstSendAt && claimed.legFirstSendAt[symbol]) || legacyStart;
      if (earlier) {
        let landed;
        try {
          [landed] = await findSent({ to: p.account, amount, memo, sinceMs: new Date(earlier).getTime() - CHAIN_CHECK_SLACK_MS });
        } catch (err) {
          unchecked = String(err && err.message).slice(0, 300);
          break;
        }
        if (landed) {
          await payouts.updateOne({ _id: p._id }, {
            $addToSet: { sentLegs: symbol }, $set: { [`legTrx.${symbol}`]: landed.trx_id, updatedAt: new Date() },
          });
          already.add(symbol);
          console.log(`[adPayout] ${amount} to @${p.account} landed on an earlier attempt (trx ${landed.trx_id}), not sent again`);
          continue;
        }
      }
      // When this leg was first tried, written BEFORE the broadcast (kept on retries).
      await payouts.updateOne({ _id: p._id }, { $min: { [`legFirstSendAt.${symbol}`]: new Date() } });
      try {
        const result = await client.broadcast.sendOperations([['transfer', {
          from: SOURCE_ACCOUNT,
          to: p.account,
          amount,
          memo,
        }]], key);
        // Recorded immediately, before the next leg can fail. A crash between the
        // broadcast and this write is the one irreducible risk — Hive transfers carry
        // no idempotency key — and it is bounded to a single leg.
        await payouts.updateOne({ _id: p._id }, {
          $addToSet: { sentLegs: symbol },
          $set: { ...(result && result.id ? { [`legTrx.${symbol}`]: result.id } : {}), updatedAt: new Date() },
        });
        already.add(symbol);
      } catch (err) {
        failure = String(err && err.message).slice(0, 300);
        break;
      }
    }

    if (unchecked) {
      // Not an attempt: nothing was broadcast. Back to pending for the next run.
      await payouts.updateOne({ _id: p._id }, {
        $set: { status: 'pending', lastTriedAt: new Date(), lastCheckError: unchecked }, $inc: { attempts: -1 },
      });
      console.error(`[adPayout] transfer to @${p.account} held: could not check the chain for an earlier attempt (${unchecked}), next run`);
      retrying += 1;
      continue;
    }

    if (!failure) {
      await payouts.updateOne({ _id: p._id }, { $set: { status: 'paid', paidAt: new Date() }, $unset: { lastError: '', lastCheckError: '' } });
      sent += 1;
      continue;
    }

    // Back to pending so the legs that did NOT land are retried, or parked for a human
    // once it has failed enough times. Either way `sentLegs` stops the retry re-sending
    // what already went out.
    const park = (claimed.attempts || 1) >= PAYOUT_MAX_ATTEMPTS;
    await payouts.updateOne({ _id: p._id }, {
      $set: { status: park ? 'review' : 'pending', lastError: failure, lastTriedAt: new Date() },
    });
    console.error(
      `[adPayout] transfer to @${p.account} failed (attempt ${claimed.attempts}, legs sent: ${[...already].join(',') || 'none'}): ${failure}`
      + (park ? ' — parked for review, CHECK THE CHAIN before resending' : ''),
    );
    if (!park) retrying += 1;
  }
  return { sent, retrying, dryRun: false };
}

/**
 * One extra payPending pass AD_PAYOUT_RETRY_MIN minutes after a run whose transfers
 * failed and went back to pending.
 *
 * 2026-11-27 21:30 UTC: a Hive node answered garbage ("Unable to parse endpoint data")
 * for about seven seconds, exactly while the 12 biggest payouts of the period were
 * being sent. The node was fine again within minutes, but the rows waited for the next
 * daily run and went out ~19 hours later.
 *
 * Deliberately ONE follow-up, not a loop: the retry pass schedules nothing itself.
 * A row gets attempt 1 in the run, 2 here, 3 at the next daily run, and is parked for
 * review after that (PAYOUT_MAX_ATTEMPTS), so a long outage still ends with a human
 * looking at it instead of a tight retry loop eating the attempts in an hour.
 * Safe next to a daily run: payPending claims each row (pending -> sending) first.
 */
let quickRetryTimer = null;
function scheduleQuickRetry(result, deps = {}) {
  const delayMin = deps.delayMin ?? AD_PAYOUT_RETRY_MIN;
  if (!result || !(result.retrying > 0) || !(delayMin > 0) || quickRetryTimer) return false;
  const later = deps.setTimeout || setTimeout;
  quickRetryTimer = later(async () => {
    quickRetryTimer = null;
    try {
      const r = await (deps.payPending || payPending)(deps.db || getDb());
      console.log(`[adPayout] quick retry: ${r.sent} transfer(s) sent${r.retrying ? `, ${r.retrying} still failing (next run)` : ''}`);
    } catch (err) {
      console.error('[adPayout] quick retry failed:', err && err.message);
    }
  }, delayMin * 60 * 1000);
  if (quickRetryTimer && typeof quickRetryTimer.unref === 'function') quickRetryTimer.unref();
  console.log(`[adPayout] ${result.retrying} transfer(s) failed, retrying them in ${delayMin}min`);
  return true;
}

/**
 * Send back money that arrived from the wrong account.
 *
 * A transfer only buys a flight if it came from the account the campaign is booked
 * under — that is how an advertiser proves they hold it, since registering is
 * unsigned. Anything else is refused at claim time and lands here.
 *
 * This one IS automatic, unlike the under-delivery credit above, and the difference
 * is deliberate: a shortfall is a judgement about delivery, but a payment we have
 * declined to accept is simply not ours. Holding it pending a human is holding
 * somebody's money for no reason.
 *
 * 🚨 CLAIM-THEN-SEND, never send-then-mark. The row is moved to `sending` with a
 * conditional update BEFORE the broadcast, so a crash mid-flight leaves it parked
 * rather than re-sent by the next run. Double-paying a refund is unrecoverable;
 * a stuck row is a support ticket. The payout path above does mark-after-send and
 * carries the opposite risk — this is the safer order and the one to copy.
 */
/**
 * Pay the viewer pool: everyone who watched or listened, at one rate.
 *
 * Same pooled shape as the creator side, and for the same reason: one rate for
 * everyone in the period, so what you earn depends on how much you watched (or
 * listened) and not on which campaign happened to be running while you did.
 *
 *   rate = viewerPool / (total qualifying seconds, watching AND listening)
 *
 * Two ledgers feed it, each labelled on the payout (owner, 2026-11-09):
 *   - ad_viewer_watch      'viewer' for a video, 'stream-viewer' for a live stream
 *                          (the row carries `live: true`). Written by the player's
 *                          watch tracker (watchTracking.js recordViewerReward):
 *                          3speak.tv only, >=75% coverage for a video or 5 minutes
 *                          on screen for a stream, not the owner, not private,
 *                          capped seconds, one row per item with $max.
 *   - ad_listener_listen   'listener', for 3Speak audio and outside podcasts alike.
 *                          Written by routes/audioListen.js recordListenerReward:
 *                          agreed to listening, >= AD_LISTENER_MIN_PCT heard, capped
 *                          per item and per day.
 * Listeners had pools of their own until 2026-11-09; their points now fold into
 * this one (utils/config.js VIEWER_SHARE_PCT).
 *
 * Every guard that decides WHETHER a watch or listen counts ran when the row was
 * written. This function only divides money between rows that exist.
 *
 * 🚨 Rows are CLAIMED before payment is computed, by stamping `payoutId`. That is
 * what stops anyone being paid twice for the same watch if a settlement is retried
 * — the same job `payoutId` does for impressions on the creator side.
 */
async function payViewers(db, period, viewerPoolHbd, viewerAssetPool = null, { defer = false } = {}) {
  // Nothing earmarked this period, so there is nothing to pay OR to carry.
  if (!(viewerPoolHbd > 0)) return { recipients: 0, paidHbd: 0, carriedOut: 0, rows: [] };
  const watch = db.collection(AD_VIEWER_WATCH_COLLECTION);
  const listen = db.collection(AD_LISTENER_LISTEN_COLLECTION);

  // Everything banked and not yet settled. No date filter: a watch recorded in an
  // earlier period that was never paid is still owed, and dropping it would quietly
  // keep money we said belonged to viewers. One shape for both ledgers.
  const claimable = [
    ...(await watch.find({ payoutId: null }).toArray()).map((r) => ({
      col: watch, _id: r._id, account: r.viewer, seconds: Number(r.contentSeconds) || 0,
      kind: r.live === true ? 'stream-viewer' : 'viewer',
    })),
    ...(await listen.find({ payoutId: null }).toArray()).map((r) => ({
      col: listen, _id: r._id, account: r.listener, seconds: Number(r.seconds) || 0, kind: 'listener',
    })),
  ];
  // Nobody has banked a qualifying watch yet. The pool still belongs to viewers, so
  // it waits for them rather than quietly becoming ours.
  if (!claimable.length) return { recipients: 0, paidHbd: 0, carriedOut: viewerPoolHbd, rows: [] };

  /* Claim rows across both ledgers, each in its own collection. */
  const claim = async (entries) => {
    for (const col of [watch, listen]) {
      const ids = entries.filter((e) => e.col === col).map((e) => e._id);
      if (ids.length) await col.updateMany({ _id: { $in: ids } }, { $set: { payoutId: period.key, settledAt: new Date() } });
    }
  };

  /* Viewers we must not pay: the platform's own accounts, plus anyone an admin has
   * flagged with `adRewardDisabled`. Their watching still counts as watching — nothing
   * about their experience changes — we just do not send the money on.
   *
   * Unlike the creator side, their seconds come OUT of the denominator entirely. There
   * the impression is inventory an advertiser paid for and the rate must not move; here
   * the pool is a fixed sum earmarked for viewers, and leaving a blocked viewer's
   * seconds in would quietly shrink everyone else's share to nobody's benefit.
   * Blocked rows are claimed on sight: they can never become payable, and an
   * unclaimed row is re-read on every settlement forever. */
  const blocked = await rewardBlockedSet(db, claimable.map((r) => r.account));
  const isExcluded = (v) => blocked.has(String(v || '').trim().toLowerCase());
  const excluded = claimable.filter((r) => isExcluded(r.account));

  const rows = claimable.filter((r) => !isExcluded(r.account));
  const totalSeconds = rows.reduce((a, r) => a + (r.seconds > 0 ? r.seconds : 0), 0);
  if (!rows.length || totalSeconds <= 0) {
    await claim(excluded);
    return { recipients: 0, paidHbd: 0, carriedOut: viewerPoolHbd, rows: [] };
  }
  const perSecond = viewerPoolHbd / totalSeconds;

  // Per account, and per label within it (see rowsByKind).
  const owed = new Map();
  for (const r of rows) {
    if (r.seconds <= 0 || !r.account) continue;
    const cur = owed.get(r.account) || { hbd: 0, kinds: new Map() };
    cur.hbd += r.seconds * perSecond;
    cur.kinds.set(r.kind, (cur.kinds.get(r.kind) || 0) + r.seconds * perSecond);
    owed.set(r.account, cur);
  }

  const scored = [...owed.entries()].map(([account, v]) => ({ account, hbd: Math.round(v.hbd * 1000) / 1000, exact: v.hbd, kinds: v.kinds }));
  const payable = scored.filter((r) => r.hbd >= AD_PAYOUT_MIN_HBD);

  /* 🚨 ONLY the rows we are actually paying for are claimed.
   *
   * Claiming everything and paying only those above the minimum silently erased the
   * entitlement of every viewer under it: their rows were stamped settled, they were
   * never paid, and because a claimed row can never be re-read they could not build up
   * to the minimum in a later period either. At launch revenue that is most casual
   * viewers — the people the whole feature exists to bring back.
   *
   * Their seconds stay unclaimed and keep earning, and the money that would have been
   * theirs carries to the next period alongside them (see carriedOut below), so the
   * pool and the seconds waiting on it move together. The minimum is decided on the
   * account's TOTAL across watching and listening. */
  const paidAccounts = new Set(payable.map((r) => r.account));

  // Claim first, pay second. A crash between the two leaves rows marked settled and
  // a payout row already written, which `payPending` will retry — the safe order.
  await claim([...excluded, ...rows.filter((r) => paidAccounts.has(r.account))]);

  /* 🚨 Written through writePayoutRows, never with a $set of its own.
   *
   * A viewer is very often also a creator (or a referrer) in the same period, and
   * `ad_payouts` is unique on (periodKey, account). A separate `$set` upsert here
   * REPLACED the creator row settlePeriod had just written, before payPending sent
   * it: 48 creators lost their whole creator share across 2026-09-16..10-01 that way.
   * settlePeriod passes `defer` and hands these rows to its single merged write. */
  const viewerRows = payable.flatMap((r) => rowsByKind(
    r.account, r.exact, r.kinds,
    (hbd) => splitAmounts(viewerPoolHbd > 0 ? hbd / viewerPoolHbd : 0, viewerAssetPool || { HBD: viewerPoolHbd }),
  ));
  if (!defer) await writePayoutRows(db, period.key, viewerRows);

  const total = payable.reduce((a, r) => a + r.hbd, 0);
  const carriedOut = Math.max(0, Math.round((viewerPoolHbd - total) * 1000) / 1000);
  const waiting = scored.length - payable.length;
  const hoursOf = (kind) => rows.filter((r) => r.kind === kind).reduce((a, r) => a + r.seconds, 0) / 3600;
  console.log(
    `[adPayout] period ${period.key}: viewer pool ${fmt3(viewerPoolHbd)} HBD / `
    + `${(totalSeconds / 3600).toFixed(1)}h qualifying (video ${hoursOf('viewer').toFixed(1)}h, `
    + `stream ${hoursOf('stream-viewer').toFixed(1)}h, listening ${hoursOf('listener').toFixed(1)}h) `
    + `= ${(perSecond * 3600).toFixed(4)} HBD/hour → ${payable.length} account(s), ${fmt3(total)} HBD`
    + (waiting > 0 ? ` (${waiting} under ${AD_PAYOUT_MIN_HBD} still building, ${fmt3(carriedOut)} HBD carried)` : ''),
  );
  return { recipients: payable.length, paidHbd: total, carriedOut, rows: viewerRows };
}

/**
 * Give back credit that an abandoned booking is sitting on.
 *
 * Credit is spent when a campaign is CREATED, so the advertiser is quoted a reduced
 * amount — that is the only point at which a discount can affect what they send. The
 * cost of that choice is this: a booking created and never paid holds the credit, and
 * there is no cancel route and no other expiry to let go of it.
 *
 * Releasing restores the full `amountDueHbd` as well as the balance, so the two can
 * never disagree. If the advertiser then pays the old, smaller figure they are simply
 * short — which `claim` already reports as a partial payment, and the claim-time
 * top-up will re-apply their credit if they still have any.
 */
async function releaseStaleCredit(db) {
  const campaigns = db.collection(AD_CAMPAIGNS_COLLECTION);
  const cutoff = new Date(Date.now() - AD_BOOKING_EXPIRY_DAYS * DAY_MS);
  const stale = await campaigns.find({
    status: STATES.AWAITING_PAYMENT,
    creditAppliedHbd: { $gt: 0 },
    createdAt: { $lt: cutoff },
  }).limit(200).toArray();

  let released = 0;
  for (const c of stale) {
    // Real money on top of the credit means this is a part-paid booking, not an
    // abandoned one. Taking its credit back would push it further from being paid.
    const onChain = (c.paidHbd || 0) - (c.creditAppliedHbd || 0);
    if (onChain > 0.0005) continue;

    const res = await campaigns.updateOne(
      { _id: c._id, status: STATES.AWAITING_PAYMENT, creditAppliedHbd: { $gt: 0 } },
      {
        $unset: { creditAppliedHbd: '', creditAppliedAt: '' },
        $set: {
          paidHbd: 0,
          amountDueHbd: c.priceHbd,
          creditReleasedHbd: c.creditAppliedHbd,
          creditReleasedAt: new Date(),
          updatedAt: new Date(),
        },
      },
    );
    if (res.modifiedCount !== 1) continue;
    released += 1;
    console.log(`[adPayout] released ${fmt3(c.creditAppliedHbd)} HBD of credit from unpaid campaign ${c._id} back to @${c.hiveAccount}`);
  }
  return released;
}

const REFUND_MAX_ATTEMPTS = 3;

async function refundRefusedPayments(db, deps = {}) {
  const payments = db.collection(AD_PAYMENTS_COLLECTION);
  const owed = await payments.find({ status: 'refused', refundStatus: 'pending' }).limit(50).toArray();
  if (!owed.length) return { refunded: 0, dryRun: !ACTIVE_KEY };

  // `deps.client` / `deps.key` / `deps.sentTransfersSince`: the tests' seams, as in payPending.
  if (!ACTIVE_KEY && !deps.client) {
    console.log(`[adPayout] DRY RUN — ${owed.length} refused payment(s) would be returned from @${SOURCE_ACCOUNT}`);
    return { refunded: 0, dryRun: true };
  }

  const client = deps.client || getClient();
  const key = deps.key || PrivateKey.fromString(ACTIVE_KEY);
  const findSent = sentTransferFinder(SOURCE_ACCOUNT, { read: deps.sentTransfersSince || sentTransfersSince });
  let refunded = 0;
  for (const p of owed) {
    // Return exactly what arrived, in the asset it arrived as. Reformatting from the
    // parsed number rather than echoing the string keeps a malformed amount from
    // reaching the chain, and refunding HBD for a HIVE payment would be a second
    // mistake on top of the first.
    const [rawAmount, rawSymbol] = String(p.refundAmount || p.amount || '').trim().split(/\s+/);
    const amount = Number(rawAmount);
    const symbol = String(rawSymbol || '').toUpperCase();
    const to = p.refundTo || p.from;
    if (!Number.isFinite(amount) || amount <= 0 || (symbol !== 'HBD' && symbol !== 'HIVE') || !to) {
      await payments.updateOne({ _id: p._id }, {
        $set: { refundStatus: 'review', lastError: `unreturnable amount "${p.refundAmount || p.amount}" or recipient "${to}"` },
      });
      console.error(`[adPayout] refund ${p.trx_id} needs a human: cannot parse ${p.refundAmount || p.amount} to @${to}`);
      continue;
    }

    // Claim it. If this does not match, another run already has it.
    const claim = await payments.findOneAndUpdate(
      { _id: p._id, refundStatus: 'pending' },
      { $set: { refundStatus: 'sending', sendStartedAt: new Date() }, $inc: { refundAttempts: 1 } },
      { returnDocument: 'after' },
    );
    const claimed = claim && (claim.value || claim);
    if (!claimed || claimed.refundStatus !== 'sending') continue;

    const transfer = {
      from: SOURCE_ACCOUNT,
      to,
      amount: `${fmt3(amount)} ${symbol}`,
      memo: `3Speak ads: returned - please pay from @${p.expectedFrom || 'the account the campaign is booked under'}`,
    };
    const returned = (trxId) => payments.updateOne({ _id: p._id }, {
      $set: { refundStatus: 'returned', returnedTrxId: trxId || null, returnedBy: 'auto', returnedAt: new Date() },
      $unset: { lastError: '', lastCheckError: '' },
    });

    /* 🚨 An earlier attempt failed, and may have landed anyway (a node can broadcast
     * and still answer with an error). Look on chain first; a transfer another refund
     * already owns (same sender, amount and memo) is not this one. If the chain cannot
     * be read, nothing is sent: the row waits for the next run. */
    const earlier = claimed.refundFirstSendAt || (p.lastError ? p.sendStartedAt : null);
    if (earlier) {
      let landed = null;
      try {
        const candidates = await findSent({ ...transfer, sinceMs: new Date(earlier).getTime() - CHAIN_CHECK_SLACK_MS });
        for (const t of candidates) {
          if (!(await payments.countDocuments({ returnedTrxId: t.trx_id, _id: { $ne: p._id } }, { limit: 1 }))) { landed = t; break; }
        }
      } catch (err) {
        const msg = String(err && err.message).slice(0, 300);
        await payments.updateOne({ _id: p._id }, {
          $set: { refundStatus: 'pending', lastTriedAt: new Date(), lastCheckError: msg }, $inc: { refundAttempts: -1 },
        });
        console.error(`[adPayout] refund to @${to} held: could not check the chain for an earlier attempt (${msg}), next run`);
        continue;
      }
      if (landed) {
        await returned(landed.trx_id);
        refunded += 1;
        console.log(`[adPayout] refund of ${transfer.amount} to @${to} landed on an earlier attempt (trx ${landed.trx_id}), not sent again`);
        continue;
      }
    }

    // When the refund was first tried, written BEFORE the broadcast (kept on retries).
    await payments.updateOne({ _id: p._id }, { $min: { refundFirstSendAt: new Date() } });
    try {
      const result = await client.broadcast.sendOperations([['transfer', transfer]], key);
      await returned(result && result.id);
      refunded += 1;
      console.log(`[adPayout] returned ${fmt3(amount)} ${symbol} to @${to} (refused payment ${p.trx_id})`);
    } catch (err) {
      const msg = String(err && err.message).slice(0, 300);
      // A throw here MIGHT still have landed on chain. Retry a bounded number of
      // times, then stop and let a person check rather than risk a second transfer.
      const parkForReview = (claimed.refundAttempts || 1) >= REFUND_MAX_ATTEMPTS;
      await payments.updateOne({ _id: p._id }, {
        $set: { refundStatus: parkForReview ? 'review' : 'pending', lastError: msg, lastTriedAt: new Date() },
      });
      console.error(`[adPayout] refund to @${to} failed (attempt ${claimed.refundAttempts}): ${msg}${parkForReview ? ' — parked for review, CHECK THE CHAIN before resending' : ''}`);
    }
  }
  return { refunded, dryRun: false };
}

async function runOnce() {
  if (!AD_PAYOUTS_ENABLED) return null;
  try {
    const db = getDb();
    const closed = await closeFinishedCampaigns(db);

    // Settle every period that has fully elapsed and is not settled yet. Looping
    // rather than doing only the last one means a service that was down for a
    // fortnight catches up instead of silently skipping a period.
    const current = periodContaining(Date.now());
    const settled = [];

    /* Where to resume from.
     *
     * 🚨 This used to anchor on the oldest UNPAID IMPRESSION, which meant that with no
     * impressions outstanding the cursor started at the current period and the loop
     * below — `cursor.start < current.start` — never ran at all. A period that took
     * revenue but served nothing (serving broken, allowlist empty, a flight paid for
     * and never delivered) was then never settled, so its pool was never computed and
     * never carried, and that money reached nobody.
     *
     * The last settled period is the honest anchor: settlement is a chain, and the next
     * link is the period after the last one we closed. Only on a first-ever run do we
     * fall back to looking for the oldest thing that could owe anybody. */
    const periodsCol = db.collection(AD_PAYOUT_PERIODS_COLLECTION);
    const lastSettled = await periodsCol.find({ status: 'settled' }).sort({ endAt: -1 }).limit(1).toArray();

    let anchorTs;
    if (lastSettled.length && lastSettled[0].endAt) {
      // `endAt` is exclusive, so the period containing it is the next unsettled one.
      anchorTs = new Date(lastSettled[0].endAt).getTime();
    } else {
      const [oldestImp] = await db.collection(AD_IMPRESSIONS_COLLECTION)
        .find({ payoutId: null, completed: true }).sort({ completedAt: 1 }).limit(1).toArray();
      const [oldestCampaign] = await db.collection(AD_CAMPAIGNS_COLLECTION)
        .find({ paidHbd: { $gt: 0 } }).sort({ startAt: 1 }).limit(1).toArray();
      const [oldestWatch] = await db.collection(AD_VIEWER_WATCH_COLLECTION)
        .find({ payoutId: null }).sort({ _id: 1 }).limit(1).toArray();
      const candidates = [
        oldestImp && new Date(oldestImp.completedAt || oldestImp.at).getTime(),
        oldestCampaign && new Date(oldestCampaign.startAt).getTime(),
        oldestWatch && (oldestWatch.updatedAt ? new Date(oldestWatch.updatedAt).getTime() : null),
      ].filter((t) => Number.isFinite(t) && t > 0);
      anchorTs = candidates.length ? Math.min(...candidates) : Date.now();
    }
    let cursor = periodContaining(anchorTs);

    let guard = 0;
    while (cursor.start < current.start && guard < 200) {
      const r = await settlePeriod(db, cursor);
      if (r) settled.push(r);
      cursor = periodContaining(cursor.end.getTime());
      guard += 1;
    }

    const paid = await payPending(db);
    // Returning money we declined to accept is not conditional on anything above it
    // succeeding, so it runs regardless of what the payout pass did.
    const returns = await refundRefusedPayments(db);
    const releasedCredit = await releaseStaleCredit(db);
    if (closed || settled.length || paid.sent || returns.refunded || releasedCredit) {
      console.log(`[adPayout] closed ${closed} campaign(s), settled ${settled.length} period(s); ${paid.dryRun ? 'dry run' : `${paid.sent} transfer(s) sent`}, ${returns.refunded} refund(s) returned, ${releasedCredit} credit release(s)`);
    }
    return { closed, settled: settled.length, ...paid, refunded: returns.refunded };
  } catch (err) {
    console.error('[adPayout] run failed:', err && err.message);
    return null;
  }
}

function schedule() {
  if (!AD_PAYOUTS_ENABLED) {
    console.log('[adPayout] disabled (AD_PAYOUTS_ENABLED=false)');
    return;
  }
  if (!SOURCE_ACCOUNT) {
    console.log('[adPayout] disabled — no payout source account configured.');
    return;
  }
  if (ACTIVE_KEY) {
    try { PrivateKey.fromString(ACTIVE_KEY); }
    catch (err) {
      console.error(`[adPayout] disabled — AD_PAYOUT_ACTIVE_KEY does not parse: ${err.message}`);
      return;
    }
  }
  const mode = ACTIVE_KEY ? 'LIVE' : 'DRY RUN';
  const ms = Math.max(1, AD_PAYOUT_INTERVAL_H) * 60 * 60 * 1000;
  const run = () => runOnce().then((r) => scheduleQuickRetry(r));
  setTimeout(() => { run(); setInterval(run, ms); }, 5 * 60 * 1000);
  console.log(
    `[adPayout] scheduled every ${AD_PAYOUT_INTERVAL_H}h, ${AD_PAYOUT_PERIOD_DAYS}-day periods, `
    + `from @${SOURCE_ACCOUNT} [${mode}] (first run in 5min)`,
  );
}

module.exports = { planEarnerReferralBonus, payoutMemo, schedule, runOnce, settlePeriod, periodContaining, accrualFor, closeFinishedCampaigns, refundRefusedPayments, releaseStaleCredit, payViewers, payPending, scheduleQuickRetry, writePayoutRows };
