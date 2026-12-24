/**
 * Server-side ad insertion, and the delivery measurement that comes with it.
 *
 * Mounted at `/m` — NOT under /advertise. Every URL a viewer's browser fetches
 * has to be indistinguishable from ordinary playback, and a path containing
 * "advertise" is the single easiest thing in the world for a filter list to match.
 * Nothing this router serves carries the words ad, vast, or preroll.
 *
 *   POST /m/session            decide + open a session, return a manifest URL
 *   GET  /m/:sid.m3u8          the stitched playlist (master or media)
 *   GET  /m/:sid/:n            the two measured segments (302 → CDN)
 *
 * WHY THIS DEFEATS BLOCKERS: there is no second request to recognise. The spot is
 * already inside the playlist the player asked for, its segments come from the
 * same BunnyCDN host and path shape as the video's own, and `#EXT-X-DISCONTINUITY`
 * is a standard tag hls.js handles natively. What it does NOT defeat is a viewer
 * seeking past the break — deliberately, because disabling the scrubber makes the
 * player feel broken and we would rather charge for what was actually watched.
 *
 * WHY IT IS NOT A VIDEO PROXY: exactly two segments per play come through here,
 * and both are 302s to the CDN. Everything else is absolutised to BunnyCDN so the
 * bytes never transit this box — the same constraint 3speak-gate is built around,
 * and for the same reason: a 1080p viewer is ~3 Mbit/s and this machine averages
 * about 2.4 Mbit/s across every service it runs.
 *
 * MEASUREMENT: an impression is a segment fetch we observed, never a client pixel —
 * a pixel is precisely the thing an adblocker kills. Caveat worth stating: HLS
 * players fetch ahead, so the closing beacon can be requested slightly before it is
 * played. Every server-side ad system has this property; it is a small over-count,
 * not a fabrication, and it is why payout counts completions rather than starts.
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const router = express.Router();
const { getDb } = require('../utils/db');
const { adDecision, audioAdDecision, isPremiumViewer } = require('../utils/adEligibility');
const { linkedAudioPermlink } = require('../utils/linkedAudio');
const { warmupAudio } = require('../utils/warmupAudio');
const { liveRoom } = require('../utils/liveRoom');
const {
  AD_CAMPAIGNS_COLLECTION, AD_CREATIVES_COLLECTION, AD_IMPRESSIONS_COLLECTION, ADVERTISERS_COLLECTION,
  AD_SELFPROMO_ALLOWED_OWNERS, AD_TICKER_ALLOWED_OWNERS, AD_TICKER_FREQUENCY_CAP_MINUTES, AD_AUDIO_COOLDOWN_MINUTES,
  AD_SESSION_TTL_MINUTES, AD_FREQUENCY_CAP_MINUTES, AD_SKIP_AFTER_SECONDS, AD_SKIP_MIN_SPOT_SECONDS,
  AD_BANNER_CLOSE_AFTER_SECONDS, AD_BANNER_FREQUENCY_CAP_MINUTES, AD_GATE_ALLOWED_UPLOADERS, ADS_STAGE,
  AD_COOLDOWN_MINUTES, AD_PACING_ENABLED, AD_PACING_MIN_FRACTION, AD_SESSION_RATE_PER_MIN,
  AD_COUNT_AFTER_SECONDS,
  AD_SHORTS_EVERY_N, AD_SHORTS_IGNORE_REPEAT_CAP, AD_LIVE_ENABLED, AD_LIVE_ASSUMED_SECONDS, AD_LIVE_ROLL_SLOT_PERCENTS,
  AD_BANNER_WIDTH_PCT, AD_BANNER_MAX_HEIGHT_PCT, AD_BANNER_MARGIN_PCT, AD_BANNER_LABEL,
} = require('../utils/config');
const {
  STATES, CREATIVE_STATES, CREATIVE_KINDS, servableReason, ensureAdIndexes, slotSecondsFor,
  creativesByCampaign,
} = require('../utils/adModel');
const { knownShape, shapeWithin, targetFor, conformedSegment, conformOn } = require('../services/adConform');
const { formatOf } = require('../utils/adFormats');
const { burnSegment } = require('../services/adBurner');
const { rotationOf, ROTATION_FIELDS } = require('../utils/videoRotation');
const { isDatacenterIp } = require('../utils/datacenterIp');
const { isCrawlerUa } = require('../utils/crawlerUa');
const { videoExists } = require('../utils/adVideoExists');
const {
  AUDIO_TICKER_ENABLED, AUDIO_TICKER_ALLOWED_OWNERS, audioTickerAllowedOn, readyRendersFor, ttsFilePath,
} = require('../utils/adTts');
const { ObjectId } = require('mongodb');

const SESSIONS = process.env.AD_SESSIONS_COLLECTION || 'ad_sessions';
/* Owners whose content skips the two rules keyed on the viewer's ADDRESS: one ad per
 * address per video per day, and no ads for a connection linked to the owner.
 * DEFAULT badadib (owner, 2026-11-01): the platform's own test channel, paid nothing
 * (AD_EXCLUDED_ACCOUNTS), so testing from the team's own networks has to work.
 * Every other cap (per campaign, per viewer / browser, rate limit, datacenter) stays.
 * Set-but-empty = nobody exempt. */
// Spots on outside podcast episodes with no 3Speak creator behind them (their
// creator share goes to the platform). On unless set to false.
const AD_AUDIO_EXTERNAL_ENABLED = String(process.env.AD_AUDIO_EXTERNAL_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
// An outside episode id as the podcast service makes it: <feed id>:<hash> (routes/audioListen.js).
const EPISODE_RE = /^[0-9a-f]{24}:[A-Za-z0-9_-]{16}$/;
const AD_IP_CAP_EXEMPT_OWNERS = String(process.env.AD_IP_CAP_EXEMPT_OWNERS ?? 'badadib')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const ipCapExempt = (owner) => AD_IP_CAP_EXEMPT_OWNERS.includes(String(owner || '').toLowerCase());
const FETCH_TIMEOUT_MS = parseInt(process.env.AD_FETCH_TIMEOUT_MS, 10) || 6000;
const ID_RE = /^[a-z0-9._-]+$/i;
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Ad requests per minute from one address.
 *
 * 🚨 The IP is used and DROPPED inside the request — it is a key in a Map that holds
 * a counter and an expiry, never a document, never a log line. That is the same deal
 * watchTracking.js already makes to resolve a country, and it is what lets this exist
 * at all: there is no viewer identity here to store or to leak.
 *
 * Deliberately generous. Offices, schools and mobile carriers put hundreds of real
 * people behind one address, so this is sized to stop a script in a loop, not to
 * ration a household. Subtler farming is what the datacenter check and the
 * one-ad-per-address-per-video-per-day rule below are for; payout itself has NO
 * fraud check (services/adPayouts.js pays every completed impression).
 */
const rateBuckets = new Map();
function overRateLimit(ip) {
  if (!ip || !(AD_SESSION_RATE_PER_MIN > 0)) return false;
  const now = Date.now();
  // Opportunistic prune. The map only ever holds addresses seen in the last minute,
  // so it cannot grow into a memory leak or a de facto visitor log.
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
  }
  const b = rateBuckets.get(ip);
  if (!b || b.resetAt <= now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + 60000 });
    return false;
  }
  b.count += 1;
  return b.count > AD_SESSION_RATE_PER_MIN;
}

/**
 * A stable, opaque handle for one campaign, so a client can remember "I have already
 * seen this ad" without us handing out database ids it could enumerate.
 *
 * The per-campaign frequency cap has always existed server-side, but it keys on the
 * viewer or on capId — and capId is per PAGE LOAD by design, so for anyone not signed
 * in the cap never survived navigating to the next video, and one advertiser could
 * follow a viewer down a whole session. This closes that, and it stays per AD: a
 * different advertiser is still free to appear immediately.
 */
function adKeyOf(campaignId) {
  return crypto.createHash('sha1').update(String(campaignId)).digest('hex').slice(0, 12);
}

/** Keys a client says it has already been shown. Only ever ADDS to the exclusion set. */
function claimedAdKeys(body) {
  return new Set(
    (Array.isArray(body.recentAdKeys) ? body.recentAdKeys : [])
      .filter((k) => typeof k === 'string' && /^[0-9a-f]{12}$/.test(k))
      .slice(0, 40),
  );
}

/**
 * One ad per network (/24, /48 for IPv6) per video per day.
 *
 * Without it an anonymous viewer's cap resets on every page load (capId is per
 * load by design), so reloading a video in a loop earns its creator one paid
 * impression per reload. The pool per period is fixed, so that does not raise
 * what we pay out: it moves money from honest creators to whoever runs the loop,
 * and bills advertisers for a script. A person rewatching the same video the
 * same day simply gets it without an ad.
 *
 * The key is a sha256 of network + video, never the address itself. It lives in
 * Mongo (REPEAT_COLLECTION, TTL on `exp`) with the Map in front as a cache. It
 * used to be the Map alone, on the theory that a restart "costs at most one
 * extra ad per pair" - but the checker restarts several times a day (31 times
 * in the first week of October), and every restart handed every address a
 * fresh first ad. The pending sid -> key link is persisted the same way, so an
 * ad that starts before a restart and plays after it still marks its key.
 *
 * Marked only when an ad was actually PLAYED, not when one was handed out: a
 * session only parks its key under its sid (pendingRepeat), and recordDelivery
 * marks it the first time that session's impression is counted, which is the
 * same "delivered" that billing and payout use. Someone who leaves before the ad
 * plays has not used up the day's ad.
 *
 * Mongo trouble fails OPEN (the ad is served): the Map still holds everything
 * marked since the last restart, and a Mongo blip must not switch ads off.
 */
const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
const PENDING_REPEAT_MS = 2 * 60 * 60 * 1000;
const REPEAT_COLLECTION = 'ad_repeat_gate';
const repeatSeen = new Map();
const pendingRepeat = new Map();   // sid -> { key, exp }
let repeatIndexed = false;
function repeatColl() {
  const c = getDb().collection(REPEAT_COLLECTION);
  if (!repeatIndexed) {
    repeatIndexed = true;
    c.createIndex({ exp: 1 }, { expireAfterSeconds: 0 }).catch((err) => {
      repeatIndexed = false;
      console.error('[ad-serve] repeat gate index failed:', err && err.message);
    });
  }
  return c;
}
function parkRepeat(sid, key) {
  if (!sid || !key) return;
  const now = Date.now();
  if (pendingRepeat.size > 50000) {
    for (const [s, p] of pendingRepeat) if (p.exp <= now) pendingRepeat.delete(s);
  }
  const exp = now + PENDING_REPEAT_MS;
  pendingRepeat.set(sid, { key, exp });
  repeatColl().updateOne({ _id: `p:${sid}` }, { $set: { key, exp: new Date(exp) } }, { upsert: true })
    .catch((err) => console.error('[ad-serve] repeat park failed:', err && err.message));
}
/** Called on a session's first counted delivery. */
async function repeatPlayed(sid) {
  if (!sid) return;
  let p = pendingRepeat.get(sid);
  pendingRepeat.delete(sid);
  try {
    const doc = await repeatColl().findOneAndDelete({ _id: `p:${sid}` });
    const d = doc && (doc.value !== undefined ? doc.value : doc);
    if (!p && d && d.key) p = { key: d.key, exp: new Date(d.exp).getTime() };
  } catch (err) {
    console.error('[ad-serve] repeat pending lookup failed:', err && err.message);
  }
  if (p && p.exp > Date.now()) await markRepeat(p.key);
}
/* Keyed on the NETWORK (/24 for IPv4, /48 for IPv6), not the exact address: mobile
 * and CGNAT users hop between addresses inside their ISP's block (one creator's own
 * logged-out views on 2026-10-03 came 2h apart from two addresses of one /24), and
 * Hive is small enough that two real viewers of the same video in the same /24 on
 * the same day is rare (owner's call, 2026-10-06). */
function repeatKeyOf(ip, owner, permlink) {
  if (!ip) return null;
  const addr = String(ip).replace(/^::ffff:/i, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(addr);
  const net = v4
    ? `${v4[1]}.${v4[2]}.${v4[3]}.0/24`
    : `${addr.toLowerCase().split('::')[0].split(':').filter(Boolean).slice(0, 3).join(':')}::/48`;
  return crypto.createHash('sha256').update(`net:${net}|${owner}/${permlink}`).digest('base64').slice(0, 22);
}
async function seenRepeat(key) {
  if (!key) return false;
  const now = Date.now();
  const exp = repeatSeen.get(key);
  if (exp && exp > now) return true;
  if (exp) repeatSeen.delete(key);
  try {
    const doc = await repeatColl().findOne({ _id: `s:${key}` }, { projection: { exp: 1 } });
    if (doc && doc.exp && doc.exp.getTime() > now) {
      repeatSeen.set(key, doc.exp.getTime());
      return true;
    }
  } catch (err) {
    console.error('[ad-serve] repeat lookup failed:', err && err.message);
  }
  return false;
}
async function markRepeat(key) {
  if (!key) return;
  const now = Date.now();
  // Opportunistic prune, as overRateLimit does.
  if (repeatSeen.size > 50000) {
    for (const [k, exp] of repeatSeen) if (exp <= now) repeatSeen.delete(k);
  }
  repeatSeen.set(key, now + REPEAT_WINDOW_MS);
  await repeatColl().updateOne({ _id: `s:${key}` }, { $set: { exp: new Date(now + REPEAT_WINDOW_MS) } }, { upsert: true })
    .catch((err) => console.error('[ad-serve] repeat mark failed:', err && err.message));
}

/** The caller's address, for rate limiting only. Never stored, never returned. */
function callerIp(req) {
  const xri = req.headers['x-real-ip'];
  if (xri) return String(xri).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : '';
}

/**
 * Is the caller the video's own creator, watching signed out?
 *
 * A signed-in owner never gets an ad on their own video, but signed out they were
 * just another address: on 2026-10-06 20 of one creator's 55 impressions came from
 * their own /24, minutes after each upload. The creator's addresses are already
 * known as keyed hashes: `uploader_ip_hash/_net_hash` on their uploads (embedvideos)
 * and `viewer_ip_hash/_net_hash` on their own reward rows (player). Hash the caller
 * the same way and compare; a hit on either the connection or its /24 means no ad.
 *
 * 🚨 Byte-for-byte the same inputs as embedvideos src/utils/ipHash.ts and the
 * player's viewerIpHashes (`ip:<addr>`, `net:<a.b.c.0/24>` or `<g1:g2:g3>::/48`),
 * with the SAME IP_HASH_SECRET. No secret = the check is off (fails open). Hashes
 * only: the address is never stored, logged or returned. ⚠️ Never log the key.
 */
const OWNER_HASH_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const OWNER_HASH_TTL_MS = 10 * 60 * 1000;
const ownerHashCache = new Map();   // owner -> { set: Set<hash>, exp }
function callerIpHashes(ip) {
  const secret = process.env.IP_HASH_SECRET || '';
  if (!secret || !ip) return null;
  const addr = String(ip).replace(/^::ffff:/i, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(addr);
  const net = v4
    ? `${v4[1]}.${v4[2]}.${v4[3]}.0/24`
    : `${addr.toLowerCase().split('::')[0].split(':').filter(Boolean).slice(0, 3).join(':')}::/48`;
  const h = (v) => crypto.createHmac('sha256', secret).update(v).digest('hex').slice(0, 32);
  return [h(`ip:${addr}`), h(`net:${net}`)];
}
async function ownerHashes(owner) {
  const now = Date.now();
  const hit = ownerHashCache.get(owner);
  if (hit && hit.exp > now) return hit.set;
  const since = new Date(now - OWNER_HASH_WINDOW_MS);
  const db = getDb();
  const [ups, watches] = await Promise.all([
    db.collection('embed-video')
      .find({ owner, createdAt: { $gte: since }, uploader_ip_hash: { $type: 'string' } })
      .project({ uploader_ip_hash: 1, uploader_net_hash: 1 }).limit(500).toArray(),
    db.collection('ad_viewer_watch')
      .find({ viewer: owner, at: { $gte: since }, viewer_ip_hash: { $type: 'string' } })
      .project({ viewer_ip_hash: 1, viewer_net_hash: 1 }).limit(2000).toArray(),
  ]);
  const set = new Set();
  for (const u of ups) { set.add(u.uploader_ip_hash); if (u.uploader_net_hash) set.add(u.uploader_net_hash); }
  for (const w of watches) { set.add(w.viewer_ip_hash); if (w.viewer_net_hash) set.add(w.viewer_net_hash); }
  if (ownerHashCache.size > 20000) {
    for (const [k, v] of ownerHashCache) if (v.exp <= now) ownerHashCache.delete(k);
  }
  ownerHashCache.set(owner, { set, exp: now + OWNER_HASH_TTL_MS });
  return set;
}
async function isOwnerConnection(ip, owner) {
  if (!owner) return false;
  const mine = callerIpHashes(ip);
  if (!mine) return false;
  try {
    const set = await ownerHashes(owner);
    return mine.some((h) => set.has(h));
  } catch (err) {
    console.error('[ad-serve] owner connection check failed:', err && err.message);
    return false;
  }
}

/**
 * Is this viewer still inside the quiet period after their last ad?
 *
 * ⚠️ This is a COMFORT feature, not a fraud control, and it is built accordingly.
 * The existing frequency cap is per CAMPAIGN, so five videos could carry five
 * different advertisers back to back — this is the one that stops that.
 *
 * For a NAMED viewer the answer is ours: their recent sessions are on the server.
 * For an anonymous one there is nothing durable to ask — capId is per page load by
 * design, and a durable anonymous id would be the viewing profile that decision
 * exists to prevent. So the client holds a single expiry timestamp and sends it
 * back. That value cannot identify anybody: it is one number, the same for everyone
 * who saw an ad at the same moment, with no history behind it.
 *
 * A client that lies about it gets MORE ads, not fewer, which is a fraud question
 * and answered by pacing, the rate limiter and the settlement check — not here.
 */
async function inCooldown(db, { viewer, lastAdAt }) {
  if (!(AD_COOLDOWN_MINUTES > 0)) return false;
  const since = Date.now() - AD_COOLDOWN_MINUTES * 60 * 1000;

  const claimed = Number(lastAdAt);
  if (Number.isFinite(claimed) && claimed > since && claimed <= Date.now() + 60000) return true;

  if (!viewer) return false;
  // Authoritative for anyone signed in: a session that actually delivered something.
  const recent = await db.collection(SESSIONS).findOne(
    { viewer, startedAt: { $gte: new Date(since) }, $or: [{ adStartAt: { $ne: null } }, { bannerStartAt: { $ne: null } }] },
    { projection: { _id: 1 } },
  );
  return !!recent;
}

/**
 * Refuse an ad segment that is being pulled faster than its own playlist says it can
 * be watched.
 *
 * A real player asks for segment N roughly N segment-durations into the break; a
 * script asks for all of them at once. Enforcing the difference turns a forged
 * impression from instant into its full wall-clock length, which is the entire
 * economics of botting this. Costs a genuine viewer nothing.
 *
 * The clock starts at the FIRST ad segment this session fetched rather than at
 * session creation: a viewer may sit on a paused player for ten minutes before
 * reaching the break, and dating the budget from the session would hand them the
 * whole break for free.
 */
async function pacingRefusal(db, session, sid, elapsedRequired) {
  if (!AD_PACING_ENABLED) return false;
  const now = Date.now();

  // Start the clock on the FIRST ad segment of this session, whatever its index.
  // (An earlier version only started it when elapsedRequired > 0, so segment 0 —
  // always the first one fetched — never started anything and every later segment
  // looked like the first. The whole check silently passed everything.)
  const startedAt = session.adFirstFetchAt ? new Date(session.adFirstFetchAt).getTime() : null;
  if (!startedAt) {
    await db.collection(SESSIONS).updateOne(
      { sid, adFirstFetchAt: null },
      { $set: { adFirstFetchAt: new Date(now) } },
    ).catch(() => {});
    return false;
  }
  if (!(elapsedRequired > 0)) return false;

  // ⚠️ A FRACTION of the honest time, not the whole of it minus a fixed grace.
  //
  // Segment fetches are not watch time: hls.js reads ahead, so a real player asks
  // for a segment before it plays it, and how far ahead depends on the connection.
  // A fixed grace cannot express that — subtracting 12s from a 10-second banner
  // makes the check unsatisfiable, which is exactly how the first version of this
  // passed a bot pulling all three segments in one round trip.
  //
  // A proportion holds either way: a player buffering even aggressively still takes
  // a real share of the spot's length to walk through its segments, while a script
  // takes none of it. Under-counting a genuine impression costs the advertiser
  // nothing and us a little revenue accuracy, so this errs generous.
  const allowedAt = startedAt + elapsedRequired * AD_PACING_MIN_FRACTION * 1000;
  return now < allowedAt;
}

// Everything under /m goes dark together. A live session must stop serving too —
// sessions outlive the switch by their TTL, and a manifest that keeps splicing after
// the feature is turned off is exactly the surprise this switch exists to prevent.
function servingVisible(req, res, next) {
  if (ADS_STAGE === 'off') return res.status(404).send('Not found');
  return next();
}

let indexed = false;
async function ensureSessionIndexes() {
  if (indexed) return;
  indexed = true;
  try {
    const db = getDb();
    await db.collection(SESSIONS).createIndex({ sid: 1 }, { unique: true });
    await db.collection(SESSIONS).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db.collection(SESSIONS).createIndex({ viewer: 1, campaignId: 1, startedAt: -1 });
    await db.collection(SESSIONS).createIndex({ capId: 1, startedAt: -1 });   // anonymous cap
    await ensureAdIndexes();
  } catch (err) {
    indexed = false;
    console.error('[ad-serve] index ensure failed:', err && err.message);
  }
}

/**
 * Gateways: which one, and why it is not stored anywhere.
 *
 * 🚨 BunnyCDN 500s on COLD-CACHE content, an object it has not been asked for
 * recently. That is not an error the stitcher can absorb: fetchText throws, the
 * manifest route falls open with a 302 to the un-stitched video, and the playback
 * carries no ad. Worse, it is invisible from the outside — the video plays fine, so
 * nothing looks broken, while the campaign never records an impression and sits at
 * `scheduled` forever. The same cold-cache 500s made a 2,000-row duration backfill
 * look like the whole archive had gone missing (see utils/videoDuration.js).
 *
 * The lists, the CORS-versus-cold distinction they used to conflate, and the url
 * builders all live in utils/adGateways.js now, shared with adCreativeSync,
 * adCampaigns and videoDuration so they cannot drift apart. Everything below asks
 * that module for a host at the moment it needs one.
 */
const {
  isBrowserSafe, isRedirectSafe, browserAssetUrl, gatewaySiblings, sameContentScope, creativeManifestUrl,
  markGatewayDown, urlsHealthFirst, startGatewayProbe, openCorsSiblings,
} = require('../utils/adGateways');
const { relayedSegment } = require('../services/adSegmentRelay');
const { s3Siblings } = require('../utils/s3Storage');

// Only the serving process watches the Bunny zones; scripts that require the
// gateway module do not start a timer.
startGatewayProbe();

async function fetchOnce(url) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ac.signal });
    // 403 is Bunny's "Domain suspended" page, for every CID: stop trying that zone
    // first for a while (see markGatewayDown).
    if (r.status === 403) markGatewayDown(url);
    if (!r.ok) throw new Error(`status ${r.status}`);
    const text = await r.text();
    if (!/#EXTM3U/.test(text)) throw new Error('not a manifest');
    return { url: r.url || url, text };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url) {
  let firstErr = null;
  // An archived video's manifest is in the S3 bucket: its sibling is the other S3 host.
  for (const candidate of urlsHealthFirst([url, ...gatewaySiblings(url), ...s3Siblings(url)])) {
    try {
      return await fetchOnce(candidate);
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }
  throw firstErr || new Error('unreachable');
}

/** The same playlist from a gateway a page on `origin` can read, or null if none answers. */
async function fetchTextFor(url, origin) {
  for (const candidate of openCorsSiblings(url, origin)) {
    try {
      return await fetchOnce(candidate);
    } catch (_) { /* the next one */ }
  }
  return null;
}

const isMaster = (text) => /#EXT-X-STREAM-INF/i.test(text);

/**
 * Unwrap a gateway-proxy manifest URL to the manifest it actually points at.
 *
 * preview-player hands us `/hls?u=<encoded CDN manifest>` — a proxy that races IPFS
 * gateways and then absolutises every child to whichever one won. That is fine for
 * the player and fatal for us: the master's origin is the proxy, its variants are on
 * the CDN, and the scope check below correctly refuses to follow a manifest that
 * points off its own origin. The result was a 400 on every variant and a silent
 * fallback to the un-stitched video.
 *
 * Unwrapping here rather than asking callers to send the raw URL keeps it working
 * for whatever the player sends, now and later.
 */
function unwrapProxiedManifest(url) {
  try {
    const u = new URL(url);
    const inner = u.searchParams.get('u');
    if (!inner) return url;
    const target = new URL(inner);
    return target.protocol === 'https:' ? target.href : url;
  } catch (_) {
    return url;
  }
}

/**
 * The ad's segment list, already absolutised. Takes the HIGHEST-bandwidth variant
 * on purpose: the spot is a few seconds long, the viewer's player has no chance to
 * adapt within it, and a blurry ad is worth less than the bandwidth it saves.
 */
/**
 * How many seconds of a creative may actually play.
 *
 * Normal spots are made to length, so this is null and every segment runs. A
 * SELF-PROMO creative is somebody's published video: the flight bought fifteen
 * seconds of it, not all ten minutes, so the booking becomes a trim.
 */
/**
 * May a SELF-PROMO flight appear on this creator's content?
 *
 * A beta limit while the product is being proven, not targeting. Whoever is in
 * AD_SELFPROMO_ALLOWED_OWNERS carries these ads; everyone else carries none.
 *
 * 🚨 EMPTY MEANS NO RESTRICTION, guarded on `.length` — the same shape as
 * ADS_ALLOWED_OWNERS and AD_GATE_ALLOWED_UPLOADERS. Without that guard an empty
 * list hits `[].includes(...)` and refuses everybody, which reads as "the feature
 * is broken" rather than "the feature is open", and is exactly how the pre-upload
 * gate once turned itself off platform-wide while still on sale.
 */
function selfPromoAllowedOn(owner) {
  if (!AD_SELFPROMO_ALLOWED_OWNERS.length) return true;
  return AD_SELFPROMO_ALLOWED_OWNERS.includes(String(owner || '').toLowerCase());
}

/** May a ticker run on this owner's content? Same empty-means-everyone rule. */
function tickerAllowedOn(owner) {
  if (!AD_TICKER_ALLOWED_OWNERS.length) return true;
  return AD_TICKER_ALLOWED_OWNERS.includes(String(owner || '').toLowerCase());
}

/** The candidate-query fragment that enforces it. */
const selfPromoFilter = (owner) => (selfPromoAllowedOn(owner) ? {} : { selfPromo: { $ne: true } });

/**
 * The campaigns this viewer has actually SEEN inside the cap windows.
 *
 * 🚨 Counts IMPRESSIONS, not sessions. A session row is written the moment a
 * placement is chosen, before a byte of the ad is fetched, so capping on sessions
 * burned a campaign for every page load that left before the break or the banner:
 * a viewer hopping between videos used up the whole pool on ads they never saw and
 * was then served `no_eligible_campaign` on videos that should have carried one.
 * The pre-upload gate hit the same bug first (see the cap there). Sessions are still
 * where the viewer lives, so they are read for the sids and the impressions decide.
 *
 * Also caps the BANNER placement, which reading `campaignId` alone never did: a
 * banner rides the same session under `banner.campaignId`.
 *
 * Returns { recent, recentBanner } as sets of campaign id strings. The banner window
 * is the shorter one, so its set is read out of the same rows.
 */
async function seenCampaigns(db, capKey, { withBanner = true } = {}) {
  const recent = new Set();
  const recentBanner = new Set();
  // The ticker's own window (AD_TICKER_FREQUENCY_CAP_MINUTES), the shortest of the three.
  const recentTicker = new Set();
  if (!capKey) return { recent, recentBanner, recentTicker };
  const since = new Date(Date.now() - AD_FREQUENCY_CAP_MINUTES * 60 * 1000);
  const bannerSince = Date.now() - AD_BANNER_FREQUENCY_CAP_MINUTES * 60 * 1000;
  const tickerSince = Date.now() - AD_TICKER_FREQUENCY_CAP_MINUTES * 60 * 1000;
  const rows = await db.collection(SESSIONS)
    .find({ ...capKey, startedAt: { $gte: since } },
      { projection: { sid: 1, campaignId: 1, 'banner.campaignId': 1, 'ticker.campaignId': 1, startedAt: 1 } })
    .toArray();
  if (!rows.length) return { recent, recentBanner, recentTicker };
  const shown = new Set((await db.collection(AD_IMPRESSIONS_COLLECTION)
    .find({ sid: { $in: rows.map((r) => r.sid) } }, { projection: { sid: 1, campaignId: 1 } })
    .toArray()).map((i) => `${i.sid}:${String(i.campaignId)}`));
  for (const r of rows) {
    const inBannerWindow = new Date(r.startedAt).getTime() >= bannerSince;
    const ids = [r.campaignId, withBanner ? r.banner?.campaignId : null].filter(Boolean).map(String);
    // The ticker is capped on its own, shorter window and nowhere else.
    const tid = r.ticker?.campaignId ? String(r.ticker.campaignId) : null;
    if (tid && shown.has(`${r.sid}:${tid}`) && new Date(r.startedAt).getTime() >= tickerSince) recentTicker.add(tid);
    for (const id of ids) {
      if (!shown.has(`${r.sid}:${id}`)) continue;
      recent.add(id);
      if (inBannerWindow) recentBanner.add(id);
    }
  }
  return { recent, recentBanner, recentTicker };
}

function trimOf(creative) {
  const n = Number(creative && creative.trimToSeconds);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The length to tell the player the ad is.
 *
 * A trimmed creative must report the TRIM, never the media's own duration: the
 * player builds its timeline and its skip button from this number, and a ten-minute
 * answer for a fifteen-second spot would hold the viewer in an ad that ended long
 * ago.
 */
function adSecondsFor(creative, campaign) {
  const trim = trimOf(creative);
  if (trim) return trim;
  return Number(creative && creative.durationSeconds) || Number(campaign && campaign.spotSeconds) || null;
}

const extinfSeconds = (seg) => parseFloat((String(seg.extinf).match(/#EXTINF:\s*([\d.]+)/i) || [])[1]) || 0;

/**
 * The creative's renditions, HIGHEST bandwidth first, each with its own
 * #EXT-X-STREAM-INF line. Empty when the creative's manifest is not a master.
 * An index into this list is what `?v=` means on the standalone spot's urls.
 */
async function adVariants(adManifestUrl) {
  const master = await fetchText(adManifestUrl);
  const variants = [];
  if (isMaster(master.text)) {
    const lines = master.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!/^#EXT-X-STREAM-INF/i.test(lines[i])) continue;
      const bw = parseInt((lines[i].match(/BANDWIDTH=(\d+)/i) || [])[1], 10) || 0;
      const uri = (lines[i + 1] || '').trim();
      if (uri && !uri.startsWith('#')) variants.push({ bw, inf: lines[i].trim(), url: new URL(uri, master.url).href });
    }
    variants.sort((a, b) => b.bw - a.bw);
  }
  return { master, variants };
}

/** `?v=` off a request: an index into adVariants(), or null for the default (highest). */
const variantParam = (req) => {
  const v = Number(req.query && req.query.v);
  return Number.isInteger(v) && v >= 0 && v < 10 ? v : null;
};

async function loadAdSegments(adManifestUrl, trimToSeconds = null, variant = null) {
  const { master, variants } = await adVariants(adManifestUrl);
  let mediaUrl = master.url;
  if (isMaster(master.text)) {
    if (!variants.length) throw new Error('no variant in creative manifest');
    // The highest rendition unless a standalone spot's player chose one (`?v=`).
    mediaUrl = (variant != null && variants[variant] ? variants[variant] : variants[0]).url;
  }

  const media = await fetchText(mediaUrl);
  const out = [];
  const lines = media.text.split(/\r?\n/);
  let pendingExtinf = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#EXTINF/i.test(line)) { pendingExtinf = line; continue; }
    if (!line || line.startsWith('#')) continue;
    if (!pendingExtinf) continue;
    out.push({ extinf: pendingExtinf, url: new URL(line, media.url).href });
    pendingExtinf = null;
  }
  if (!out.length) throw new Error('creative has no segments');

  /* Cut to the booked length, at a segment boundary.
   *
   * HLS cannot express a cut inside a segment, so the spot is the longest run of
   * whole segments that does NOT exceed what was booked — under, never over, which
   * is the same contract every other creative is held to (the attach path refuses a
   * spot longer than its slot). One segment is always kept: a booking shorter than
   * the first segment would otherwise play nothing at all, and an empty ad block
   * would splice a discontinuity into the content for no reason.
   */
  const trim = Number(trimToSeconds);
  if (!Number.isFinite(trim) || trim <= 0) return out;
  const kept = [];
  let acc = 0;
  for (const seg of out) {
    const secs = extinfSeconds(seg);
    if (kept.length && acc + secs > trim) break;
    kept.push(seg);
    acc += secs;
  }
  return kept;
}

/**
 * Splice the spot into a media playlist at `position` seconds.
 *
 * Inserted at a real segment boundary, never mid-segment: HLS cannot express a cut
 * inside a segment, and the two DISCONTINUITY tags are what tell the player the
 * timeline and encoding parameters change across the join.
 *
 * The first and last ad segments are swapped for URLs on this origin, which 302 to
 * the identical CDN object. That is the delivery measurement — two observed fetches
 * rather than a beacon the viewer's blocker would strip.
 *
 * Returns where the break actually landed, which is NOT the booked position: the cut
 * has to fall on a segment boundary, so it lands at the first boundary at or after
 * it. The player needs the real number to map its own timeline back to content time —
 * without that, every second of ad would be recorded as watch time against the video,
 * and the retention data the ad forecast is built from would be poisoned by the ads
 * it sells.
 */
/**
 * @param slot {{ slotPercent?: number, slotPosition?: number }} where the break was
 *   booked. A percentage is resolved against THIS playlist's own total duration,
 *   summed from its EXTINF tags — the manifest in hand is the only trustworthy
 *   statement of how long the video is, and it is the same playlist the break is
 *   about to be cut into. A stored duration can disagree with the media.
 */
function splice(contentText, contentBaseUrl, adSegments, slot, sid, publicBase, normalise) {
  const lines = contentText.split(/\r?\n/);
  const abs = (u) => { try { return new URL(u, contentBaseUrl).href; } catch { return u; } };

  const totalSeconds = lines.reduce((sum, l) => {
    const m = l.match(/^#EXTINF:\s*([\d.]+)/i);
    return sum + (m ? parseFloat(m[1]) || 0 : 0);
  }, 0);
  const position = slotSecondsFor(slot, totalSeconds);

  const adBlock = [];
  adBlock.push('#EXT-X-DISCONTINUITY');
  adSegments.forEach((seg, i) => {
    adBlock.push(seg.extinf);
    const first = i === 0;
    const last = i === adSegments.length - 1;
    // Single-segment spots would otherwise only ever report a start.
    /* Middle segments normally point straight at the CDN — only the first and last
     * come through us, because those are what the impression is counted from. When the
     * audio has to be re-encoded that is not enough: a spot whose middle is the
     * creative's own bytes still changes sample rate part way through, which is the
     * very thing Chrome refuses. So normalising routes all of them. */
    adBlock.push(first || last
      ? `${publicBase}/m/${sid}/${first ? 'a' : 'b'}${first && last ? 'b' : ''}`
      : (normalise ? `${publicBase}/m/${sid}/am${i}` : seg.url));
  });
  adBlock.push('#EXT-X-DISCONTINUITY');

  const out = [];
  let elapsed = 0;
  let inserted = false;
  let insertedAt = 0;
  let pendingExtinf = null;

  for (const raw of lines) {
    const line = raw.trim();

    // Pre-roll: before the first segment, after the headers.
    if (!inserted && position <= 0 && /^#EXTINF/i.test(line)) {
      out.push(...adBlock);
      inserted = true;
      insertedAt = 0;
    }
    if (/^#EXTINF/i.test(line)) {
      // A mid-roll lands at the boundary the playhead reaches at `position`.
      if (!inserted && elapsed >= position) {
        out.push(...adBlock);
        inserted = true;
        insertedAt = elapsed;
      }
      pendingExtinf = parseFloat((line.match(/#EXTINF:\s*([\d.]+)/i) || [])[1]) || 0;
      out.push(raw);
      continue;
    }
    if (line && !line.startsWith('#')) {
      out.push(abs(line));                 // segment → absolute CDN URL
      if (pendingExtinf != null) { elapsed += pendingExtinf; pendingExtinf = null; }
      continue;
    }
    if (line.startsWith('#')) {
      out.push(raw.replace(/URI="([^"]+)"/i, (full, u) => (/^https?:\/\//i.test(u) ? full : `URI="${abs(u)}"`)));
      continue;
    }
    out.push(raw);
  }

  // A video shorter than the slot it was booked against: run the spot at the end
  // rather than dropping it silently, so delivery still happens and the advertiser
  // is not quietly short-changed by a catalogue that skews short.
  if (!inserted) { out.push(...adBlock); insertedAt = elapsed; }

  const adDurationSeconds = adSegments.reduce((sum, seg) => {
    const m = seg.extinf.match(/#EXTINF:\s*([\d.]+)/i);
    return sum + (m ? parseFloat(m[1]) : 0);
  }, 0);
  return { text: out.join('\n'), adStartAt: insertedAt, adDurationSeconds };
}

/**
 * Absolutise a media playlist against its own base, without splicing anything.
 *
 * `splice()` already does this on its way past, but a playback that carries only a
 * banner never reaches splice() — and a playlist handed back with relative segment
 * paths would resolve them against THIS origin, which is not where the video is.
 */
function absolutise(text, baseUrl) {
  const abs = (u) => { try { return new URL(u, baseUrl).href; } catch { return u; } };
  return text.split(/\r?\n/).map((raw) => {
    const line = raw.trim();
    if (!line) return raw;
    if (!line.startsWith('#')) return abs(line);
    return raw.replace(/URI="([^"]+)"/i, (full, u) => (/^https?:\/\//i.test(u) ? full : `URI="${abs(u)}"`));
  }).join('\n');
}

/**
 * Point the segments a banner covers at this origin, so burned bytes can be served
 * for them. Nothing else about the playlist changes: same count, same EXTINF, same
 * order — only some URLs differ.
 *
 * 🚨 MUST run BEFORE the roll is spliced in. A banner's position is a percentage of
 * the CONTENT, and once a roll is inserted the playlist's own elapsed time includes
 * ad time — the same banner would then land seconds earlier than it was sold. Doing
 * it first also means splice()'s boundary maths is untouched, because substituting a
 * URL changes no duration.
 *
 * Returns the covered segments' ORIGINAL urls, which is what the burn reads. They are
 * stored on the session rather than encoded into the URL on purpose: a URL that named
 * its own source would let anyone hand this box an arbitrary address to fetch and
 * re-encode, which is a server-side request forgery and a CPU exhaustion in one.
 */
function applyBanner(text, session, sid, publicBase, variantKey) {
  const bookedAt = slotSecondsFor(session.banner, totalOf(text));
  const bookedSeconds = Number(session.banner.seconds) || 0;

  // Which segments the banner is painted onto. Two rules, and both matter:
  //
  //   START on the first boundary AT OR AFTER the booked position, exactly as
  //   splice() places a break. Painting from the boundary BEFORE it would show the
  //   banner earlier than the placement that was sold.
  //
  //   COVER THE FEWEST SEGMENTS that reach the booked length. The old rule covered
  //   every segment the window merely touched, which is fine on a long video with
  //   short segments and awful otherwise: on a 28s video with 8.3s segments, a
  //   3-second banner straddling a boundary took TWO of the four segments — 59% of
  //   the video — where one segment (30%) more than covers the 3 seconds sold.
  //
  // A whole segment is still the floor: the burn cannot paint half of one. So a
  // short banner on a long-segment video always over-delivers somewhat, and the
  // creator's video carries it for that long. That is the cost of being in the
  // picture rather than over it.
  const durations = [];
  text.split(/\r?\n/).forEach((l) => {
    const m = l.match(/^#EXTINF:\s*([\d.]+)/i);
    if (m) durations.push(parseFloat(m[1]) || 0);
  });
  let acc = 0;
  const starts = durations.map((d) => { const s = acc; acc += d; return s; });
  let firstIdx = starts.findIndex((st) => st >= bookedAt - 1e-6);
  // Booked past the last boundary (a late slot on a short video): use the last
  // segment rather than dropping the placement.
  if (firstIdx < 0) firstIdx = Math.max(0, durations.length - 1);
  let lastIdx = firstIdx;
  let span = durations[firstIdx] || 0;
  while (span < bookedSeconds - 1e-6 && lastIdx + 1 < durations.length) {
    lastIdx += 1;
    span += durations[lastIdx];
  }

  const covered = [];
  // Where the banner is ACTUALLY on screen. A burn paints whole segments — there is
  // no way to change half of one — so a 3-second banner inside a 6-second segment is
  // visible for the whole six. The booked figure is what was PAID for; this is what
  // a viewer sees, and it is the one the click target has to follow. Reporting the
  // booked window left the banner visible for seconds after its target had gone,
  // so a viewer clicking the ad in front of them hit plain video.
  let realStart = null;
  let realEnd = null;

  let elapsed = 0;
  let pending = null;
  let segIndex = -1;
  const out = text.split(/\r?\n/).map((raw) => {
    const line = raw.trim();
    const m = line.match(/^#EXTINF:\s*([\d.]+)/i);
    if (m) { pending = parseFloat(m[1]) || 0; return raw; }
    if (!line || line.startsWith('#')) return raw;

    segIndex += 1;
    const segStart = elapsed;
    const segEnd = elapsed + (pending || 0);
    if (pending != null) { elapsed = segEnd; pending = null; }

    // Any segment the banner window touches. A banner is not cut at a boundary the
    // way a break is: it is painted onto whichever frames it overlaps, so a window
    // that clips two segments covers both of them.
    if (segIndex >= firstIdx && segIndex <= lastIdx) {
      const i = covered.length;
      covered.push(line);
      if (realStart === null) realStart = segStart;
      realEnd = segEnd;
      return `${publicBase}/m/${sid}/s/${variantKey}/${i}`;
    }
    return raw;
  }).join('\n');

  return {
    text: out,
    covered,
    // Segment-aligned, exactly as splice() reports where the break really landed
    // rather than where it was booked.
    startAt: realStart === null ? bookedAt : realStart,
    durationSeconds: realStart === null ? 0 : realEnd - realStart,
    /* What was BOUGHT, kept separate from the span of segments it landed on.
     *
     * `durationSeconds` is how much video the run touches and is what the click target
     * and the pacing maths follow. `bookedSeconds` is how long the banner is actually
     * painted, which is shorter whenever the booking ends mid-segment. Two numbers
     * because they answer two questions, and conflating them is how a banner ends up
     * on screen for 24 seconds under a 20-second booking. */
    bookedSeconds,
  };
}

/** Total duration a media playlist declares, summed from its own EXTINF tags. */
function totalOf(text) {
  return text.split(/\r?\n/).reduce((sum, l) => {
    const m = l.match(/^#EXTINF:\s*([\d.]+)/i);
    return sum + (m ? parseFloat(m[1]) || 0 : 0);
  }, 0);
}

/**
 * Where a banner will sit in the frame: the BOX it is fitted into, plus the shape of
 * the creative that goes in it.
 *
 * The fit itself is deliberately NOT done here. `widthPct` is a percentage of the
 * frame's width and `maxHeightPct` of its height, so the box's true aspect depends on
 * the frame's — and the frame's is not known at session time, least of all across
 * variants. The player knows it exactly (videoWidth/videoHeight), so the player fits.
 *
 * That the fit matters at all is because the player puts a click target here: a
 * 1344x240 strip in a 768x108 box lands 604x108, and a target covering the whole box
 * would open an advertiser's site from 82px of frame either side with no ad in it.
 *
 * Must mirror filterGraph() in services/adBurner.js, which does the same fit in
 * pixels against a frame it can measure.
 */
function bannerPlacement(creative) {
  const iw = Number(creative && creative.imageWidth);
  const ih = Number(creative && creative.imageHeight);
  return {
    widthPct: AD_BANNER_WIDTH_PCT,
    maxHeightPct: AD_BANNER_MAX_HEIGHT_PCT,
    bottomPct: AD_BANNER_MARGIN_PCT,
    // The creative's own shape. Null when it was never probed — the player then
    // falls back to the box, which is correct but generous.
    aspect: (iw > 0 && ih > 0) ? Math.round((iw / ih) * 10000) / 10000 : null,
  };
}

function publicBaseOf(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

/* ─── the AUDIO surface: a ticker, spoken ─────────────────────────────────
 *
 * The 3speak.tv audio player asks with `surface: 'audio'`, `audioSpot: true` and
 * the embed-audio permlink. What it gets is a ticker campaign's message rendered to
 * speech (utils/adTts.js), which it plays at the booked position by pausing the
 * track, then resuming it. Nothing is spliced: the creator's file is untouched.
 *
 * It IS the ticker: the same campaigns, approval gate,
 * flight window, frequency cap (a ticker heard on audio counts against the same
 * window as one seen on a video), click route (/tc) and impression route
 * (/ticker-shown, flagged `audio: true`). The impression carries the audio's HIVE
 * permlink, so payout finds its community on chain like it does for a video.
 *
 * Narrower than the video ticker on purpose:
 *   - only owners in AD_AUDIO_TICKER_ALLOWED_OWNERS (default badadib);
 *   - the creator's own audio settings decide (utils/adEligibility.js
 *     audioAdDecision): "Ads on your audio", overridden per track by the uploader;
 *   - a video ticker plays on audio ONLY when its booking says so (`audioSpot: true`,
 *     the advertiser's switch on /advertise). Opt-in (owner, 2026-11-01): tickers booked
 *     before audio existed carry no choice and stay on video;
 *   - only a message whose speech is rendered; until then it simply is not offered.
 *
 * The AUDIO SPOT format (`audio_spot`) rides the same path with the advertiser's own
 * uploaded clip (utils/adAudioSpot.js) instead of speech, and no text: the player
 * shows the Ad label, the advertiser and the link. Same caps, click and impression. */
/** An outside episode has no creator settings: only the listener's side decides (premium = no ads). */
async function outsideEpisodeDecision(viewer) {
  const premium = await isPremiumViewer(viewer);
  if (premium === null) return { ads: false, reason: 'unknown_premium_state' };
  if (premium) return { ads: false, reason: 'premium_viewer' };
  return { ads: true, reason: null };
}

/**
 * Did this listener HEAR an audio ad (any advertiser) in the last
 * AD_AUDIO_COOLDOWN_MINUTES? Counts only spots that were played to their end (an
 * impression), so a spot skipped by changing track does not start the quiet period.
 * Signed in: their sessions on the server. Anonymous: capId, which lives as long as
 * the page, i.e. one listening session in the audio player.
 */
async function inAudioCooldown(db, capKey) {
  if (!(AD_AUDIO_COOLDOWN_MINUTES > 0) || !capKey) return false;
  const since = new Date(Date.now() - AD_AUDIO_COOLDOWN_MINUTES * 60 * 1000);
  const sids = (await db.collection(SESSIONS)
    .find({ ...capKey, surface: 'audio', startedAt: { $gte: since } }, { projection: { sid: 1 } })
    .sort({ startedAt: -1 }).limit(20).toArray()).map((r) => r.sid);
  if (!sids.length) return false;
  return !!(await db.collection(AD_IMPRESSIONS_COLLECTION).findOne({ sid: { $in: sids } }, { projection: { _id: 1 } }));
}

async function serveAudioSpot({ req, res, db, b, owner, permlink, viewer, capId, country, app, decision, episode = null, warmupTrack = false }) {
  if (!AUDIO_TICKER_ENABLED) return res.json({ ad: null, reason: 'audio_ads_off' });
  // Only a player that can play one is handed one.
  if (!(b.audioSpot === true || String(b.audioSpot) === 'true')) return res.json({ ad: null, reason: 'no_audio_spot' });
  // An outside episode has no owner to be in the trial; it runs only once the
  // trial is open to everyone (allow-list empty).
  if (episode ? AUDIO_TICKER_ALLOWED_OWNERS.length > 0 : !audioTickerAllowedOn(owner)) {
    return res.json({ ad: null, reason: 'owner_not_in_trial' });
  }
  // The creator's audio choice (account + this track) was decided in audioAdDecision.
  if (!decision.ads) return res.json({ ad: null, reason: decision.reason });
  // One audio ad per listener per AD_AUDIO_COOLDOWN_MINUTES, whichever advertiser.
  if (await inAudioCooldown(db, viewer ? { viewer } : (capId ? { capId } : null))) {
    return res.json({ ad: null, reason: 'cooldown', cooldownMinutes: AD_AUDIO_COOLDOWN_MINUTES });
  }

  // The track has to exist and be this owner's: the owner is who gets paid.
  // An outside episode was checked in /session (it exists, its feed is public).
  const track = episode ? null : await db.collection('embed-audio').findOne(
    { permlink, owner },
    { projection: { post_permlink: 1, duration: 1, mp3_duration: 1, status: 1 } },
  );
  if (!episode && (!track || (track.status && track.status !== 'published'))) return res.json({ ad: null, reason: 'no_audio' });
  const trackSeconds = episode ? episode.duration : (Number(track.duration) || Number(track.mp3_duration) || null);

  const now = new Date();
  const candidates = await db.collection(AD_CAMPAIGNS_COLLECTION).find({
    $or: [{ format: 'audio_spot' }, { format: 'video_ticker', audioSpot: true }],
    ...selfPromoFilter(owner),
    status: { $in: [STATES.SCHEDULED, STATES.RUNNING] },
    startAt: { $lte: now },
    endAt: { $gt: now },
  }).limit(50).toArray();
  if (!candidates.length) return res.json({ ad: null, reason: 'no_campaign' });

  const byCampaign = await creativesByCampaign(db, candidates);
  const refs = [...new Set(candidates.map((c) => c.advertiserRef).filter(Boolean))];
  const brands = new Map((await db.collection(ADVERTISERS_COLLECTION).find(
    { reference: { $in: refs } },
    { projection: { reference: 1, status: 1, hiveAccount: 1, projectName: 1 } },
  ).toArray()).map((d) => [d.reference, d]));

  const capKey = viewer ? { viewer } : (capId ? { capId } : null);
  const { recentTicker } = await seenCampaigns(db, capKey);
  const claimedKeys = claimedAdKeys(b);

  const eligible = candidates.filter((c) => {
    // The approval gate, failing closed exactly as on the watch surface.
    const brand = c.advertiserRef ? brands.get(c.advertiserRef) : null;
    if (!brand || brand.status !== 'approved') return false;
    if (servableReason(c, byCampaign.get(String(c._id)))) return false;
    if (recentTicker.has(String(c._id)) || claimedKeys.has(adKeyOf(c._id))) return false;
    if (c.markets && c.markets.length && country && !c.markets.includes(country)) return false;
    // Length targeting reads the track's length the way it reads a video's.
    if (c.minVideoSeconds || c.maxVideoSeconds) {
      if (!trackSeconds) return false;
      if (c.minVideoSeconds && trackSeconds < c.minVideoSeconds) return false;
      if (c.maxVideoSeconds && trackSeconds > c.maxVideoSeconds) return false;
    }
    return true;
  });
  if (!eligible.length) return res.json({ ad: null, reason: 'no_eligible_campaign' });

  // What each one would play: a ticker's rendered speech, or an audio spot's own file.
  const tickers = eligible.filter((c) => formatOf(c).key === 'video_ticker');
  const renders = await readyRendersFor(db, tickers.map((c) => ({
    creative: byCampaign.get(String(c._id)), brand: brands.get(c.advertiserRef),
  })));
  const soundOf = (c) => {
    const cr = byCampaign.get(String(c._id));
    if (formatOf(c).key === 'audio_spot') {
      return cr && cr.audioFile && ttsFilePath(cr.audioFile) && fs.existsSync(ttsFilePath(cr.audioFile))
        ? { hash: cr.audioFile.replace(/\.mp3$/, ''), file: cr.audioFile, durationSeconds: cr.durationSeconds }
        : null;
    }
    return renders.get(cr.embedId) || null;
  };
  const playable = eligible.filter((c) => soundOf(c));
  if (!playable.length) return res.json({ ad: null, reason: 'no_rendered_audio' });
  playable.sort((x, y) => (x.deliveredImpressions || 0) - (y.deliveredImpressions || 0));

  const campaign = playable[0];
  const creative = byCampaign.get(String(campaign._id));
  const render = soundOf(campaign);
  const brand = brands.get(campaign.advertiserRef);
  const seconds = Math.ceil(Number(render.durationSeconds) || 0);

  const publicBase = publicBaseOf(req);
  const sid = crypto.randomBytes(16).toString('hex');
  await db.collection(SESSIONS).insertOne({
    sid,
    surface: 'audio',
    adFirstFetchAt: null,
    // No roll and no banner: every reader already copes with both being absent.
    campaignId: null,
    creativeId: null,
    adManifestUrl: null,
    contentManifestUrl: null,
    slotPercent: null,
    slotPosition: null,
    banner: null,
    // `seconds` is the length of the SPEECH, not the booking: the impression claim
    // is timed against what the listener actually has to sit through.
    ticker: {
      campaignId: campaign._id,
      creativeId: creative._id,
      slotPercent: campaign.slotPercent ?? null,
      seconds,
      clickUrl: creative.clickUrl || null,
      tts: render.hash,
    },
    // No owner for an outside episode or a warm-up track: nobody is credited the
    // creator share, it stays with the platform.
    owner: (episode || warmupTrack) ? null : owner,
    // The Hive post, which is what payout resolves the community from.
    permlink: (episode || warmupTrack) ? null : (track.post_permlink || permlink),
    audioPermlink: episode ? null : permlink,
    ...(episode ? { podcastEpisode: episode.id, podcastFeed: episode.feedId } : {}),
    ...(warmupTrack ? { warmupOwner: owner } : {}),
    viewer,
    capId,
    country,
    clickUrl: null,
    startedAt: new Date(),
    app,
    expiresAt: new Date(Date.now() + AD_SESSION_TTL_MINUTES * 60 * 1000),
  });

  res.set('Cache-Control', 'no-store');
  return res.json({
    ad: null,
    audioAd: {
      audioUrl: `${publicBase}/m/tts/${render.file}`,
      durationSeconds: Number(render.durationSeconds) || seconds,
      positionPercent: campaign.slotPercent ?? 0,
      // Shown in the player while it plays: the spoken words, written down. An audio
      // spot has none; the player then shows the advertiser and the link only.
      message: creative.message || '',
      // No text (an audio spot): the advertiser line holds still rather than crawling.
      style: creative.style === 'hold' || !creative.message ? 'hold' : 'crawl',
      account: (brand && brand.hiveAccount) || null,
      productName: (brand && brand.projectName) || campaign.projectName || null,
      clickUrl: creative.clickUrl ? `${publicBase}/m/${sid}/tc` : null,
      shownUrl: `${publicBase}/m/${sid}/ticker-shown`,
      adKey: adKeyOf(campaign._id),
      capMinutes: AD_TICKER_FREQUENCY_CAP_MINUTES,
      label: AD_BANNER_LABEL || 'Ad',
    },
    reason: null,
  });
}

/* ─── POST /m/session ─────────────────────────────────────────────────── */
router.post('/session', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    if (ADS_STAGE === 'off') return res.status(404).json({ error: 'Not found' });
    // Before any database work: a script in a loop should cost us a Map lookup, not
    // a candidate query. Answers 'no ad' rather than an error — a rate-limited
    // viewer must still get their video.
    if (overRateLimit(callerIp(req))) return res.json({ ad: null, reason: 'rate_limited' });
    // Hosting ranges (clouds, VPS, datacenter VPNs): no real viewer browses from
    // one, a script does. Same offline list as ButrAuth's signup gate; fails open.
    if (isDatacenterIp(callerIp(req))) return res.json({ ad: null, reason: 'datacenter' });
    // Crawlers that render watch pages run the player too. Handing them an ad records
    // an "impression" nobody saw, which dilutes every real creator's share and tells
    // the advertiser it was delivered. Only agents that say they are automated.
    if (isCrawlerUa(req.get('user-agent'))) return res.json({ ad: null, reason: 'crawler' });
    await ensureSessionIndexes();

    const b = req.body || {};
    const owner = str(b.owner, 32).toLowerCase();
    let permlink = str(b.permlink, 64);
    const viewer = str(b.viewer, 32).toLowerCase() || null;
    // Frequency capping for viewers we cannot name. The client generates this per
    // PAGE LOAD and holds it in memory only — never localStorage, never a cookie —
    // so it dies with the tab and no cross-visit profile can form. That is the same
    // property preview-player's watch tracking is built around, and it is worth
    // keeping: a durable anonymous id would be a viewing profile in all but name.
    const capId = /^[a-f0-9]{16,64}$/.test(str(b.capId, 64)) ? str(b.capId, 64) : null;
    const country = str(b.country, 2).toUpperCase() || null;
    const contentManifestUrl = str(b.manifestUrl, 2048);
    // Which surface is asking. 'watch' is the default and the only one that stitches;
    // 'shorts' is answered by its own branch below and never reaches the splicer.
    // Does the client want the banner drawn in the page rather than burned in? Asked
    // by the client because it is the only thing that knows what it can do; see
    // bannerMode below.
    const askedBannerOverlay = b.bannerOverlay === true || String(b.bannerOverlay) === 'true';
    // Can this client DRAW a ticker? Only a page that can is ever handed one, so a
    // player without the overlay never takes a placement it would silently drop.
    const wantsTicker = b.ticker === true || String(b.ticker) === 'true';
    // Can this client play a roll BEFORE a live stream? Same idea as `ticker`: a
    // live page that cannot play one is never handed one (live surface only).
    const wantsPreroll = b.preroll === true || String(b.preroll) === 'true';
    const rawSurface = str(b.surface, 16);
    const surface = rawSurface === 'shorts' ? 'shorts'
      : (rawSurface === 'upload' ? 'upload' : (rawSurface === 'live' ? 'live'
        : (rawSurface === 'audio' ? 'audio' : 'watch')));
    /* ── LIVE STREAMS ──────────────────────────────────────────────────────────
     * `owner` is the host, `permlink` the room name (also the permlink of the
     * stream's Hive post when it was announced). It runs the WATCH surface's rules
     * end to end (approval gate, premium / own-video / creator opt-out, cooldown,
     * frequency caps, one ad per address per stream per day), with three changes:
     *   - nothing can be spliced or burned into a WebRTC stream, so the banner is
     *     always page-drawn and a roll only ever plays as a PRE-ROLL, on its own
     *     playlist (/m/:sid/short.m3u8) before the page starts the stream. Only for
     *     a page that asked (`preroll`), and only a roll booked at a slot listed in
     *     AD_LIVE_ROLL_SLOT_PERCENTS (0 and 50: mid-roll buyers reach streams too);
     *   - no content manifest and no stored duration: the stream is treated as a
     *     video of AD_LIVE_ASSUMED_SECONDS, for length targeting here and for the
     *     page's placement maths (positionPercent of that length);
     *   - the session is tagged 'live', and so are its impressions. */
    if (surface === 'live' && !AD_LIVE_ENABLED) return res.json({ ad: null, reason: 'live_ads_off' });
    /* 🚨 The room must really be a live stream by the host named (utils/liveRoom.js),
     * asked of the streaming server. A live ad pays its host as a streamer, so without
     * this anyone could invent a room, name themselves host, and draw on real
     * advertisers' money. Fails closed: no answer, no ad. */
    if (surface === 'live' && !(await liveRoom(owner, permlink))) return res.json({ ad: null, reason: 'not_live' });
    let bannerOverlay = surface === 'live' ? true : askedBannerOverlay;
    /* WHICH APPLICATION is playing this, as opposed to `surface`, which is which
     * kind of slot within it. Carried onto the impression so delivery can be read
     * per app.
     *
     * ⚠️ NULL WHEN NOT SENT, and null is not a synonym for '3speak'. Our own site
     * and the embed do not send it today, so a null means "one of ours, unsplit",
     * which is exactly the discriminator needed while the only caller that DOES
     * send it is a partner. Defaulting it to '3speak' instead would quietly relabel
     * every embed impression as coming from the site.
     *
     * Sanitised to the same shape as the player's own source field so the two are
     * comparable when reporting across collections. */
    const app = str(b.app, 20).toLowerCase().replace(/[^a-z0-9-]/g, '') || null;
    /* The pre-upload gate has no video behind it. It runs before anything is posted, so
     * there is no owner and no permlink to validate, and demanding them would reject
     * every honest request from the surface. */
    /* An outside podcast episode that is really 3Speak audio (utils/linkedAudio.js):
     * the player asks with `postPermlink`, the HIVE permlink from the episode's
     * link. It becomes the track's own embed-audio permlink here, before anything
     * reads it, so the creator's audio settings, the track check in serveAudioSpot,
     * the impression and the payout all treat the episode like the same audio
     * played from 3Speak. No audio behind the post = no ad. */
    if (surface === 'audio' && !permlink && b.postPermlink !== undefined) {
      if (!ID_RE.test(owner) || !ID_RE.test(str(b.postPermlink, 255))) {
        return res.status(400).json({ error: 'Invalid owner/postPermlink' });
      }
      const linked = await linkedAudioPermlink(getDb(), owner, b.postPermlink);
      if (!linked) return res.json({ ad: null, reason: 'no_audio' });
      permlink = linked;
    }
    /* An outside podcast episode with NO 3Speak creator behind it (owner, 2026-11-03):
     * it carries ads too, and the creator's share of those goes to the platform. That
     * needs nothing in the payout: an impression without an owner counts in the
     * creator pool's per-impression rate but credits nobody (adPayouts.js skips it),
     * so its share stays with the platform. The episode has to exist and its feed be
     * public: a private feed is paid or password-protected, no ads in it. */
    let episode = null;
    if (surface === 'audio' && !owner && b.episodeId !== undefined) {
      if (!AD_AUDIO_EXTERNAL_ENABLED) return res.json({ ad: null, reason: 'external_audio_ads_off' });
      const episodeId = str(b.episodeId, 64);
      if (!EPISODE_RE.test(episodeId)) return res.status(400).json({ error: 'Invalid episodeId' });
      const ep = await getDb().collection('podcast_episodes').findOne(
        { _id: episodeId }, { projection: { feed_id: 1, duration: 1 } },
      );
      if (!ep) return res.json({ ad: null, reason: 'no_audio' });
      const feedHex = String(ep.feed_id || episodeId.slice(0, 24));
      const feed = ObjectId.isValid(feedHex)
        ? await getDb().collection('podcast_feeds').findOne({ _id: new ObjectId(feedHex) }, { projection: { private: 1 } })
        : null;
      if (!feed || feed.private) return res.json({ ad: null, reason: 'private_feed' });
      episode = { id: episodeId, feedId: feedHex, duration: Number(ep.duration) || null };
    }
    if (surface !== 'upload' && !episode && (!ID_RE.test(owner) || !ID_RE.test(permlink))) {
      return res.status(400).json({ error: 'Invalid owner/permlink' });
    }
    /* A warm-up account's own audio (utils/warmupAudio.js): its owner is a handle
     * with no Hive account, so there is nobody the payout could send a creator
     * share to (and its Hive post does not exist yet). It carries ads like an
     * outside-only episode: no owner on the impression, the creator share stays
     * with the platform, and no creator settings to ask. */
    const warmupTrack = surface === 'audio' && !episode && owner
      && (await warmupAudio()).owners.includes(owner);
    // A shorts spot is its own item in the feed, and the pre-upload gate runs before
    // any video exists at all, so neither has a content manifest to splice into and
    // neither is asked for one.
    if (surface === 'watch' && !/^https:\/\//i.test(contentManifestUrl)) {
      return res.status(400).json({ error: 'manifestUrl must be an https URL' });
    }
    /* The video must exist (utils/adVideoExists.js): owner and permlink come from the
     * request, and an impression pays whoever `owner` names. Unknown (the chain could
     * not be asked) serves as before; settlement checks the chain again before paying. */
    if ((surface === 'watch' || surface === 'shorts') && (await videoExists(owner, permlink)) === false) {
      return res.json({ ad: null, reason: 'unknown_video' });
    }
    /* One ad per address per video per day (see repeatKeyOf). Not the upload gate:
     * it has no video yet and its own per-account cap. A response that places
     * anything (roll, banner or shorts spot) carries its session's `/m/<sid>` urls;
     * the key is parked under that sid and only becomes a "seen" once the ad is
     * actually delivered (repeatPlayed, from recordDelivery). Wrapping res.json
     * covers every one of the many return paths below without touching them. */
    if (surface !== 'upload' && !ipCapExempt(owner)) {
      const repeatKey = episode ? repeatKeyOf(callerIp(req), 'podcast', episode.id) : repeatKeyOf(callerIp(req), owner, permlink);
      if (await seenRepeat(repeatKey)) return res.json({ ad: null, reason: 'repeat_viewer' });
      if (await isOwnerConnection(callerIp(req), owner)) return res.json({ ad: null, reason: 'own_video' });
      const sendJson = res.json.bind(res);
      res.json = (body) => {
        const m = body ? /\/m\/([0-9a-f]{32})[./]/.exec(JSON.stringify(body)) : null;
        if (m) parkRepeat(m[1], repeatKey);
        return sendJson(body);
      };
    }
    /* ── THE PRE-UPLOAD GATE ───────────────────────────────────────────────────
     *
     * A spot a creator watches before they may post. Like shorts, nothing is stitched:
     * the spot IS the item, so this returns before the splicer.
     *
     * 🚨 IT STANDS BETWEEN SOMEBODY AND THEIR OWN UPLOAD. Every other surface interrupts
     * consumption; this one interrupts work. So it fails OPEN in every direction: no
     * campaign, no creative, an unreadable premium state, a database that will not
     * answer — all of them return `ad: null` and the upload proceeds. The client is
     * built to match: no ad means post immediately.
     *
     * THE UPLOADER IS THE CREATOR. They are the one giving up their attention, on their
     * own upload, so the creator share of this impression is theirs — the same deal a
     * creator gets when their video carries a roll, applied to the one surface where the
     * creator and the viewer are the same person.
     *
     * ⚠️ That does make the gate farmable in a way the other surfaces are not: opening
     * the studio and watching the spot earns without ever posting. The frequency cap is
     * what bounds it — one impression per campaign per account per
     * AD_FREQUENCY_CAP_MINUTES — so it is worth roughly two impressions an hour, not an
     * income. If that stops being true, the honest fix is to complete the impression on
     * the POST rather than on the watch.
     */
    if (surface === 'upload') {
      const uploader = viewer;
      if (!uploader) return res.json({ ad: null, reason: 'no_uploader' });
      /* 🚨 GUARDED ON `.length`, exactly as the owner allowlist is in adEligibility.
       *
       * Without that guard these two lists meant OPPOSITE things when empty: an empty
       * ADS_ALLOWED_OWNERS opens serving to every creator, while an empty list here hit
       * `[].includes(...)` and refused everybody, silently turning the pre-upload spot
       * off for the whole platform. One reads as "no restriction", the other as "nobody
       * allowed", from the same empty value — so opening the gates the obvious way shut
       * this format down instead, while it stayed on sale at a public rate.
       *
       * Empty now means what it means everywhere else: no restriction. */
      if (AD_GATE_ALLOWED_UPLOADERS.length && !AD_GATE_ALLOWED_UPLOADERS.includes(uploader)) {
        return res.json({ ad: null, reason: 'uploader_not_in_trial' });
      }
      // Pro subscribers are never gated. Read through the same helper the watch surface
      // uses so "premium" means one thing across the system, and an unreadable answer
      // withholds the ad rather than risking one in front of a subscriber.
      const premium = await isPremiumViewer(uploader);
      if (premium === null) return res.json({ ad: null, reason: 'unknown_premium_state' });
      if (premium) return res.json({ ad: null, reason: 'premium_viewer', premium: true });

      const dbG = getDb();
      const nowG = new Date();
      const candsG = await dbG.collection(AD_CAMPAIGNS_COLLECTION).find({
        format: 'upload_gate',
        // Never here, whatever the beta list says: this surface interrupts somebody's
        // work, and a creator's self-promotion is not what it exists to show.
        selfPromo: { $ne: true },
        status: { $in: [STATES.SCHEDULED, STATES.RUNNING] },
        startAt: { $lte: nowG },
        endAt: { $gt: nowG },
      }).limit(50).toArray();
      if (!candsG.length) return res.json({ ad: null, reason: 'no_campaign' });

      const byCG = await creativesByCampaign(dbG, candsG);

      // Same approval gate as everywhere else, and it fails closed for the same reason:
      // anyone can fill in the form and be reviewed afterwards.
      const refsG = [...new Set(candsG.map((x) => x.advertiserRef).filter(Boolean))];
      const okG = new Set((await dbG.collection(ADVERTISERS_COLLECTION)
        .find({ reference: { $in: refsG }, status: 'approved' }, { projection: { reference: 1 } })
        .toArray()).map((a) => a.reference));

      /* The cap counts spots they ACTUALLY WATCHED, not requests we answered.
       *
       * 🚨 Counting sessions here left the gate wide open. A gate impression is only
       * written when the upload lands (see /:sid/posted), but a session row is written
       * the moment the studio asks — so opening the studio, going back, and opening it
       * again inside the window burned the cap on a spot nobody watched and served
       * `no_eligible_campaign` the second time. The client fails open by design, so the
       * second attempt posted with no ad at all. Reload twice and the gate was gone.
       *
       * Impressions are the honest unit: one completed spot per campaign per account per
       * window, and an abandoned studio visit costs the creator nothing and re-serves. */
      const sinceG = new Date(Date.now() - AD_FREQUENCY_CAP_MINUTES * 60 * 1000);
      const seenG = new Set((await dbG.collection(AD_IMPRESSIONS_COLLECTION)
        .find({ owner: uploader, completed: true, completedAt: { $gte: sinceG } }, { projection: { campaignId: 1 } })
        .toArray()).map((r) => String(r.campaignId)));

      const fitG = candsG.filter((x) => x.advertiserRef && okG.has(x.advertiserRef)
        && byCG.has(String(x._id)) && !seenG.has(String(x._id)));
      if (!fitG.length) return res.json({ ad: null, reason: 'no_eligible_campaign' });

      // Least-delivered first, the same fair split of scarce inventory as the watch side.
      fitG.sort((a, b2) => (a.deliveredImpressions || 0) - (b2.deliveredImpressions || 0));
      const pickG = fitG[0];
      const pickCrG = byCG.get(String(pickG._id));

      const brandG = await dbG.collection(ADVERTISERS_COLLECTION).findOne({ reference: pickG.advertiserRef });
      const siteG = brandG && /^https?:\/\//i.test(String(brandG.website || '')) ? String(brandG.website) : null;

      const sidG = crypto.randomBytes(16).toString('hex');
      const baseG = publicBaseOf(req);
      await dbG.collection(SESSIONS).insertOne({
        sid: sidG,
        surface: 'upload',
        campaignId: pickG._id,
        creativeId: pickCrG._id,
        adManifestUrl: creativeManifestUrl(pickCrG),
        adTrimSeconds: trimOf(pickCrG),
        contentManifestUrl: null,
        adFirstFetchAt: null,
        // Set when the viewer closes the banner; from then on segments serve unburned.
        bannerDismissedAt: null,
        slotPercent: null,
        slotPosition: null,
        banner: null,
        // The uploader earns from their own gate — see the note above.
        owner: uploader,
        permlink: null,
        viewer: uploader,
        capId,
        country,
        clickUrl: siteG,
        adDurationSeconds: adSecondsFor(pickCrG, pickG),
        startedAt: new Date(),
        app,
        expiresAt: new Date(Date.now() + AD_SESSION_TTL_MINUTES * 60 * 1000),
      });

      return res.json({
        ad: null,
        uploadAd: {
          manifestUrl: `${baseG}/m/${sidG}/short.m3u8`,
          durationSeconds: adSecondsFor(pickCrG, pickG),
          label: 'Sponsored',
          adKey: adKeyOf(pickG._id),
          advertiser: brandG ? brandG.projectName : null,
          brand: brandG ? {
            account: brandG.hiveAccount || null,
            productName: brandG.projectName || null,
            logoUrl: brandG.logoUrl || null,
            slogan: brandG.slogan || null,
            clickUrl: siteG ? `${baseG}/m/${sidG}/c` : null,
          } : null,
        },
        reason: null,
      });
    }


    // Premium viewers and opted-out creators, decided in one place. Audio has its
    // own creator settings ("Ads on your audio" and the uploader's per-track switch).
    const decision = (episode || warmupTrack)
      ? await outsideEpisodeDecision(viewer)
      : surface === 'audio'
        ? await audioAdDecision({ viewer, owner, permlink })
        : await adDecision({ viewer, owner, permlink });
    if (!decision.ads) {
      // `premium` is echoed so the player can flag the watch session accordingly.
      // The inventory forecast excludes premium sessions, and it can only do that
      // if something marks them — this is the cheapest place to learn it, since the
      // answer has just been computed anyway.
      return res.json({ ad: null, reason: decision.reason, premium: decision.reason === 'premium_viewer' });
    }

    // ── THE SHORTS SURFACE ────────────────────────────────────────────────────
    // A full-screen vertical spot BETWEEN shorts, not inside one. Nothing is
    // stitched, nothing is burned: the ad is its own item in the feed and simply
    // plays, which is why this returns before any of the splicing below.
    //
    // ⚠️ Its pacing is counted in SHORTS WATCHED, not minutes, and it deliberately
    // does NOT consult the time-based cooldown — which is why that check sits BELOW
    // this branch rather than above it. Someone swiping the feed clears ten
    // shorts well inside ten minutes, so a minutes rule would either silence the
    // surface entirely or fire constantly depending on how fast they swipe. The two
    // surfaces keep their own cadence and do not block each other.
    if (surface === 'shorts') {
      // A shorts spot is a roll, and this creator takes overlays only.
      if (decision.rolls === false) return res.json({ ad: null, reason: decision.rollsReason });
      const watched = Math.max(0, parseInt(b.shortsWatched, 10) || 0);
      if (watched < AD_SHORTS_EVERY_N) {
        return res.json({ ad: null, reason: 'shorts_cadence', everyN: AD_SHORTS_EVERY_N, shortsWatched: watched });
      }

      const db2 = getDb();
      const now2 = new Date();
      const cands = await db2.collection(AD_CAMPAIGNS_COLLECTION).find({
        format: 'shorts_roll',
        ...selfPromoFilter(owner),
        status: { $in: [STATES.SCHEDULED, STATES.RUNNING] },
        startAt: { $lte: now2 },
        endAt: { $gt: now2 },
      }).limit(50).toArray();
      if (!cands.length) return res.json({ ad: null, reason: 'no_campaign', everyN: AD_SHORTS_EVERY_N });

      const byC = await creativesByCampaign(db2, cands);

      // Same approval gate as the watch surface, and it fails closed for the same
      // reason: anyone can fill in the whole form now and be reviewed afterwards.
      const refs2 = [...new Set(cands.map((c) => c.advertiserRef).filter(Boolean))];
      const ok2 = new Set((await db2.collection(ADVERTISERS_COLLECTION)
        .find({ reference: { $in: refs2 }, status: 'approved' }, { projection: { reference: 1 } })
        .toArray()).map((a) => a.reference));

      // AD_SHORTS_IGNORE_REPEAT_CAP drops both exclusions together, on purpose: they
      // are two halves of one rule (the server's record for a named viewer, the
      // client's report for everyone else), and honouring one while ignoring the
      // other would cap signed-in viewers only — which is the confusing half-state
      // rather than the switch anybody wanted.
      let recent2 = new Set();
      const capKey2 = viewer ? { viewer } : (capId ? { capId } : null);
      if (capKey2 && !AD_SHORTS_IGNORE_REPEAT_CAP) {
        // Only rolls that actually played count; see seenCampaigns().
        ({ recent: recent2 } = await seenCampaigns(db2, capKey2, { withBanner: false }));
      }
      const claimedKeys2 = AD_SHORTS_IGNORE_REPEAT_CAP ? new Set() : claimedAdKeys(b);

      const fit = cands.filter((c) => {
        if (!c.advertiserRef || !ok2.has(c.advertiserRef)) return false;
        const cr = byC.get(String(c._id));
        if (servableReason(c, cr)) return false;
        if (recent2.has(String(c._id)) || claimedKeys2.has(adKeyOf(c._id))) return false;
        if (c.markets && c.markets.length && country && !c.markets.includes(country)) return false;
        return true;
      }).sort((x, y) => (x.deliveredImpressions || 0) - (y.deliveredImpressions || 0));
      if (!fit.length) return res.json({ ad: null, reason: 'no_eligible_campaign', everyN: AD_SHORTS_EVERY_N });

      const pickC = fit[0];
      const pickCr = byC.get(String(pickC._id));
      const brandDoc2 = await db2.collection(ADVERTISERS_COLLECTION).findOne(
        { reference: pickC.advertiserRef },
        { projection: { hiveAccount: 1, projectName: 1, logoUrl: 1, slogan: 1, website: 1 } },
      );
      const site2 = brandDoc2 && /^https?:\/\//i.test(String(brandDoc2.website || '')) ? String(brandDoc2.website) : null;

      const sid2 = crypto.randomBytes(16).toString('hex');
      const base2 = publicBaseOf(req);
      await db2.collection(SESSIONS).insertOne({
        sid: sid2,
        surface: 'shorts',
        campaignId: pickC._id,
        creativeId: pickCr._id,
        adManifestUrl: creativeManifestUrl(pickCr),
        adTrimSeconds: trimOf(pickCr),
        // No content to stitch into — the spot IS the item. Kept null rather than
        // omitted so every reader downstream sees the shape it already handles.
        contentManifestUrl: null,
        adFirstFetchAt: null,
        slotPercent: null,
        slotPosition: null,
        banner: null,
        // WHOSE short the viewer just finished. They are the reason the viewer was
        // there for the slot, so they are who the creator half is owed to.
        owner,
        permlink,
        viewer,
        capId,
        country,
        clickUrl: site2,
        adDurationSeconds: adSecondsFor(pickCr, pickC),
        startedAt: new Date(),
        app,
        expiresAt: new Date(Date.now() + AD_SESSION_TTL_MINUTES * 60 * 1000),
      });

      return res.json({
        ad: null,
        shortsAd: {
          manifestUrl: `${base2}/m/${sid2}/short.m3u8`,
          durationSeconds: adSecondsFor(pickCr, pickC),
          label: 'Sponsored',
          adKey: adKeyOf(pickC._id),
          advertiser: brandDoc2 ? brandDoc2.projectName : null,
          brand: brandDoc2 ? {
            account: brandDoc2.hiveAccount || null,
            productName: brandDoc2.projectName || null,
            logoUrl: brandDoc2.logoUrl || null,
            slogan: brandDoc2.slogan || null,
            clickUrl: site2 ? `${base2}/m/${sid2}/c` : null,
          } : null,
        },
        everyN: AD_SHORTS_EVERY_N,
        reason: null,
      });
    }

    const db = getDb();
    const now = new Date();

    // The quiet period after this viewer's last ad, whichever advertiser it was for.
    //
    // 🚨 Deliberately BELOW the shorts and upload-gate branches, not above them. It
    // used to run before both, which silently contradicted the comment on the shorts
    // branch: a viewer who had just been served a pre-roll was refused a shorts spot
    // on the very minutes rule that surface is documented to ignore, and the two
    // surfaces did block each other after all. Inert while AD_COOLDOWN_MINUTES is 0,
    // so it never showed up in delivery — the day anyone set a cooldown, the watch
    // surface would have muted the shorts feed for every viewer.
    if (await inCooldown(db, { viewer, lastAdAt: b.lastAdAt })) {
      return res.json({ ad: null, reason: 'cooldown', cooldownMinutes: AD_COOLDOWN_MINUTES });
    }

    // The audio player's spoken ticker. Its own branch: nothing to splice, no banner.
    if (surface === 'audio') {
      return await serveAudioSpot({ req, res, db, b, owner, permlink, viewer, capId, country, app, decision, episode, warmupTrack });
    }

    // How long THIS video is, for campaigns that target video length. Looked up
    // rather than taken from the request: the client could otherwise claim any
    // duration and place itself inside a window the advertiser paid to exclude.
    // `{ permlink, owner }` is a unique index, so this is a point read.
    // Legacy uploads (the old uploader, HiveSuite) have no embed-video row at all,
    // only one in `videos`, which carries the duration too. Without this fallback
    // every length-targeted campaign skipped them as "unknown length".
    const video = surface === 'live' ? null : (
      await db.collection('embed-video')
        .findOne({ permlink, owner }, { projection: { duration: 1, short: 1, ...ROTATION_FIELDS } })
      || await db.collection('videos')
        .findOne({ permlink, owner }, { projection: { duration: 1, ...ROTATION_FIELDS } }));
    // The players turn this video's picture (utils/videoRotation.js), and a banner
    // burned into it would turn along and stand on its side. Drawn in the page, it
    // stays upright. A roll needs nothing here: the players stop turning for it.
    if (rotationOf(video)) bannerOverlay = true;
    // A live stream has no stored length; it is placed and targeted as a video of
    // AD_LIVE_ASSUMED_SECONDS (see the live note at the top of this handler).
    const videoSeconds = surface === 'live' ? AD_LIVE_ASSUMED_SECONDS : (Number(video && video.duration) || null);

    // 🚨 NO WATCH-SURFACE ADS ON A SHORT, whatever its length.
    //
    // Short.jsx has said so since ads existed: the only slot that fits inside a short
    // is a pre-roll, and putting a 15-second spot in front of a 12-second short
    // delivers an impression to someone who never wanted the content. That is the
    // whole reason `shorts_roll` exists as its own format, played BETWEEN shorts.
    //
    // The shorts FEED honoured it by simply never asking. But a short opened through
    // the embed player or a watch page asks like anything else, and nothing here
    // checked — so a roll spliced straight into it. Length is not the test and never
    // was: these are 61-68s shorts, comfortably past any duration threshold, and one
    // row in the wild is flagged short at seven hours. The FLAG is the answer.
    if (video && video.short === true) {
      return res.json({ ad: null, reason: 'short_video' });
    }

    const candidates = await db.collection(AD_CAMPAIGNS_COLLECTION).find({
      ...selfPromoFilter(owner),
      status: { $in: [STATES.SCHEDULED, STATES.RUNNING] },
      startAt: { $lte: now },
      endAt: { $gt: now },
    }).limit(50).toArray();
    if (!candidates.length) return res.json({ ad: null, reason: 'no_campaign' });

    const byCampaign = await creativesByCampaign(db, candidates);

    // Frequency cap: the same viewer must not be shown the same spot again inside
    // the window. Without it a binge session carries one advertiser a dozen times
    // and burns the audience they paid for.
    // Two windows, one query. A banner is cheaper to sit through than a roll — it
    // shares the picture for a few seconds and never takes the viewer's time — so the
    // window that stops a roll burning an audience is longer than a banner needs.
    // Only ads that were actually delivered count; see seenCampaigns().
    const capKey = viewer ? { viewer } : (capId ? { capId } : null);
    const { recent, recentBanner, recentTicker } = await seenCampaigns(db, capKey);

    // A forged list can only cost a client ads, never earn it any, so it is trusted
    // exactly as far as it can do harm — which is not at all.
    const claimedKeys = claimedAdKeys(b);

    // 🚨 THE APPROVAL GATE. It used to sit at booking time — a campaign could only be
    // created by an already-approved advertiser, so serving never had to ask. Now that
    // anyone can fill the whole form in one go and be reviewed afterwards, the gate has
    // to be HERE instead: an unapproved advertiser who booked and paid would otherwise
    // start serving the moment their payment cleared, with no human having looked at
    // them. One batched lookup over the candidates, before anything is chosen.
    const candidateRefs = [...new Set(candidates.map((c) => c.advertiserRef).filter(Boolean))];
    const approvedRefs = new Set(
      (await db.collection(ADVERTISERS_COLLECTION)
        .find({ reference: { $in: candidateRefs }, status: 'approved' }, { projection: { reference: 1 } })
        .toArray()).map((a) => a.reference),
    );

    const eligible = candidates.filter((c) => {
      // Fail CLOSED: a campaign whose advertiser we cannot confirm as approved does
      // not serve. Missing advertiserRef included — there is no such thing as an
      // ownerless booking that is safe to run.
      if (!c.advertiserRef || !approvedRefs.has(c.advertiserRef)) return false;
      const creative = byCampaign.get(String(c._id));
      if (servableReason(c, creative)) return false;
      // The creator (or this video) takes banners and tickers but no rolls.
      if (decision.rolls === false && formatOf(c).key === 'video_roll') return false;
      // Live: a roll only as the pre-roll (see the live note at the top), for a
      // page that can play one, booked at one of the allowed slots.
      if (surface === 'live' && formatOf(c).key === 'video_roll'
        && !(wantsPreroll && liveRollSlotAllowed(c))) return false;
      // Live: no banners. A stream gets its opening roll and the ticker only (owner,
      // 2026-10-21); a banner over a live picture covers what is happening now.
      if (surface === 'live' && formatOf(c).key === 'video_banner') return false;
      // A format only a page can draw goes only to a page that asked for it, and a
      // ticker only onto content its beta list allows.
      if (formatOf(c).overlayOnly && (!wantsTicker || !tickerAllowedOn(owner))) return false;
      // The audio spot is only ever heard (serveAudioSpot), never on a video.
      if (formatOf(c).surface === 'audio') return false;
      // Each format against its own window.
      const key = formatOf(c).key;
      const cap = key === 'video_ticker' ? recentTicker : (key === 'video_banner' ? recentBanner : recent);
      if (cap.has(String(c._id)) || claimedKeys.has(adKeyOf(c._id))) return false;
      if (c.markets && c.markets.length && country && !c.markets.includes(country)) return false;

      // Video-length targeting. A campaign that asked for a window does NOT serve
      // on a video whose length we could not establish: paying for a placement you
      // explicitly excluded is worse than missing an impression, and an unknown
      // duration is not evidence of a match. Campaigns with no window are
      // unaffected either way.
      if (c.minVideoSeconds || c.maxVideoSeconds) {
        if (!videoSeconds) return false;
        if (c.minVideoSeconds && videoSeconds < c.minVideoSeconds) return false;
        if (c.maxVideoSeconds && videoSeconds > c.maxVideoSeconds) return false;
      }
      return true;
    });
    if (!eligible.length) return res.json({ ad: null, reason: 'no_eligible_campaign' });

    // Least-delivered first. With flat tenancy every booked campaign is owed the
    // same run, so evening out delivery is the fair split of scarce inventory —
    // an auction would be the wrong instinct here, there is nothing to bid on.
    eligible.sort((a, b2) => (a.deliveredImpressions || 0) - (b2.deliveredImpressions || 0));

    // One placement per FORMAT, not one per playback. A roll and a banner are
    // different surfaces that do not compete for the same moment, so a playback can
    // carry both — from different advertisers — without the viewer ever seeing two
    // ads at once. They are picked independently so a banner is never displaced by a
    // roll that happened to sort first.
    const pickFor = (key) => eligible.find((c) => formatOf(c).key === key) || null;
    /* A stream shows ONE roll, before it starts, so on live the earliest booked
     * position wins: a buyer of the 0% slot bought the pre-roll and comes before one
     * whose 75% slot is playing there as a bonus. Least-delivered still decides among
     * rolls booked at the same position (the sort is stable). */
    const liveSlotOf = (c) => {
      const pct = Number(c.slotPercent);
      if (c.slotPercent != null && Number.isFinite(pct)) return pct;
      return (Number(c.slotPosition) || 0) === 0 ? 0 : 100;
    };
    const campaign = surface === 'live'
      ? (eligible.filter((c) => formatOf(c).key === 'video_roll')
        .sort((a, b2) => liveSlotOf(a) - liveSlotOf(b2))[0] || null)
      : pickFor('video_roll');
    const bannerCampaign = pickFor('video_banner');
    const tickerCampaign = pickFor('video_ticker');
    if (!campaign && !bannerCampaign && !tickerCampaign) return res.json({ ad: null, reason: 'no_eligible_campaign' });

    const creative = campaign ? byCampaign.get(String(campaign._id)) : null;
    const bannerCreative = bannerCampaign ? byCampaign.get(String(bannerCampaign._id)) : null;
    const tickerCreative = tickerCampaign ? byCampaign.get(String(tickerCampaign._id)) : null;

    // Who each ad is from, for the disclosure. Read from the product rather than
    // copied onto the campaign at booking, so updating a logo fixes every booking at
    // once. `reference` is a unique index, so these are point reads, and only for
    // placements that were actually chosen.
    const refs = [campaign?.advertiserRef, bannerCampaign?.advertiserRef, tickerCampaign?.advertiserRef].filter(Boolean);
    const brands = new Map(
      (await db.collection(ADVERTISERS_COLLECTION).find(
        { reference: { $in: refs } },
        { projection: { reference: 1, hiveAccount: 1, projectName: 1, logoUrl: 1, slogan: 1, website: 1 } },
      ).toArray()).map((d) => [d.reference, d]),
    );
    const brandDoc = campaign ? brands.get(campaign.advertiserRef) : null;
    const bannerBrand = bannerCampaign ? brands.get(bannerCampaign.advertiserRef) : null;
    const tickerBrand = tickerCampaign ? brands.get(tickerCampaign.advertiserRef) : null;
    const websiteOf = (d) => (d && /^https?:\/\//i.test(String(d.website || '')) ? String(d.website) : null);

    const publicBase = publicBaseOf(req);
    const sid = crypto.randomBytes(16).toString('hex');
    await db.collection(SESSIONS).insertOne({
      sid,
      // Only set for live streams; a watch session never carried a surface and
      // every reader treats a missing one as 'watch'.
      ...(surface === 'live' ? { surface: 'live' } : {}),
      /* Live has no playlist for applyBanner() to measure, so the banner's window is
       * fixed here from the same slot maths over the assumed length, in seconds
       * after the viewer started watching. /m/:sid/i reads it like a spliced one. */
      ...(surface === 'live' && bannerCampaign && bannerCreative ? {
        bannerStartAt: slotSecondsFor(bannerCampaign, AD_LIVE_ASSUMED_SECONDS),
        bannerDurationSeconds: Number(bannerCampaign.spotSeconds) || 0,
        bannerBookedSeconds: Number(bannerCampaign.spotSeconds) || 0,
      } : {}),
      // When this session first pulled an ad segment. Starts the pacing budget; see
      // pacingRefusal(). Null until the viewer actually reaches the break.
      adFirstFetchAt: null,
      // The ROLL placement. Null when this playback carries only a banner — every
      // reader downstream already has to cope with a session whose splice produced
      // nothing, so an absent roll is not a new shape.
      campaignId: campaign ? campaign._id : null,
      creativeId: creative ? creative._id : null,
      adManifestUrl: creativeManifestUrl(creative),
      adTrimSeconds: trimOf(creative),
      // Stored unwrapped: the scope check on nested playlists is only meaningful
      // against the manifest's real origin.
      contentManifestUrl: unwrapProxiedManifest(contentManifestUrl),
      // Both carried verbatim: percent for anything booked since slots became
      // relative, seconds for older flights. slotSecondsFor() picks.
      slotPercent: campaign ? (campaign.slotPercent ?? null) : null,
      slotPosition: campaign ? (campaign.slotPosition ?? null) : null,
      // A watch session learns the roll's length from the splice; a live pre-roll
      // is never spliced, so it is set here (POST /:sid/w and /:sid/i read it).
      ...(surface === 'live' && campaign && creative ? { adDurationSeconds: adSecondsFor(creative, campaign) } : {}),

      // The BANNER placement. Everything the burn and its measurement need, resolved
      // now: the creative can be edited or a campaign paused mid-playback, and a
      // session that changed shape underneath a playing manifest would produce a
      // different picture for the same seek.
      /* How this playback will show its banner.
       *
       * 'burn' composites it into the frame, which is unblockable and is what every
       * desktop playback gets. 'overlay' hands the creative to the player to draw in
       * the page instead, which a filter rule can hide. That is accepted deliberately
       * on mobile: a burned banner cannot be closed without a second video stream, and
       * mobile browsers will not reliably give us one.
       *
       * The CLIENT asks, because it is the only thing that knows what it can do. No
       * user-agent sniffing here. */
      bannerMode: bannerOverlay ? 'overlay' : 'burn',
      banner: bannerCampaign && bannerCreative ? {
        campaignId: bannerCampaign._id,
        creativeId: bannerCreative._id,
        imageUrl: bannerCreative.imageUrl,
        /* A banner can be a VIDEO, which loops for the seconds it runs. Resolved onto
         * the session for the same reason the still is: the creative can be swapped
         * mid-playback, and every burn behind one manifest has to come from the asset
         * that manifest was built for. Exactly one of these is ever set. */
        videoUrl: bannerCreative.kind === CREATIVE_KINDS.VIDEO ? creativeManifestUrl(bannerCreative) : null,
        slotPercent: bannerCampaign.slotPercent ?? null,
        slotPosition: bannerCampaign.slotPosition ?? null,
        seconds: Number(bannerCampaign.spotSeconds) || 0,
        clickUrl: websiteOf(bannerBrand),
      } : null,

      /* The TICKER placement. Drawn by the page, so nothing here touches the playlist.
       * Its link is the one a human approved WITH the message, not the advertiser's
       * website: the text and where it sends people were reviewed as one thing. */
      ticker: tickerCampaign && tickerCreative ? {
        campaignId: tickerCampaign._id,
        creativeId: tickerCreative._id,
        slotPercent: tickerCampaign.slotPercent ?? null,
        seconds: Number(tickerCampaign.spotSeconds) || 0,
        clickUrl: tickerCreative.clickUrl || null,
      } : null,

      owner,
      permlink,
      viewer,
      capId,
      country,
      // Where a click goes. Kept server-side rather than handed to the page: it
      // makes the click countable, and it means the destination is decided by the
      // approved advertiser record rather than by whatever the client was told.
      clickUrl: websiteOf(brandDoc),
      startedAt: new Date(),
      app,
      expiresAt: new Date(Date.now() + AD_SESSION_TTL_MINUTES * 60 * 1000),
    });

    const brandOf = (doc, camp, path) => ({
      account: (doc && doc.hiveAccount) || null,
      productName: (doc && doc.projectName) || (camp && camp.projectName) || null,
      logoUrl: (doc && doc.logoUrl) || null,
      slogan: (doc && doc.slogan) || null,
      // An opaque URL on our own origin, not the advertiser's. The real destination
      // lives on the session; this is what makes the click countable, and it keeps
      // the pattern consistent with every other URL here — nothing a filter list
      // can match.
      clickUrl: websiteOf(doc) ? `${publicBase}/m/${sid}/${path}` : null,
    });

    res.set('Cache-Control', 'no-store');
    res.json({
      // The manifest is returned whenever ANY placement was made, because a banner
      // lives inside the playlist exactly as a roll does — the player loads one
      // source either way and never learns which placements it carries.
      ad: campaign ? {
        // A live pre-roll has no content to be spliced into: the spot is played
        // on its own, before the stream, from the standalone playlist.
        manifestUrl: surface === 'live' ? `${publicBase}/m/${sid}/short.m3u8` : `${publicBase}/m/${sid}.m3u8`,
        ...(surface === 'live' ? { preroll: true, skipAfterSeconds: skipAfterFor(adSecondsFor(creative, campaign)) } : {}),
        // Informational only — the player takes the real cut point from /m/:sid/i
        // once the splice has happened, because that is the number the manifest
        // actually landed on.
        positionPercent: campaign.slotPercent ?? null,
        position: campaign.slotPosition ?? null,
        durationSeconds: creative.durationSeconds,
        // The player shows a Sponsored label over this range. Disclosure is
        // required by EU and US advertising rules, and a label in the player
        // chrome is not something a filter list removes without breaking playback.
        label: 'Sponsored',
        // Opaque, stable per campaign. The client remembers it so the per-AD cap
        // survives navigating to the next video, which capId cannot do.
        adKey: adKeyOf(campaign._id),
        advertiser: campaign.projectName || null,
        // Everything the overlay draws. Sent as one object so the player renders
        // whatever is present and simply leaves out what is not: a product with no
        // logo or slogan still gets a correct, complete disclosure.
        brand: brandOf(brandDoc, campaign, 'c'),
      } : null,

      // A banner needs no overlay and no label from the player: both are already in
      // the picture. What the player gets is the manifest to load (when there is no
      // roll to carry it), where the banner runs so a click target can sit over it,
      // and where a click goes.
      banner: bannerCampaign && bannerCreative ? {
        /* The creative itself, for a player that is going to DRAW it.
         *
         * Only sent in overlay mode. A burned playback has no use for it — the pixels
         * are already in the video — and handing an asset url to a client that does
         * not need it is just a wider surface. */
        overlay: bannerOverlay ? {
          // Resolved for a PAGE, which gets one attempt and no fallback. The image
          // is an absolute url from somewhere else entirely and is only rewritten in
          // the case where it does sit on a gateway of ours.
          // For the page asking, so a gateway that answers only some pages is used
          // for those pages (ipfs.3speak.tv on 3speak.tv while Bunny is down).
          imageUrl: bannerCreative.kind === CREATIVE_KINDS.VIDEO
            ? null : browserAssetUrl(bannerCreative.imageUrl, { origin: str(req.headers.origin, 200) || null }),
          videoUrl: bannerCreative.kind === CREATIVE_KINDS.VIDEO
            ? creativeManifestUrl(bannerCreative, { browser: true, origin: str(req.headers.origin, 200) || null }) : null,
          // Required disclosure. Burned banners carry it in the pixels; an overlay has
          // to draw its own, and it is not optional in either case.
          label: AD_BANNER_LABEL || 'Ad',
        } : null,
        manifestUrl: `${publicBase}/m/${sid}.m3u8`,
        adKey: adKeyOf(bannerCampaign._id),
        positionPercent: bannerCampaign.slotPercent ?? null,
        durationSeconds: Number(bannerCampaign.spotSeconds) || 0,
        advertiser: bannerCampaign.projectName || null,
        brand: brandOf(bannerBrand, bannerCampaign, 'bc'),
        // WHERE IT WAS BURNED, as percentages of the video frame.
        //
        // Sent rather than left for the player to know, because the player cannot
        // know: the banner is in the pixels, and the only thing that can say where
        // it put them is the thing that put them there. A client-side copy of these
        // numbers would drift from services/adBurner.js the first time either
        // changed, and the click target would quietly stop covering the ad.
        //
        // A box, not a point: the creative is FITTED inside it, so a wide strip
        // fills it and a square lands smaller and centred. The player's target
        // covers the box, which is never larger than the banner's own footprint
        // plus a little dead space either side of a narrow creative.
        placement: bannerPlacement(bannerCreative),
      } : null,

      /* Everything the page needs to draw the ticker. No manifest: nothing is spliced
       * or burned, so a ticker-only playback plays the creator's own video untouched.
       * Where it runs is a percentage of the CONTENT, which the page knows the length
       * of; there is no segment boundary for the server to report back. */
      ticker: tickerCampaign && tickerCreative ? {
        message: tickerCreative.message,
        // How it moves: 'crawl' or 'hold' (slide in, pause in the middle, slide out).
        style: tickerCreative.style === 'hold' ? 'hold' : 'crawl',
        account: (tickerBrand && tickerBrand.hiveAccount) || null,
        productName: (tickerBrand && tickerBrand.projectName) || tickerCampaign.projectName || null,
        clickUrl: tickerCreative.clickUrl ? `${publicBase}/m/${sid}/tc` : null,
        shownUrl: `${publicBase}/m/${sid}/ticker-shown`,
        positionPercent: tickerCampaign.slotPercent ?? 0,
        durationSeconds: Number(tickerCampaign.spotSeconds) || 0,
        adKey: adKeyOf(tickerCampaign._id),
        // How long the page should keep this ticker in its seen-list. One number, here.
        capMinutes: AD_TICKER_FREQUENCY_CAP_MINUTES,
        label: AD_BANNER_LABEL || 'Ad',
      } : null,

      reason: null,
      // What the client should hold on to so the next video knows to stay quiet. A
      // bare expiry — no id, nothing to correlate, nothing that outlives itself.
      cooldownMinutes: AD_COOLDOWN_MINUTES,
      cooldownUntil: AD_COOLDOWN_MINUTES > 0 ? Date.now() + AD_COOLDOWN_MINUTES * 60 * 1000 : null,
    });
  } catch (err) {
    console.error('[ad-serve] session failed:', err && err.message);
    res.status(500).json({ error: 'Could not open a session' });
  }
});

/* ─── GET /m/tts/<hash>.mp3 — a spoken ticker's sound ─────────────────── */
// A static file named by the hash of its text, so it never changes: cached for good.
// Fetching it records nothing (the impression is /ticker-shown), so a player may
// preload it freely. ~10 s of 64 kbit/s mono, about 80 KB a play.
// 🚨 Declared BEFORE /:sid/:n, which would otherwise take 'tts' as a session id.
router.get('/tts/:file', servingVisible, (req, res) => {
  const file = ttsFilePath(str(req.params.file, 64));
  if (!file) return res.status(400).send('bad file');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('Access-Control-Allow-Origin', '*');
  res.type('audio/mpeg');
  return res.sendFile(file, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode === 404 || err.code === 'ENOENT' ? 404 : 500).send('not found');
  });
});

/* ─── GET /m/:sid.m3u8 ────────────────────────────────────────────────── */
router.get('/:sid.m3u8', servingVisible, async (req, res) => {
  try {
    /* `?nobanner=1` asks for this playlist WITHOUT the banner burned in.
     *
     * The player preloads it into a hidden element while a banner is running, so
     * closing the ad becomes a switch between two decoded streams rather than a
     * refetch. It does NOT dismiss anything: the session is untouched, the impression
     * stands, and a viewer who never presses the button is unaffected.
     *
     * 🚨 IT HAS TO TRAVEL INTO THE VARIANT URLS. The master lists variants that point
     * back at this route, and dropping the flag there meant the shadow fetched a clean
     * master and then BURNED variants: it played the banner too, so closing the ad
     * swapped one banner for another and appeared to do nothing at all.
     */
    const wantsClean = String(req.query.nobanner || '') === '1';
    const cleanQ = wantsClean ? '&nobanner=1' : '';

    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).send('bad session');

    const session = await getDb().collection(SESSIONS).findOne({ sid });
    if (!session) return res.status(404).send('session expired');

    // `p` carries the nested playlist we are currently rendering. It must stay
    // inside the content's own origin — a manifest that points elsewhere is either
    // misencoded or hostile, and either way we will not sign it.
    const requested = str(req.query.p, 2048);
    let target = session.contentManifestUrl;
    if (requested) {
      const base = new URL(session.contentManifestUrl);
      const abs = new URL(requested, base);
      // Same origin, or a sibling gateway we fell back to when the player's own
      // gateway 500'd. Anything else is a manifest pointing off its own content and
      // we will not sign it.
      if (!sameContentScope(abs.href, base.href)) return res.status(400).send('out of scope');
      target = abs.href;
    }

    let content = await fetchText(target);
    // We may have read this through a fallback gateway. That is fine for reading and
    // fatal for serving: every URL below is absolutised against content.url and handed
    // to a browser, so if the gateway that answered will not send CORS headers there is
    // no playlist we can build that the viewer can play. Bail to the fail-open path
    // rather than emit one that is guaranteed to error.
    //
    // Judged for the page ASKING (its Origin): ipfs.3speak.tv answers 3speak.tv and
    // the embed, which is what keeps ads playing there while the Bunny zones are down.
    // Content segments are listed directly (no redirect), so the page's own Origin is
    // what the gateway sees.
    const pageOrigin = str(req.headers.origin, 200) || null;
    if (!isBrowserSafe(content.url, pageOrigin)) {
      // Read it again from a gateway this page CAN use (ipfs-audio.3speak.tv answers
      // everyone), so the segments below are absolutised onto that one instead.
      const readable = await fetchTextFor(content.url, pageOrigin);
      if (!readable) {
        throw new Error(`gateway ${new URL(content.url).hostname} sends no CORS headers for ${pageOrigin || 'this page'}`);
      }
      content = readable;
    }
    const publicBase = publicBaseOf(req);
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');   // per-session; never shared or edge-cached

    if (isMaster(content.text)) {
      // Variants come back through here, because each one needs its own splice.
      const rewritten = content.text.split(/\r?\n/).map((raw) => {
        const line = raw.trim();
        if (!line || line.startsWith('#')) {
          return raw.replace(/URI="([^"]+)"/i, (full, u) => {
            const abs = new URL(u, content.url).href;
            return `URI="${publicBase}/m/${sid}.m3u8?p=${encodeURIComponent(abs)}${cleanQ}"`;
          });
        }
        const abs = new URL(line, content.url).href;
        return `${publicBase}/m/${sid}.m3u8?p=${encodeURIComponent(abs)}${cleanQ}`;
      }).join('\n');
      return res.send(rewritten);
    }

    let text = absolutise(content.text, content.url);
    const mark = {};
    let warmSpot = null;

    // BANNER FIRST — see applyBanner. Its window is content-relative, and splicing a
    // roll in ahead of it would move it.
    /* A dismissed banner is not written into the playlist at all.
     *
     * 🚨 THIS is what makes a close button possible. Everything else only changes what
     * a given URL returns, and the player has already been handed that URL and usually
     * the bytes behind it. Leaving the covered seconds pointing at the CDN original
     * means the reloaded playlist has genuinely DIFFERENT urls there, so nothing the
     * browser cached under the burned ones can come back.
     *
     * The client reloads the source after dismissing, which is what fetches this. */
    /* `?nobanner=1` asks for the same playlist WITHOUT the banner burned in.
     *
     * The player preloads this alongside the real one while a banner is running, so
     * that when the viewer closes the ad the clean seconds are already buffered and
     * nothing has to be fetched. Refetching is what makes closing a banner pause: the
     * burned bytes are already downloaded, and replacing them means downloading again
     * however cleverly it is asked for.
     *
     * It does NOT dismiss anything. The session stays as it is, the impression stands,
     * and a viewer who never presses the button is unaffected. This is only a second
     * copy of the same content for the player to hold ready.
     */

    if (session.banner && !session.bannerDismissedAt && !wantsClean
      && (session.banner.imageUrl || session.banner.videoUrl)) {
      const variantKey = crypto.createHash('sha1').update(content.url).digest('hex').slice(0, 12);
      const b = applyBanner(text, session, sid, publicBase, variantKey);
      if (b.covered.length) {
        /* 🚨 The WINDOW is recorded either way. Only the burn is conditional.
         *
         * applyBanner is what works out WHERE the banner runs, and an overlay needs
         * that answer more than a burn does: the player is drawing the banner itself
         * and has nothing else to tell it when. Skipping this block for an overlay
         * left bannerStartAt unset, the player never learned there was a banner, and
         * it drew nothing — no burn and no overlay, which looks exactly like no ad was
         * ever sold.
         *
         * So the numbers are always kept, and only the rewritten playlist is dropped. */
        const overlayMode = session.bannerMode === 'overlay';
        if (!overlayMode) text = b.text;
        // The originals this variant's burns read from. Keyed by variant so a player
        // switching resolution mid-playback gets the right source for each.
        // Burned-segment map: meaningless for an overlay, which has none.
        if (!overlayMode) mark[`bannerSegs.${variantKey}`] = b.covered;
        mark.bannerStartAt = b.startAt;
        mark.bannerDurationSeconds = b.durationSeconds;
        // What was PAID for, as distinct from the span of whole segments it lands on.
        // The burn paints the banner for exactly this long and leaves the rest of the
        // last segment plain, so 20 seconds booked is 20 seconds on screen.
        mark.bannerBookedSeconds = b.bookedSeconds;
      }
    }

    // A banner-only playback has no roll to splice: the playlist is already correct.
    if (session.adManifestUrl) {
      const adSegments = await loadAdSegments(session.adManifestUrl, session.adTrimSeconds);
      // Segments that will have to be relayed (see sendSegment) are fetched now, in
      // the background, so the viewer does not wait on a cold gateway fetch the
      // moment the spot starts. Cached after the first viewer; never blocks this reply.
      for (const s of adSegments) {
        if (!isRedirectSafe(s.url)) relayedSegment(s.url).catch(() => {});
      }

      /* 🚨 WHAT IS THE SPOT RE-ENCODED TO? (see targetFor: the video's shape, a
       * landscape frame for a portrait video, or only its audio for the gain)
       *
       * Decided here when both shapes are already in memory. When they are not, as for
       * the first viewer of a video after a restart, this reply does NOT wait for a
       * probe: the viewer is waiting on it to start playing. The playlist still routes
       * every spot segment through us (it would anyway, for the gain), records what to
       * probe, and the decision is made when the first spot segment is asked for (see
       * lateConformTarget). The probe starts now, so it is done long before a mid-roll
       * is reached, and a pre-roll waits at most LATE_PROBE_MS for it. */
      const contentShape = knownShape(content.url);
      const adShape = knownShape(session.adManifestUrl);
      const shapesKnown = contentShape !== undefined && adShape !== undefined;
      const target = shapesKnown ? targetFor(contentShape, adShape, { viewer: session.viewer }) : null;
      const conform = shapesKnown ? !!target : conformOn;
      /* The segment route obeys this rather than deciding again: the playlist it was
       * reached from is what says whether those bytes need re-encoding, and the shape
       * is recorded so the encode and the cache key cannot drift from the decision. */
      mark.adConformTo = target;
      mark.adConformFrom = !shapesKnown && conform ? { content: content.url, ad: session.adManifestUrl } : null;
      // Encoded in the background once this reply's record is written (below), so a
      // spot that has not met this shape before is ready by the time the playhead
      // reaches it. Cached after that. After the write, because an unknown shape is
      // recorded as `adConformTo: null` and would otherwise erase a decision made here.
      if (conform) {
        warmSpot = async () => {
          const t = target || await lateConformTarget({ ...session, ...mark, sid });
          if (!t) return;
          for (const s of adSegments) await conformedSegment(s.url, t).catch(() => null);
        };
      }

      const spliced = splice(text, content.url, adSegments, session, sid, publicBase, conform);
      text = spliced.text;
      // Record where the cut actually fell so the player can ask for it. Written on
      // every variant fetch, which is harmless — they all splice at the same boundary.
      mark.adStartAt = spliced.adStartAt;
      mark.adDurationSeconds = spliced.adDurationSeconds;
    }

    if (Object.keys(mark).length) {
      await getDb().collection(SESSIONS).updateOne({ sid }, { $set: mark })
        .catch(() => { /* the manifest still serves without it */ });
    }
    if (warmSpot) warmSpot().catch(() => {});
    return res.send(text);
  } catch (err) {
    console.error('[ad-serve] manifest failed:', err && err.message);
    // FAIL OPEN, always. A broken splice must never cost the viewer their video —
    // losing one impression is nothing next to a black player.
    try {
      const sid = str(req.params.sid, 64);
      const session = await getDb().collection(SESSIONS).findOne({ sid });
      if (session) return res.redirect(302, session.contentManifestUrl);
    } catch (_) { /* fall through */ }
    return res.status(502).send('manifest unavailable');
  }
});

/* ─── GET /m/:sid/i — where the break landed ──────────────────────────── */
// Answers the one question the player cannot work out for itself: the cut falls on
// a segment boundary, not on the booked second, so only the stitcher knows the real
// offset. The player needs it to subtract ad time from the watch position — and to
// know when to show the Sponsored label.
router.get('/:sid/i', servingVisible, async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ error: 'bad session' });
    const session = await getDb().collection(SESSIONS).findOne({ sid });
    if (!session) return res.status(404).json({ error: 'expired' });
    res.set('Cache-Control', 'no-store');
    res.json({
      // null until a variant has been fetched — the player retries rather than
      // guessing, because a wrong offset silently corrupts watch data.
      adStartAt: typeof session.adStartAt === 'number' ? session.adStartAt : null,
      adDurationSeconds: session.adDurationSeconds || null,
      /* When a Skip button may appear, in seconds into the spot, or null for a spot
       * too short to be worth skipping. Decided here rather than in the page so the
       * thresholds can move without a deploy. */
      skipAfterSeconds: skipAfterFor(session.adDurationSeconds),
      // Where the banner runs, so a click target can be positioned over it. Same
      // contract as the break: null until a variant has been rendered, because only
      // the stitcher knows which segments it actually landed on.
      bannerStartAt: typeof session.bannerStartAt === 'number' ? session.bannerStartAt : null,
      /* How long the banner is ON SCREEN. The click target follows it exactly.
       *
       * ⚠️ This used to report the BURNED span, the whole run of segments the banner
       * landed on, because the burn painted whole segments and a target on the booked
       * window would vanish while the banner was still showing. The burn now stops on
       * time, so that reasoning inverts: reporting the span leaves the target, and the
       * visible open-in-new mark it draws, sitting on plain video for the gap between
       * the booking ending and the segment ending. Measured on a 20-second booking
       * across four 6-second segments: 4.3 seconds of target with no banner under it.
       *
       * Sessions from before the booked figure existed really were burned for the full
       * span, so they keep reporting it. */
      // When the close button may appear, in seconds into the banner. One decision,
      // sent to every player, so the burned banner and the mobile overlay cannot drift.
      bannerCloseAfterSeconds: AD_BANNER_CLOSE_AFTER_SECONDS,
      bannerDurationSeconds: typeof session.bannerBookedSeconds === 'number'
        ? Math.min(session.bannerBookedSeconds, session.bannerDurationSeconds || session.bannerBookedSeconds)
        : (typeof session.bannerDurationSeconds === 'number' ? session.bannerDurationSeconds : null),
    });
  } catch (err) {
    res.status(500).json({ error: 'unavailable' });
  }
});

/* ─── GET /m/:sid/c — the click-through ───────────────────────────────── */
// Counts the click, then sends the viewer on. Done as a redirect rather than a bare
// link so a click is measurable at all — an advertiser paying for a spot will ask how
// many people followed it, and "we don't know" is not an answer. The destination
// comes from the approved advertiser record, never from the request.
router.get('/:sid/c', servingVisible, async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).send('bad session');
    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.clickUrl) return res.status(404).send('not found');

    // Counted once per session, same transition guard the completion uses: a viewer
    // who clicks, comes back and clicks again is one interested person, not two.
    try {
      // 🚨 Scoped by campaignId, not by sid alone. A playback can now carry a roll
      // AND a banner, so `{ sid, clicked: { $ne: true } }` could match the BANNER's
      // impression and attribute this click to the wrong advertiser.
      const r = await db.collection(AD_IMPRESSIONS_COLLECTION).updateOne(
        { sid, campaignId: session.campaignId, clicked: { $ne: true } },
        {
          $set: {
            campaignId: session.campaignId,
            owner: session.owner,
            permlink: session.permlink,
            clicked: true,
            clickedAt: new Date(),
          },
          $setOnInsert: { at: new Date(), started: true, payoutId: null, app: session.app },
        },
        { upsert: true },
      );
      if (r.upsertedCount === 1 || r.modifiedCount === 1) {
        await db.collection(AD_CAMPAIGNS_COLLECTION).updateOne(
          { _id: session.campaignId }, { $inc: { clicks: 1 } },
        );
      }
    } catch (e) {
      if (e?.code !== 11000) console.error('[ad-serve] click write failed:', e && e.message);
    }

    res.set('Cache-Control', 'no-store');
    return res.redirect(302, session.clickUrl);
  } catch (err) {
    console.error('[ad-serve] click failed:', err && err.message);
    return res.status(502).send('unavailable');
  }
});

/**
 * Record a delivery. Extracted because a roll and a banner measure identically and
 * must keep doing so — the counter behind billing, delivery reporting and payout
 * cannot mean two different things depending on which surface produced it.
 *
 * Keyed on (sid, campaignId), not sid: one playback can now carry two campaigns.
 *
 * Resolves true only for the write that completed the impression (and counted it on
 * the campaign); false for a beat, a replay, a refused write or a failed one.
 */
async function recordDelivery({ db, sid, campaignId, facts, completed, maxFacts, app = null }) {
  if (!campaignId) return false;
  const impressions = db.collection(AD_IMPRESSIONS_COLLECTION);
  const key = { sid, campaignId };
  /* Figures that may only ever GROW, applied with $max rather than $set.
   *
   * watchedSeconds is reported repeatedly over one playback, and beats can arrive out
   * of order — a retry sent at four seconds can land after the one sent at nine. $set
   * would let the late small number overwrite the true high-water mark and report a
   * spot as less watched than it was. $max cannot go backwards.
   *
   * 🚨 A field here must never also appear in `facts`: $set and $max on one field is
   * a conflicting update and Mongo rejects the whole write. */
  const grow = (u) => (maxFacts ? { ...u, $max: maxFacts } : u);
  /* Stamped ON INSERT ONLY, and never part of `facts` or `maxFacts` — a field in
   * two operators is a conflicting update and Mongo rejects the whole write, which
   * on this path would mean silently losing a delivery. On insert only is also the
   * right semantics: an impression belongs to the playback that opened it, and a
   * later beat from the same session must not be able to move it. */
  const onInsert = { at: new Date(), started: true, payoutId: null, app };
  try {
    if (!completed) {
      await impressions.updateOne(
        key,
        grow({ $set: facts, $setOnInsert: onInsert }),
        { upsert: true },
      );
      return false;
    }
    // Count the completion ONCE. Players re-request segments (a seek back into the
    // break, a retry after a network blip), and the campaign counter is what
    // delivery reporting and payout are computed from — an increment per fetch would
    // bill an advertiser for one play several times over.
    //
    // The `completed: { $ne: true }` filter is the transition guard: it matches only
    // an impression that has not already been closed. On a replay it matches nothing
    // and the upsert attempts an insert, which the unique index rejects — that
    // duplicate-key error IS the "already counted" signal, so it is caught rather
    // than logged as a failure.
    let first = false;
    try {
      const r = await impressions.updateOne(
        { ...key, completed: { $ne: true } },
        grow({
          $set: { ...facts, completed: true, completedAt: new Date() },
          $setOnInsert: onInsert,
        }),
        { upsert: true },
      );
      first = r.upsertedCount === 1 || r.modifiedCount === 1;
    } catch (e) {
      if (e?.code !== 11000) throw e;   // already completed → not a failure
    }
    /* The high-water mark again, outside the transition guard.
     *
     * The write above only matches an impression that is not yet complete, so every
     * beat after the one that completed it matched nothing and carried its
     * watchedSeconds away with it — the figure would have frozen at whatever it was
     * when the third second went by, which is the least interesting moment of the
     * whole playback. */
    if (maxFacts) {
      await impressions.updateOne(key, { $max: maxFacts }).catch(() => {});
    }
    if (first) {
      // The ad has now really played for this session: from here on this address
      // gets no further ad on this video today.
      await repeatPlayed(sid);
      await db.collection(AD_CAMPAIGNS_COLLECTION).updateOne(
        { _id: campaignId },
        { $inc: { deliveredImpressions: 1 }, $set: { status: STATES.RUNNING, updatedAt: new Date() } },
      );
    }
    return first;
  } catch (e) {
    console.error('[ad-serve] impression write failed:', e && e.message);
    return false;
  }
}

/* ─── GET /m/:sid/s/:vk/:i — a segment with the banner burned into it ──── */
/**
 * The banner's delivery path. These are the ONLY bytes under /m that do not 302 to
 * the CDN, because a burned segment exists nowhere else — see services/adBurner.js
 * for why that is affordable and when it stops being.
 *
 * Measured like a roll: the first covered segment starts the impression, the last
 * completes it. A viewer who never reaches the banner never fetches these, so an
 * unwatched banner is correctly never counted.
 *
 * FAILS OPEN. If the burn fails for any reason the ORIGINAL segment is served
 * instead — the viewer keeps their video and we lose an impression, which is the
 * right way round.
 */
router.get('/:sid/s/:vk/:i', servingVisible, async (req, res) => {
  let original = null;
  try {
    const sid = str(req.params.sid, 64);
    const vk = str(req.params.vk, 16);
    const i = parseInt(req.params.i, 10);
    if (!/^[0-9a-f]{32}$/.test(sid) || !/^[0-9a-f]{6,16}$/.test(vk) || !Number.isInteger(i) || i < 0) {
      return res.status(400).send('bad request');
    }

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.banner) return res.status(404).send('expired');

    const list = (session.bannerSegs || {})[vk];
    if (!Array.isArray(list) || i >= list.length) return res.status(404).send('not found');
    original = list[i];

    /* Pacing decides whether this COUNTS. It must never decide whether the banner
     * appears.
     *
     * 🚨 `original` here is the plain CONTENT segment, not an ad segment. On the roll
     * path redirecting to it on a refusal does what the rule says — the bytes go out,
     * they just are not counted — because there the bytes ARE the ad. Here they are the
     * viewer's video with no banner on it, so refusing removed the advertiser's banner
     * from the picture entirely.
     *
     * And an HLS player refuses almost every one of them: the segments are fetched by
     * the buffer, not by playback, so a player reading four of them inside two seconds
     * fails the 3s, 6s and 9s marks and keeps only segment 0. A 20-second banner was
     * showing for one segment, about six seconds, while the click target sat over the
     * full 24 it was told about.
     *
     * So: burn and serve regardless, and let pacing gate the impression alone. An
     * advertiser under-charged for a banner somebody genuinely saw is a far better
     * failure than one who paid for twenty seconds and got six. */
    const perSeg = (Number(session.bannerDurationSeconds) || 0) / Math.max(1, list.length);
    const counts = !(await pacingRefusal(db, session, sid, i * perSeg));

    if (counts) {
      await recordDelivery({
        db,
        sid,
        app: session.app,
        campaignId: session.banner.campaignId,
        facts: {
          campaignId: session.banner.campaignId,
          owner: session.owner,
          permlink: session.permlink,
          country: session.country || null,
        },
        /* A banner is delivered the moment it is ON SCREEN, so ANY burned segment
         * completes it. recordDelivery's transition guard makes that once per session
         * however many segments follow.
         *
         * It used to complete on the LAST segment, borrowing the rule from a roll, where
         * reaching the end means somebody sat through the whole spot. A banner is not sat
         * through — it shares the picture with the video the viewer already chose. And the
         * last segment is precisely the one pacing refuses most often, because a player
         * fetches the whole banner in a burst from its buffer: measured, four sessions
         * showed this banner and one was counted, and the one that counted only managed it
         * ten minutes later when a re-request happened to arrive late enough. */
        completed: true,
      });
    }

    /* How much of THIS segment carries the banner.
     *
     * The run covers whole segments because a burn cannot paint half of one, but the
     * booked seconds usually end partway through the last of them. Passing the
     * remainder lets the burn stop the banner exactly on time and leave the rest of
     * the segment untouched, so a 20-second booking is 20 seconds rather than the
     * 24 its four segments happen to add up to.
     *
     * Older sessions have no booked figure. `null` then means "the whole segment",
     * which is precisely the behaviour they were burned with. */
    // Closed by the viewer: everything from here is the plain video. Checked before
    // any burn work, so dismissing also stops us spending CPU on frames nobody wants.
    if (session.bannerDismissedAt) return res.redirect(302, original);

    const bookedTotal = Number(session.bannerBookedSeconds);
    const visibleSeconds = Number.isFinite(bookedTotal) && bookedTotal > 0
      ? bookedTotal - (i * perSeg)
      : null;
    if (visibleSeconds != null && visibleSeconds <= 0) return res.redirect(302, original);

    const burned = await burnSegment({
      segmentUrl: original,
      imageUrl: session.banner.imageUrl,
      videoUrl: session.banner.videoUrl || null,
      visibleSeconds,
      /* Where in the banner this segment picks up. `perSeg` is already the per-segment
       * share of the run, computed just above for pacing, so segment i starts i of them
       * in. A still ignores this; a video needs it, or every segment restarts the banner
       * and the ad stutters in place instead of playing. */
      offsetSeconds: i * perSeg,
    });
    if (!burned) return res.redirect(302, original);

    res.set('Content-Type', 'video/mp2t');
    /* 🚨 REVALIDATE. Not `immutable`, which this was.
     *
     * The bytes for a (segment, creative) really do never change, so a year-long
     * immutable cache was right until the viewer could close the banner. It made the
     * close button impossible to implement: dismissing tells the server to stop
     * burning, but the player refetches the SAME URL, and an immutable response is
     * served straight from the browser's own cache without ever asking us. The banner
     * stayed on screen no matter what the server had been told.
     *
     * `no-cache` still allows storing, it just requires asking first. A dismissed
     * session then gets the 302 to the plain segment, which is the whole point.
     *
     * The cost is a re-download when somebody seeks back over a banner they have
     * already seen: a few hundred KB, a few times, against a feature that does not
     * work at all otherwise. The server-side burn cache is untouched, so we never
     * re-encode — only re-send. */
    res.set('Cache-Control', 'private, no-cache');
    return res.sendFile(burned);
  } catch (err) {
    console.error('[ad-serve] burned segment failed:', err && err.message);
    if (original) return res.redirect(302, original);
    return res.status(502).send('unavailable');
  }
});

/* ─── GET /m/:sid/bc — the banner's click-through ─────────────────────── */
// Separate from /c because a playback can carry two advertisers and a click has to
// be attributed to the right one. Same contract otherwise: counted once, destination
// read from the approved advertiser record.
router.get('/:sid/bc', servingVisible, async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).send('bad session');
    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.banner || !session.banner.clickUrl) return res.status(404).send('not found');
    // Counted once per campaign per session, exactly as the spot's click is: a
    // viewer who clicks, comes back and clicks again is one interested person, not
    // two. Upserted for the same reason too — a click that arrives without an
    // impression on record (a failed segment write, an odd retry order) is still a
    // click, and losing it would under-report the one number an advertiser checks.
    try {
      const r = await db.collection(AD_IMPRESSIONS_COLLECTION).updateOne(
        { sid, campaignId: session.banner.campaignId, clicked: { $ne: true } },
        {
          $set: {
            campaignId: session.banner.campaignId,
            owner: session.owner,
            permlink: session.permlink,
            clicked: true,
            clickedAt: new Date(),
          },
          $setOnInsert: { at: new Date(), started: true, payoutId: null, app: session.app },
        },
        { upsert: true },
      );
      if (r.upsertedCount === 1 || r.modifiedCount === 1) {
        await db.collection(AD_CAMPAIGNS_COLLECTION)
          .updateOne({ _id: session.banner.campaignId }, { $inc: { clicks: 1 } });
      }
    } catch (e) {
      if (e?.code !== 11000) console.error('[ad-serve] banner click write failed:', e && e.message);
    }
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, session.banner.clickUrl);
  } catch (err) {
    console.error('[ad-serve] banner click failed:', err && err.message);
    return res.status(502).send('unavailable');
  }
});

/* ─── GET /m/:sid/tc — the ticker's click-through ─────────────────────── */
// Same contract as /bc: counted once per session, destination from the session (the
// link a human approved with the message), never from the request.
router.get('/:sid/tc', servingVisible, async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).send('bad session');
    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.ticker || !session.ticker.clickUrl) return res.status(404).send('not found');
    try {
      const r = await db.collection(AD_IMPRESSIONS_COLLECTION).updateOne(
        { sid, campaignId: session.ticker.campaignId, clicked: { $ne: true } },
        {
          $set: {
            campaignId: session.ticker.campaignId,
            owner: session.owner,
            permlink: session.permlink,
            clicked: true,
            clickedAt: new Date(),
          },
          $setOnInsert: { at: new Date(), started: true, payoutId: null, app: session.app },
        },
        { upsert: true },
      );
      if (r.upsertedCount === 1 || r.modifiedCount === 1) {
        await db.collection(AD_CAMPAIGNS_COLLECTION)
          .updateOne({ _id: session.ticker.campaignId }, { $inc: { clicks: 1 } });
      }
    } catch (e) {
      if (e?.code !== 11000) console.error('[ad-serve] ticker click write failed:', e && e.message);
    }
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, session.ticker.clickUrl);
  } catch (err) {
    console.error('[ad-serve] ticker click failed:', err && err.message);
    return res.status(502).send('unavailable');
  }
});

/* ─── POST /m/:sid/ticker-shown — the page drew the ticker for its run ── */
// The overlay banner's rule exactly: the page is the only witness, so the claim is
// refused until the booked seconds could have elapsed since the session was handed
// over, and counted once per session.
router.post('/:sid/ticker-shown', servingVisible, express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ ok: false });
    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.ticker) return res.json({ ok: false, reason: 'no_ticker' });

    const booked = Number(session.ticker.seconds) || 0;
    const elapsed = (Date.now() - new Date(session.startedAt).getTime()) / 1000;
    if (booked > 0 && elapsed < booked * AD_PACING_MIN_FRACTION) {
      return res.json({ ok: false, reason: 'too_soon', elapsed: Math.round(elapsed) });
    }
    await recordDelivery({
      db,
      sid,
      app: session.app,
      campaignId: session.ticker.campaignId,
      facts: {
        campaignId: session.ticker.campaignId,
        owner: session.owner,
        permlink: session.permlink,
        country: session.country || null,
        ticker: true,
        ...(session.surface === 'live' ? { live: true } : {}),
        // Heard in the audio player rather than seen over a video.
        ...(session.surface === 'audio' ? { audio: true } : {}),
        // An outside podcast episode: no creator, the creator share stays with the platform.
        ...(session.podcastEpisode ? { podcastEpisode: session.podcastEpisode, podcastFeed: session.podcastFeed || null } : {}),
        // A warm-up account's own track: also no creator, the share stays with the platform.
        ...(session.warmupOwner ? { warmupOwner: session.warmupOwner } : {}),
      },
      completed: true,
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[ad-serve] ticker record failed:', err && err.message);
    return res.json({ ok: false });
  }
});

/* ─── GET /m/:sid/short.m3u8 — the shorts spot's own playlist ─────────── */
/**
 * A shorts spot is not spliced into anything: it IS the item. So this is simply the
 * creative's own playlist, re-pointed so the first and last segments come back
 * through /m/:sid/a and /m/:sid/b.
 *
 * That is the same two-segment measurement the roll uses, and for the same reason —
 * everything in between 302s straight to the CDN, so the spot is measured without a
 * single byte of it transiting this box. See the bandwidth note in adBurner.js for
 * why that constraint is not negotiable.
 *
 * 🚨 Declared BEFORE /:sid/:n, which would otherwise match 'short.m3u8' as an :n.
 */
router.get('/:sid/short.m3u8', servingVisible, async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).send('bad session');

    const session = await getDb().collection(SESSIONS).findOne({ sid });
    /* Shorts AND the pre-upload gate. Both are standalone spots rather than something
     * spliced into content, so both are served by this playlist — the gate's session
     * hands out exactly this URL.
     *
     * 🚨 This read `!== 'shorts'` and 404'd every gate manifest. The gate fails open on
     * a load error, by design, so the spot never appeared and Post Video unlocked
     * immediately. A 404 here is silent: nothing logs, and the gate simply looks off. */
    if (!session || (session.surface !== 'shorts' && session.surface !== 'upload'
      // A live stream's pre-roll is a standalone spot as well.
      && !(session.surface === 'live' && session.campaignId))) {
      return res.status(404).send('expired');
    }
    if (!session.adManifestUrl) return res.status(404).send('no spot on this session');

    const publicBase = publicBaseOf(req);
    /* 🚨 EVERY RENDITION, not the highest one. This playlist plays on its own (a live
     * stream's pre-roll, a shorts spot, the upload gate), mostly on phones, and handing
     * over only the 1080p rendition (6.5 Mbps) made the spot stall on any middling
     * mobile connection. Without `?v=` it is a master listing each rendition, so the
     * player adapts like it does for any video; `?v=<i>` is that rendition's own list.
     *
     * The rendition nearest 720p (the highest at or under START_BANDWIDTH) is listed
     * FIRST, because players start on the first variant and a spot is too short to
     * climb up from 480p or to recover from starting at 1080p on a weak link. */
    const variant = variantParam(req);
    if (variant == null) {
      const { variants } = await adVariants(session.adManifestUrl);
      if (variants.length > 1) {
        const START_BANDWIDTH = 4000000;
        const startIdx = Math.max(0, variants.findIndex((x) => x.bw <= START_BANDWIDTH));
        const order = [startIdx, ...variants.map((_, i) => i).filter((i) => i !== startIdx)];
        const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
        for (const i of order) {
          lines.push(variants[i].inf);
          lines.push(`${publicBase}/m/${sid}/short.m3u8?v=${i}`);
        }
        res.set('Content-Type', 'application/vnd.apple.mpegurl');
        res.set('Cache-Control', 'no-store');
        return res.send(lines.join('\n'));
      }
    }

    const segments = await loadAdSegments(session.adManifestUrl, session.adTrimSeconds, variant);
    if (!segments.length) return res.status(502).send('unavailable');
    // The measured segments come through us; on a gateway a browser cannot follow a
    // redirect to, that means relayed bytes. Fetched now, in the background, so a
    // first viewer does not wait on a cold gateway fetch the moment the spot starts.
    segments.forEach((seg, i) => {
      const measured = i === 0 || i === segments.length - 1;
      if (measured && !isRedirectSafe(seg.url)) relayedSegment(seg.url).catch(() => {});
    });
    // The measured segments carry the rendition too, so /:sid/:n serves the bytes of
    // the rendition the player is actually on.
    const vq = variant != null ? `?v=${variant}` : '';
    // loadAdSegments hands back the raw `#EXTINF:` LINE, not a number — it is reused
    // verbatim so the spot's timing is byte-for-byte the encoder's own. (Reading a
    // `duration` field off it instead produced #EXTINF:0.000000 on every segment,
    // which is a playlist a player reads as a zero-length ad.)
    const secsOf = (x) => parseFloat((String(x.extinf).match(/#EXTINF:\s*([\d.]+)/) || [])[1]) || 0;
    const target = Math.ceil(Math.max(...segments.map(secsOf), 1));
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`,
      '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MEDIA-SEQUENCE:0'];
    segments.forEach((seg, i) => {
      // A one-segment spot is both the opening and the closing measurement, which is
      // what 'ab' means to /:sid/:n — without it a short spot would start an
      // impression that nothing could ever complete.
      const key = segments.length === 1
        ? 'ab'
        : (i === 0 ? 'a' : (i === segments.length - 1 ? 'b' : null));
      lines.push(seg.extinf);
      lines.push(key ? `${publicBase}/m/${sid}/${key}${vq}` : seg.url);
    });
    lines.push('#EXT-X-ENDLIST');

    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');   // per-session; never shared or edge-cached
    return res.send(lines.join('\n'));
  } catch (err) {
    console.error('[ad-serve] shorts manifest failed:', err && err.message);
    // No fail-open here, and none is wanted: there is no content underneath a shorts
    // spot to fall back to. The feed simply moves on to the next short.
    return res.status(502).send('unavailable');
  }
});

/* ─── GET /m/:sid/:n — the two measured segments ──────────────────────── */
/**
 * Complete a pre-upload impression, once the video it gated actually exists.
 *
 * The claim is not taken on trust. It names a permlink, and the video has to be on
 * record under the SAME account the session was opened for, created after the spot was
 * served. Without that check this is just "watch it and get credited" with an extra
 * request in front, which is the thing it exists to stop.
 *
 * And it counts ONCE. The gate is one spot per upload, so:
 *   - the spot must have started playing in this session (its first segment opens
 *     the impression, see GET /:sid/:n);
 *   - a repeat for the same session answers as before and counts nothing new;
 *   - one upload completes one spot, whichever session names it (`gateUpload`,
 *     unique on the impressions, so two sessions naming it at once cannot both win);
 *   - one completed spot per campaign per account per AD_FREQUENCY_CAP_MINUTES, the
 *     same cap the session applies when it picks the spot. Checked here as well
 *     because sessions opened side by side, before any of them completed, all pass
 *     that check.
 * A refused claim bills nobody and pays nobody; the upload itself is untouched.
 *
 * Answers 200 either way. The client calls this after publishing, and a publish that
 * succeeded must not look like it failed because our accounting could not keep up.
 */
router.post('/:sid/posted', servingVisible, express.json({ limit: '2kb' }), async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ ok: false });
    const permlink = str((req.body || {}).permlink, 64);
    if (!permlink) return res.json({ ok: false, reason: 'no_permlink' });

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || session.surface !== 'upload') return res.json({ ok: false, reason: 'not_a_gate' });
    if (!session.viewer) return res.json({ ok: false, reason: 'no_uploader' });
    if (!session.campaignId) return res.json({ ok: false, reason: 'no_spot' });

    // The proof. A row for this uploader, this permlink, created after the spot was
    // served — so an old upload cannot be pointed at to settle a new spot.
    // Named directly, as adCampaigns.js and shorts.js do — there is no config constant
    // for it and inventing one here would make two names for one collection.
    // An audio upload (the audio upload modal plays the same spot) lives in embed-audio,
    // found by its own permlink or the Hive post it is linked to.
    const since = new Date(new Date(session.startedAt).getTime() - 60 * 60 * 1000);
    const video = await db.collection('embed-video').findOne({
      owner: session.viewer,
      $or: [{ permlink }, { hive_permlink: permlink }],
      createdAt: { $gte: since },
    }, { projection: { _id: 1 } });
    const audio = video ? null : await db.collection('embed-audio').findOne({
      owner: session.viewer,
      $or: [{ permlink }, { post_permlink: permlink }],
      createdAt: { $gte: since },
    }, { projection: { _id: 1 } });
    if (!video && !audio) return res.json({ ok: false, reason: 'no_matching_upload' });
    // The upload's own row, not the permlink it was named by: its asset permlink and
    // its Hive permlink are the same upload.
    const gateUpload = video ? `embed-video:${video._id}` : `embed-audio:${audio._id}`;

    const impressions = db.collection(AD_IMPRESSIONS_COLLECTION);
    const mine = await impressions.findOne(
      { sid, campaignId: session.campaignId },
      { projection: { completed: 1 } },
    );
    if (!mine) return res.json({ ok: false, reason: 'spot_not_played' });
    if (mine.completed) return res.json({ ok: true, already: true });

    if (await impressions.findOne({ gateUpload, completed: true }, { projection: { _id: 1 } })) {
      return res.json({ ok: false, reason: 'upload_already_counted' });
    }
    const capFrom = new Date(new Date(session.startedAt).getTime() - AD_FREQUENCY_CAP_MINUTES * 60 * 1000);
    if (await impressions.findOne({
      campaignId: session.campaignId,
      owner: session.viewer,
      completed: true,
      completedAt: { $gte: capFrom },
      sid: { $ne: sid },
    }, { projection: { _id: 1 } })) {
      return res.json({ ok: false, reason: 'frequency_cap' });
    }

    const counted = await recordDelivery({
      db,
      sid,
      app: session.app,
      campaignId: session.campaignId,
      facts: {
        campaignId: session.campaignId,
        owner: session.viewer,
        permlink,
        country: session.country || null,
        gateUpload,
      },
      completed: true,
    });
    // Not counted: another session completed on this upload in the same moment (the
    // unique index refused this one), or the write failed and was logged.
    if (!counted) return res.json({ ok: false, reason: 'not_counted' });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[ad-serve] gate confirmation failed:', err && err.message);
    return res.json({ ok: false });
  }
});

/**
 * When a Skip may be offered on a spot of this length, or null for never.
 *
 * One definition, used by both the session payload and the info endpoint, because a
 * page that decided this for itself could offer a skip on a spot the server thinks is
 * unskippable and there would be no way to tell which was right.
 */
/** May this roll campaign play as a live stream's pre-roll? By its booked slot:
 *  percent bookings must be in AD_LIVE_ROLL_SLOT_PERCENTS; a legacy booking in
 *  seconds only when it was sold as a pre-roll (0 s). */
function liveRollSlotAllowed(c) {
  const pct = Number(c && c.slotPercent);
  if (c && c.slotPercent != null && Number.isFinite(pct)) return AD_LIVE_ROLL_SLOT_PERCENTS.includes(pct);
  return (Number(c && c.slotPosition) || 0) === 0 && AD_LIVE_ROLL_SLOT_PERCENTS.includes(0);
}

function skipAfterFor(durationSeconds) {
  const d = Number(durationSeconds);
  if (!Number.isFinite(d) || d <= AD_SKIP_MIN_SPOT_SECONDS) return null;
  // Never a skip that lands at or past the end: on a spot barely over the threshold
  // that is a button which appears just as the ad finishes, which is worse than none.
  return AD_SKIP_AFTER_SECONDS < d ? AD_SKIP_AFTER_SECONDS : null;
}

/* ─── POST /m/:sid/skipped — the viewer pressed Skip on a spot ────────── */
/**
 * A skipped spot counts as WATCHED.
 *
 * The button only appears after the threshold, so pressing it means the viewer sat
 * through the part we ask them to sit through and then chose to move on. That is a
 * delivered impression by any honest reading: they saw the ad, they know whose it was,
 * and the alternative — billing nothing — would mean an advertiser is charged less the
 * more clearly their message landed in the time it had.
 *
 * It also removes a perverse incentive on our side. Without this, every skip is
 * revenue we lose, and the cheapest way to protect revenue would be to make skipping
 * harder. Counting it means the skip costs us nothing and can stay generous.
 *
 * recordDelivery's own transition guard makes this idempotent: a second press, or a
 * press on a spot the segments already completed, changes nothing and bills nothing
 * twice.
 */
/* ─── POST /m/:sid/w — seconds of the spot that actually played ───────── */
/**
 * What the viewer really saw, reported by the player.
 *
 * 🚨 THIS IS NOW THE PRIMARY DELIVERY SIGNAL. Segment fetches measure what a player
 * DOWNLOADED, and a player downloads ahead of what it shows: a five-segment 29s spot
 * asks for its closing segment around eleven seconds in, and does not put that segment
 * on screen until 24.6s. Billing off fetches therefore over-counted the buffered and
 * under-counted the watched at the same time, and with a threshold of half the
 * booking it managed to count nothing at all — spots stayed `started` forever and
 * their campaigns never left `scheduled`.
 *
 * So the player says how many seconds of ad it actually played, and AD_COUNT_AFTER_SECONDS
 * decides when that is worth billing. Three seconds on screen is a delivered
 * impression: the advertiser was seen, the creator carried it, both get paid.
 *
 * `watchedSeconds` is kept whatever the verdict, as a high-water mark, so how much of
 * a spot people really sit through stays an answerable question separately from who
 * got paid. A spot billed at three seconds and watched to 29 are both true of the same
 * row.
 *
 * NOT TAKEN ON TRUST, but the check is arithmetic rather than a puzzle: you cannot
 * have watched N seconds in fewer than N seconds of wall clock. A script that opens a
 * session and immediately claims the whole spot is credited with the time that has
 * really passed, which is none. That is the same property the pacing rule had, at a
 * threshold a genuine three-second view can actually reach.
 *
 * 🚨 The pre-upload gate is exempt. It completes on POST /:sid/posted, with a real
 * video to point at, because there the person watching is the person being paid and
 * "watch it and get credited" is a loop somebody can sit in. Watching it still records
 * the seconds; it just never bills.
 */
router.post('/:sid/w', servingVisible, express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ ok: false });

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.campaignId) return res.json({ ok: false, reason: 'no_spot' });

    // A spot cannot be watched for longer than it runs. The extra second absorbs the
    // drift between a creative's declared length and its real one — see the note on
    // LANDING_MARGIN_S in the players: the two disagree by tens of milliseconds and a
    // viewer who sits through the whole thing should not be clipped for it.
    const booked = Number(session.adDurationSeconds) || 0;
    const claimed = Number(req.body && req.body.seconds);
    if (!Number.isFinite(claimed) || claimed < 0) return res.json({ ok: false, reason: 'bad_seconds' });
    const asked = booked > 0 ? Math.min(claimed, booked + 1) : claimed;

    /* Credited against the clock, not against the claim. adFirstFetchAt is when the
     * first byte of the spot was actually served; before that exists nothing has
     * played, whatever the client says. Falling back to startedAt would credit the
     * time spent deciding to show the spot, which on shorts is the whole gap between
     * one short ending and the spot being taken. */
    const firstAt = session.adFirstFetchAt ? new Date(session.adFirstFetchAt).getTime() : null;
    const elapsed = firstAt ? (Date.now() - firstAt) / 1000 : 0;
    const credited = Math.max(0, Math.min(asked, elapsed));

    const bills = session.surface !== 'upload' && credited >= AD_COUNT_AFTER_SECONDS;

    await recordDelivery({
      db,
      sid,
      app: session.app,
      campaignId: session.campaignId,
      facts: {
        campaignId: session.campaignId,
        // The gate's impression belongs to the UPLOADER, who is the viewer there. Every
        // other surface credits the creator whose content carried the spot.
        owner: session.surface === 'upload' ? session.viewer : session.owner,
        permlink: session.permlink,
        country: session.country || null,
        ...(session.surface === 'live' ? { live: true } : {}),
      },
      // Never $set alongside $max on the same field — see recordDelivery.
      maxFacts: { watchedSeconds: Math.round(credited * 100) / 100 },
      completed: bills,
    });
    return res.json({ ok: true, counted: bills, credited: Math.round(credited * 100) / 100 });
  } catch (err) {
    console.error('[ad-serve] watch beat failed:', err && err.message);
    return res.json({ ok: false });
  }
});

router.post('/:sid/skipped', servingVisible, express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ ok: false });

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.campaignId) return res.json({ ok: false, reason: 'no_spot' });
    // The pre-upload spot has no Skip, and is completed by POST /:sid/posted only,
    // against the upload it gated. A skip there would complete it without one.
    if (session.surface === 'upload') return res.json({ ok: false, reason: 'completes_on_post' });

    await recordDelivery({
      db,
      sid,
      app: session.app,
      campaignId: session.campaignId,
      facts: {
        campaignId: session.campaignId,
        owner: session.owner,
        permlink: session.permlink,
        country: session.country || null,
        // Kept so "how often is this creative skipped" is answerable without joining
        // anything. It is a real signal about a spot, and a skipped impression is not
        // the same as one watched to the end even though both are billed.
        skipped: true,
        ...(session.surface === 'live' ? { live: true } : {}),
      },
      completed: true,
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[ad-serve] skip record failed:', err && err.message);
    return res.json({ ok: false });
  }
});

/* ─── POST /m/:sid/banner-shown — an OVERLAY banner was displayed ─────── */
/**
 * Record a banner impression the server cannot see for itself.
 *
 * A burned banner measures itself: the player has to fetch bytes only we can produce,
 * so delivery is a fact we observe. An overlay is drawn by the page from an asset on a
 * CDN, and nothing about that reaches us. So the client reports it, and this is
 * necessarily weaker evidence than a segment fetch.
 *
 * It is not taken on trust. The banner has to have been on screen for most of what was
 * booked, measured from when the SERVER handed the session over, so a page cannot claim
 * an impression the moment it loads. That is the same shape as the pacing rule on the
 * burned path, and for the same reason: an advertiser should pay for seconds that
 * actually elapsed.
 *
 * 🚨 Overlay sessions ONLY. A burned playback is measured properly and must never be
 * able to shortcut that by claiming here instead.
 */
router.post('/:sid/banner-shown', servingVisible, express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ ok: false });

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.banner) return res.json({ ok: false, reason: 'no_banner' });
    if (session.bannerMode !== 'overlay') return res.json({ ok: false, reason: 'not_an_overlay' });

    const booked = Number(session.banner.seconds) || 0;
    const elapsed = (Date.now() - new Date(session.startedAt).getTime()) / 1000;
    // The same fraction the burned path paces against, so the two agree about what
    // counts as shown.
    if (booked > 0 && elapsed < booked * AD_PACING_MIN_FRACTION) {
      return res.json({ ok: false, reason: 'too_soon', elapsed: Math.round(elapsed) });
    }

    await recordDelivery({
      db,
      sid,
      app: session.app,
      campaignId: session.banner.campaignId,
      facts: {
        campaignId: session.banner.campaignId,
        owner: session.owner,
        permlink: session.permlink,
        country: session.country || null,
        // So overlay-delivered impressions can be told apart from burned ones in any
        // report. They are worth the same, and they are not the same evidence.
        bannerOverlay: true,
        ...(session.surface === 'live' ? { live: true } : {}),
      },
      completed: true,
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[ad-serve] overlay banner record failed:', err && err.message);
    return res.json({ ok: false });
  }
});

/* ─── POST /m/:sid/dismiss — the viewer closed the banner ─────────────── */
/**
 * Stop showing this session's banner.
 *
 * 🚨 THE PIXELS ALREADY SENT CANNOT BE TAKEN BACK. A banner is composited into the
 * frame, which is the whole reason it cannot be hidden with a CSS rule, and that cuts
 * both ways: whatever the player has already buffered still carries it. What this can
 * do is make every segment from here on clean, and the client flushes its buffer so
 * the change is reached in about a second rather than whenever the buffer drains.
 *
 * The impression is NOT withdrawn. It was delivered: the banner was on screen and the
 * viewer saw enough of it to want it gone. Dismissal is recorded alongside it instead,
 * because "how often is this closed" is a real signal about a creative and refunding
 * the impression would make closing it an attack on the advertiser.
 *
 * Deliberately unauthenticated, like every other route here. The worst a forged call
 * can do is remove an ad from somebody else's playback if they also know their session
 * id, which is not a thing worth defending against.
 */
router.post('/:sid/dismiss', servingVisible, express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    if (!/^[0-9a-f]{32}$/.test(sid)) return res.status(400).json({ ok: false });

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session || !session.banner) return res.json({ ok: false, reason: 'no_banner' });

    await db.collection(SESSIONS).updateOne(
      { sid, bannerDismissedAt: null },
      { $set: { bannerDismissedAt: new Date() } },
    );
    // Recorded on the impression too, so a creative that people close can be seen for
    // what it is without joining two collections to find out.
    await db.collection(AD_IMPRESSIONS_COLLECTION).updateOne(
      { sid, campaignId: session.banner.campaignId },
      { $set: { bannerDismissed: true, bannerDismissedAt: new Date() } },
    ).catch(() => {});
    return res.json({ ok: true });
  } catch (err) {
    console.error('[ad-serve] banner dismiss failed:', err && err.message);
    return res.json({ ok: false });
  }
});

/**
 * Hand over one segment of the spot.
 *
 * Normally a redirect to the CDN, which is the cheap path and the one that has always
 * run. When the playlist recorded that this session's audio has to match the video's,
 * the re-encoded copy is sent from disk instead — and if that copy cannot be produced,
 * the redirect still happens. A spot that fails to render on one browser is a smaller
 * failure than a segment that does not arrive at all.
 */
// How long a spot segment waits on a shape probe the playlist started (see above).
// Normally a Mongo hit or a finished ffprobe; this only bounds a gateway that hangs.
const LATE_PROBE_MS = 5000;

/**
 * The re-encode target for a session whose playlist went out before the shapes were
 * known. Decided ONCE and saved on the session, so every segment of the spot is
 * encoded the same way: a spot whose segments disagree would change shape part way
 * through, which is the thing conforming exists to prevent. A probe that has not
 * answered in time decides with what there is (the gain alone), for the same reason.
 */
async function lateConformTarget(session) {
  const from = session.adConformFrom;
  if (!from) return null;
  const [c, a] = await Promise.all([
    shapeWithin(from.content, LATE_PROBE_MS),
    shapeWithin(from.ad, LATE_PROBE_MS),
  ]);
  const target = targetFor(c || null, a || null, { viewer: session.viewer });
  // First writer wins; a later caller reading a saved target never gets here.
  const r = await getDb().collection(SESSIONS).findOneAndUpdate(
    { sid: session.sid, adConformTo: null },
    { $set: { adConformTo: target } },
    { returnDocument: 'after' },
  ).catch(() => null);
  const saved = r && (r.value !== undefined ? r.value : r);
  if (saved && saved.adConformTo) return saved.adConformTo;
  if (!saved) {
    // Someone else decided first: use theirs.
    const cur = await getDb().collection(SESSIONS).findOne({ sid: session.sid }, { projection: { adConformTo: 1 } })
      .catch(() => null);
    if (cur && cur.adConformTo) return cur.adConformTo;
  }
  return target;
}

async function sendSegment(res, seg, session) {
  const target = session.adConformTo || await lateConformTarget(session).catch(() => null);
  if (target) {
    const file = await conformedSegment(seg.url, target).catch(() => null);
    if (file) {
      res.type('video/mp2t');
      return res.sendFile(file);
    }
  }
  // A browser follows our 302 with `Origin: null`, which only the Bunny zones accept.
  // On any other gateway (ipfs.3speak.tv while Bunny is down) serve the bytes from
  // here instead; if even that fails, the redirect is no worse than before.
  if (!isRedirectSafe(seg.url)) {
    const relayed = await relayedSegment(seg.url).catch(() => null);
    if (relayed) {
      res.type('video/mp2t');
      return res.sendFile(relayed);
    }
  }
  return res.redirect(302, seg.url);
}

router.get('/:sid/:n', servingVisible, async (req, res) => {
  try {
    const sid = str(req.params.sid, 64);
    const n = str(req.params.n, 8);
    // `am<i>` is a middle segment, which only appears when the audio is being fixed.
    if (!/^[0-9a-f]{32}$/.test(sid) || !/^(a|b|ab|am\d{1,3})$/.test(n)) return res.status(400).send('bad request');

    const db = getDb();
    const session = await db.collection(SESSIONS).findOne({ sid });
    if (!session) return res.status(404).send('expired');

    if (!session.adManifestUrl) return res.status(404).send('no spot on this session');
    // `?v=`: the rendition a standalone spot's player is on (see short.m3u8).
    const segments = await loadAdSegments(session.adManifestUrl, session.adTrimSeconds, variantParam(req));
    const mid = n.startsWith('am') ? parseInt(n.slice(2), 10) : null;
    const seg = mid != null ? segments[mid] : (n === 'a' ? segments[0] : segments[segments.length - 1]);
    if (!seg) return res.status(404).send('no such segment');

    /* Pacing: the closing segment cannot be reached before the spot has had time to
     * play. Same deal as the banner — the bytes go out regardless, they just do not
     * count, so a script cannot bank a completed impression in one round trip.
     *
     * 🚨 AD_COUNT_AFTER_SECONDS, not the spot's whole length. This used to require
     * half the booking to have elapsed before the closing fetch, and a player that
     * buffers ahead asks for that segment long before it plays it: a five-segment 29s
     * spot was requesting it around eleven seconds in against a 14.5s threshold, so
     * the spot could never complete and the campaign sat at `scheduled` with nothing
     * delivered while it was visibly serving. What is being billed for is now three
     * seconds of ad on screen, so that is what the wall clock is measured against
     * here too. POST /:sid/w is the primary path; this stays as the backstop for any
     * player that reports no playback of its own. */
    const needs = (n === 'a' || mid != null) ? 0 : AD_COUNT_AFTER_SECONDS;
    if (await pacingRefusal(db, session, sid, needs)) {
      res.set('Cache-Control', 'no-store');
      return sendSegment(res, seg, session);
    }

    // Record BEFORE redirecting: the bytes are about to be served either way, and
    // a redirect that fails to record is an ad we gave away.
    await recordDelivery({
      db,
      sid,
      app: session.app,
      campaignId: session.campaignId,
      facts: {
        campaignId: session.campaignId,
        owner: session.owner,
        permlink: session.permlink,
        country: session.country || null,
        // A live stream's pre-roll: paid to the host as a streamer (adPayouts.js).
        ...(session.surface === 'live' ? { live: true } : {}),
      },
      /* 🚨 Watching the PRE-UPLOAD spot does not complete it. Posting does.
       *
       * Every other surface is watched by somebody consuming content, so reaching the
       * end of the spot is the whole of what the advertiser bought. The gate is
       * different: the person watching is the person being paid, so "watch it and get
       * credited" is a loop somebody can sit in — open the studio, watch, never post,
       * repeat. The frequency cap bounds that but does not close it.
       *
       * So the gate records a STARTED impression here and is completed by
       * POST /:sid/posted, which will not accept a claim without a video to point at.
       * An advertiser is then paying for spots watched by people who actually published,
       * which is what a pre-upload placement is for. */
      completed: session.surface === 'upload' ? false : (n === 'b' || n === 'ab'),
    });

    res.set('Cache-Control', 'no-store');
    return sendSegment(res, seg, session);
  } catch (err) {
    console.error('[ad-serve] segment failed:', err && err.message);
    return res.status(502).send('unavailable');
  }
});

module.exports = router;
/* Reachable for scripts/test-ad-selfpromo.cjs. The trim rule is arithmetic on a
 * segment list with a boundary condition, which is exactly the kind of thing that
 * is cheap to test directly and expensive to test through a live playback. */
module.exports.__test = { trimOf, adSecondsFor, selfPromoAllowedOn, loadAdSegments, inAudioCooldown };
