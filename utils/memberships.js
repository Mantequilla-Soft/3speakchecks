/**
 * Channel memberships: the shared pieces of routes/memberships.js,
 * services/channelMembershipsSync.js and the members-only Stories filter.
 *
 * A viewer becomes a member of a channel by subscribing to one of the channel's
 * offers on the Okinoko subs contract (Magi). The checker is the source of truth
 * the rest of 3Speak reads (the gate, live.3speak.tv, the frontend):
 *
 *   channel-membership-settings  what the creator configured (signed PUT)
 *   channel-memberships          one row per (channel, member), synced from the
 *                                contract every 2 minutes
 *   paid-playlists               playlists a creator sells for a one-time offer
 *   playlist-purchases           who bought which paid playlist (lifetime access)
 *   paid-posts                   members-only posts that can also be unlocked once
 *   post-purchases               who unlocked which post (lifetime, no membership needed)
 *
 * Env:
 *   MEMBERSHIPS_ENABLED          'true' switches the routes and the sync on (off by default)
 *   MEMBERSHIPS_REQUIRE_PRO      'false' lets any creator enable memberships (default: Pro only)
 *   MEMBERSHIPS_GRACE_HOURS      how long after next billing a sub still counts (default 24)
 *   MEMBERSHIPS_INTERNAL_KEY     when set, /memberships/entitled needs it in x-api-key
 *   MEMBERSHIPS_SYNC_INTERVAL_SEC sync cadence (default 120)
 */
const crypto = require('crypto');

const SETTINGS = 'channel-membership-settings';
const MEMBERSHIPS = 'channel-memberships';
const PAID_PLAYLISTS = 'paid-playlists';
const PURCHASES = 'playlist-purchases';
const PAID_POSTS = 'paid-posts';
const POST_PURCHASES = 'post-purchases';

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const TOKEN_ASSET_RE = /^token:[A-Za-z0-9]{8,80}$/;
const INTERVAL_RE = /^[a-z]{3,16}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;
const PLAYLIST_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const PERMLINK_RE = /^[a-z0-9-]{1,255}$/;

const PERK_KEYS = ['chatOnly', 'earlyAccess', 'polls', 'stories', 'emotes', 'newMemberAlert', 'wall'];
const MAX_OFFERS = 10;
const MAX_INTERVALS = 6;
const MAX_BADGE_NAME = 24;
const MAX_SHOP_DISCOUNT = 50;
const DEFAULT_BADGE_NAME = 'Member';

// Read per call, so a test (or an operator) can flip it without a reload.
const membershipsEnabled = () => String(process.env.MEMBERSHIPS_ENABLED || '').toLowerCase() === 'true';
const requirePro = () => String(process.env.MEMBERSHIPS_REQUIRE_PRO || 'true').toLowerCase() !== 'false';
const graceMs = () => {
    const h = parseFloat(process.env.MEMBERSHIPS_GRACE_HOURS);
    return (Number.isFinite(h) && h >= 0 ? h : 24) * 60 * 60 * 1000;
};

const normUser = (u) => String(u || '').trim().toLowerCase().replace(/^@/, '');

/** 'hive' | 'hbd' | 'token:<contractId>', or null for anything else. */
function normalizeAsset(raw) {
    const s = String(raw || '').trim();
    const lower = s.toLowerCase();
    if (lower === 'hive' || lower === 'hbd') return lower;
    if (TOKEN_ASSET_RE.test(s)) return s;
    return null;
}

/**
 * Whole months from `since` to `now`, the way a person counts them: Jan 15 to
 * Feb 14 is 0, to Feb 15 is 1. An anniversary on a day the month does not have
 * (Jan 31 in February) falls on the month's last day.
 */
function monthsBetween(since, now = new Date()) {
    if (since === null || since === undefined || since === '') return 0;
    const s = new Date(since);
    const n = new Date(now);
    if (!Number.isFinite(s.getTime()) || !Number.isFinite(n.getTime()) || n <= s) return 0;
    let months = (n.getUTCFullYear() - s.getUTCFullYear()) * 12 + (n.getUTCMonth() - s.getUTCMonth());
    const daysInMonth = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0)).getUTCDate();
    const anniversary = Date.UTC(
        n.getUTCFullYear(), n.getUTCMonth(), Math.min(s.getUTCDate(), daysInMonth),
        s.getUTCHours(), s.getUTCMinutes(), s.getUTCSeconds(), s.getUTCMilliseconds(),
    );
    if (n.getTime() < anniversary) months -= 1;
    return Math.max(0, months);
}

/** JSON with every object's keys sorted, so the signer and the checker hash the same bytes. */
function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort()
            .filter((k) => value[k] !== undefined)
            .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
}

const bodyHash = (value) => crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');

/**
 * The message a creator (or @threespeak for them) signs to change their channel's
 * membership settings ('settings') or a paid playlist ('playlist'). Must match the
 * preview API signer (server/index.cjs, see CHANGES-checker.md).
 */
const signedMessage = (kind, channel, hash, timestamp) =>
    ['3speak-memberships', kind, channel, hash, String(timestamp)].join('|');

const fail = (error) => ({ ok: false, error });

/** Validate a settings body. { ok, value } or { ok: false, error }. */
function normalizeSettings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('settings must be an object');
    const out = {};
    if (typeof raw.enabled !== 'boolean') return fail('enabled must be true or false');
    out.enabled = raw.enabled;

    const offers = raw.offers === undefined ? [] : raw.offers;
    if (!Array.isArray(offers) || offers.length > MAX_OFFERS) return fail(`offers must be a list of at most ${MAX_OFFERS}`);
    out.offers = [];
    const seen = new Set();
    for (const o of offers) {
        const offerId = Number(o && o.offerId);
        if (!Number.isInteger(offerId) || offerId <= 0) return fail('offerId must be a positive integer');
        if (seen.has(offerId)) return fail('an offer is listed twice');
        seen.add(offerId);
        const asset = normalizeAsset(o.asset);
        if (!asset) return fail("asset must be 'hive', 'hbd' or 'token:<contractId>'");
        const intervals = o.intervals === undefined ? [] : o.intervals;
        if (!Array.isArray(intervals) || intervals.length > MAX_INTERVALS) return fail(`intervals must be a list of at most ${MAX_INTERVALS}`);
        const cleanIntervals = [];
        for (const iv of intervals) {
            const interval = String((iv && iv.interval) || '');
            const price = Number(iv && iv.price);
            if (!INTERVAL_RE.test(interval)) return fail('invalid interval');
            if (!Number.isFinite(price) || price <= 0 || price > 1e9) return fail('price must be a positive number');
            cleanIntervals.push({ interval, price });
        }
        out.offers.push({ offerId, asset, intervals: cleanIntervals });
    }

    if (raw.color === undefined || raw.color === null || raw.color === '') out.color = null;
    else {
        const color = String(raw.color).toLowerCase();
        if (!COLOR_RE.test(color)) return fail('color must be #rrggbb');
        out.color = color;
    }

    if (raw.badgeName === undefined || raw.badgeName === null || raw.badgeName === '') out.badgeName = DEFAULT_BADGE_NAME;
    else {
        // eslint-disable-next-line no-control-regex
        const name = String(raw.badgeName).replace(/[\u0000-\u001f\u007f]/g, '').trim();
        if (!name || name.length > MAX_BADGE_NAME) return fail(`badgeName must be 1 to ${MAX_BADGE_NAME} characters`);
        out.badgeName = name;
    }

    const perks = raw.perks === undefined ? {} : raw.perks;
    if (!perks || typeof perks !== 'object' || Array.isArray(perks)) return fail('perks must be an object');
    out.perks = {};
    for (const k of PERK_KEYS) {
        if (perks[k] !== undefined && typeof perks[k] !== 'boolean') return fail(`perks.${k} must be true or false`);
        out.perks[k] = perks[k] === true;
    }

    const pct = raw.shopDiscountPct === undefined ? 0 : Number(raw.shopDiscountPct);
    if (!Number.isInteger(pct) || pct < 0 || pct > MAX_SHOP_DISCOUNT) return fail(`shopDiscountPct must be a whole number from 0 to ${MAX_SHOP_DISCOUNT}`);
    out.shopDiscountPct = pct;
    return { ok: true, value: out };
}

/** Validate a paid playlist body ({ playlistId, offerId, asset, price, enabled }). */
function normalizePaidPlaylist(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('playlist must be an object');
    const playlistId = String(raw.playlistId || '');
    if (!PLAYLIST_ID_RE.test(playlistId)) return fail('invalid playlistId');
    const enabled = raw.enabled === undefined ? true : raw.enabled;
    if (typeof enabled !== 'boolean') return fail('enabled must be true or false');
    const offerId = Number(raw.offerId);
    if (!Number.isInteger(offerId) || offerId <= 0) return fail('offerId must be a positive integer');
    const asset = normalizeAsset(raw.asset);
    if (!asset) return fail("asset must be 'hive', 'hbd' or 'token:<contractId>'");
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price <= 0 || price > 1e9) return fail('price must be a positive number');
    return { ok: true, value: { playlistId, offerId, asset, price, enabled } };
}

/** Validate a paid post body ({ permlink, offerId, asset, price, enabled }). */
function normalizePaidPost(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('post must be an object');
    const permlink = String(raw.permlink || '');
    if (!PERMLINK_RE.test(permlink)) return fail('invalid permlink');
    const enabled = raw.enabled === undefined ? true : raw.enabled;
    if (typeof enabled !== 'boolean') return fail('enabled must be true or false');
    const offerId = Number(raw.offerId);
    if (!Number.isInteger(offerId) || offerId <= 0) return fail('offerId must be a positive integer');
    const asset = normalizeAsset(raw.asset);
    if (!asset) return fail("asset must be 'hive', 'hbd' or 'token:<contractId>'");
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price <= 0 || price > 1e9) return fail('price must be a positive number');
    return { ok: true, value: { permlink, offerId, asset, price, enabled } };
}

/** Settings as the public reads show them: defaults for a channel that never set any. */
function publicSettings(channel, doc) {
    const d = doc || {};
    return {
        channel,
        enabled: d.enabled === true,
        offers: Array.isArray(d.offers) ? d.offers : [],
        color: d.color || null,
        badgeName: d.badgeName || DEFAULT_BADGE_NAME,
        perks: Object.fromEntries(PERK_KEYS.map((k) => [k, !!(d.perks && d.perks[k])])),
        shopDiscountPct: Number.isInteger(d.shopDiscountPct) ? d.shopDiscountPct : 0,
        updatedAt: d.updatedAt || null,
    };
}

/** The channels (of `channels`, or all) where `member` holds an active membership. */
async function activeChannelsOf(db, member, channels = null) {
    const user = normUser(member);
    if (!ACCOUNT_RE.test(user)) return new Set();
    const q = { member: user, active: true };
    if (channels) q.channel = { $in: [...new Set(channels)] };
    const rows = await db.collection(MEMBERSHIPS).find(q, { projection: { _id: 0, channel: 1 } }).toArray();
    return new Set(rows.map((r) => r.channel));
}

/**
 * Members-only Stories: drop the ones `viewer` may not see. A story flagged
 * `story_members_only` stays for its owner and for active members of the owner's
 * channel; everyone else (signed out included) never gets it.
 */
async function dropMembersOnly(db, docs, viewer, ownerOf = (d) => d.owner) {
    const locked = docs.filter((d) => d.story_members_only === true && ownerOf(d) !== viewer);
    if (!locked.length) return docs;
    const memberOf = viewer ? await activeChannelsOf(db, viewer, locked.map(ownerOf)) : new Set();
    return docs.filter((d) => d.story_members_only !== true || ownerOf(d) === viewer || memberOf.has(ownerOf(d)));
}

// Index builds run once per process (utils/db.js connectToMongo). Partial unique
// indexes: only real rows (string keys) are held to uniqueness.
const str = { $type: 'string' };
const INDEXES = [
    [SETTINGS, { channel: 1 }, { unique: true, partialFilterExpression: { channel: str }, name: 'cms_channel_unique' }],
    [SETTINGS, { enabled: 1 }, { name: 'cms_enabled' }],
    [MEMBERSHIPS, { channel: 1, member: 1 }, { unique: true, partialFilterExpression: { channel: str, member: str }, name: 'cm_channel_member_unique' }],
    [MEMBERSHIPS, { member: 1, active: 1 }, { name: 'cm_member_active' }],
    [MEMBERSHIPS, { channel: 1, active: 1, since: 1 }, { name: 'cm_channel_active_since' }],
    [MEMBERSHIPS, { activatedAt: 1 }, { name: 'cm_activated' }],
    [PAID_PLAYLISTS, { playlistId: 1 }, { unique: true, partialFilterExpression: { playlistId: str }, name: 'pp_playlist_unique' }],
    [PAID_PLAYLISTS, { channel: 1 }, { name: 'pp_channel' }],
    [PAID_PLAYLISTS, { offerId: 1 }, { name: 'pp_offer' }],
    [PURCHASES, { playlistId: 1, buyer: 1 }, { unique: true, partialFilterExpression: { playlistId: str, buyer: str }, name: 'ppu_playlist_buyer_unique' }],
    [PURCHASES, { buyer: 1 }, { name: 'ppu_buyer' }],
    [PURCHASES, { at: -1 }, { name: 'ppu_at' }],
    [PAID_POSTS, { videoId: 1 }, { unique: true, partialFilterExpression: { videoId: str }, name: 'ppo_video_unique' }],
    [PAID_POSTS, { offerId: 1 }, { unique: true, partialFilterExpression: { offerId: { $type: 'number' } }, name: 'ppo_offer_unique' }],
    [PAID_POSTS, { author: 1, permlink: 1 }, { name: 'ppo_author_permlink' }],
    [PAID_POSTS, { channel: 1 }, { name: 'ppo_channel' }],
    [POST_PURCHASES, { videoId: 1, buyer: 1 }, { unique: true, partialFilterExpression: { videoId: str, buyer: str }, name: 'pop_video_buyer_unique' }],
    [POST_PURCHASES, { buyer: 1 }, { name: 'pop_buyer' }],
    [POST_PURCHASES, { at: -1 }, { name: 'pop_at' }],
];

async function ensureMembershipIndexes(db) {
    for (const [coll, key, opts] of INDEXES) {
        try { await db.collection(coll).createIndex(key, opts); }
        catch (e) { console.warn(`[memberships] index ${coll} ${JSON.stringify(key)}: ${e.message}`); }
    }
}

module.exports = {
    SETTINGS, MEMBERSHIPS, PAID_PLAYLISTS, PURCHASES, PAID_POSTS, POST_PURCHASES,
    ACCOUNT_RE, PLAYLIST_ID_RE, PERMLINK_RE, PERK_KEYS, MAX_SHOP_DISCOUNT, DEFAULT_BADGE_NAME,
    membershipsEnabled, requirePro, graceMs, normUser, normalizeAsset,
    monthsBetween, canonicalJson, bodyHash, signedMessage,
    normalizeSettings, normalizePaidPlaylist, normalizePaidPost, publicSettings,
    activeChannelsOf, dropMembersOnly, ensureMembershipIndexes,
};
