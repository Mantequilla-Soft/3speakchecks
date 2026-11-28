/**
 * Channel memberships as the points side needs them (ported from hangouts
 * lib/memberships.ts). The checker is the source of truth (utils/memberships.js,
 * routes/memberships.js, services/channelMembershipsSync.js), so where hangouts
 * asked the checker's /memberships/* routes over HTTP (cached a minute), this
 * reads the checker's own collections directly, uncached:
 *
 *   discount  a channel's fixed-price shop items cost shopDiscountPct less for
 *             its members (services/points/shop.js)
 *   emotes    the channel's sticker set is members-only when its creator turned
 *             member emotes on (services/points/shopLive.js)
 *   pay       joining, paid playlists and posts with points
 *             (services/points/membershipPay.js), and the collect keeper
 *             (services/points/membershipCollect.js)
 *
 * The live room perks (member colour and badge in chat, members-only chat and
 * polls, the new member alert) stay in hangouts, which keeps reading the public
 * /memberships/* routes.
 *
 * Off (no member data at all) while MEMBERSHIPS_ENABLED is not 'true', like the
 * checker's routes. A database error means "not a member" for the reads that
 * open something (members-only things stay closed); the reads used before taking
 * points throw instead, so nothing is paid on a guess.
 */
const dbModule = require('../../utils/db');
const M = require('../../utils/memberships');

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const PERMLINK_RE = /^[a-z0-9-]{1,255}$/;

const membershipsEnabled = () => M.membershipsEnabled();

const acct = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').replace(/~watch$/, '').toLowerCase() : '');
const db = () => {
    const d = dbModule.getDb();
    if (!d) throw new Error('memberships: no database');
    return d;
};

function settingsView(channel, doc, playlists) {
    const s = M.publicSettings(channel, doc);
    const pct = Math.floor(Number(s.shopDiscountPct) || 0);
    return {
        channel,
        enabled: s.enabled,
        offers: (s.offers || []).flatMap((o) => {
            const offerId = Number(o && o.offerId);
            if (!Number.isInteger(offerId) || offerId < 0 || typeof o.asset !== 'string') return [];
            const intervals = (Array.isArray(o.intervals) ? o.intervals : []).flatMap((iv) => {
                const price = Number(iv && iv.price);
                return iv && typeof iv.interval === 'string' && Number.isFinite(price) && price > 0 ? [{ interval: iv.interval, price }] : [];
            });
            return [{ offerId, asset: o.asset, intervals }];
        }),
        color: typeof s.color === 'string' && COLOR_RE.test(s.color) ? s.color.toLowerCase() : '',
        badgeName: typeof s.badgeName === 'string' ? s.badgeName.trim().slice(0, 24) : '',
        perks: {
            chatOnly: s.perks.chatOnly === true, earlyAccess: s.perks.earlyAccess === true, polls: s.perks.polls === true,
            stories: s.perks.stories === true, emotes: s.perks.emotes === true, newMemberAlert: s.perks.newMemberAlert === true,
            wall: s.perks.wall === true,
        },
        shopDiscountPct: Math.max(0, Math.min(50, pct)),
        paidPlaylists: (playlists || []).flatMap((pl) => {
            const price = Number(pl.price);
            const offerId = Number(pl.offerId);
            return typeof pl.playlistId === 'string' && pl.playlistId && Number.isInteger(offerId) && offerId >= 0
                && Number.isFinite(price) && price > 0 && typeof pl.asset === 'string'
                ? [{ playlistId: pl.playlistId, channel, offerId, asset: pl.asset, price }] : [];
        }),
    };
}

/** The channel's settings and paid playlists, read now. Throws on a database error. */
async function readSettings(channel) {
    const d = db();
    const [doc, playlists] = await Promise.all([
        d.collection(M.SETTINGS).findOne({ channel }, { projection: { _id: 0 } }),
        d.collection(M.PAID_PLAYLISTS).find({ channel, enabled: { $ne: false } },
            { projection: { _id: 0, playlistId: 1, offerId: 1, asset: 1, price: 1 } }).toArray(),
    ]);
    return doc ? settingsView(channel, doc, playlists) : null;
}

/** The channel's membership settings (null: none, off, or unknown). */
async function channelSettings(channel) {
    const c = acct(channel);
    if (!membershipsEnabled() || !ACCOUNT_RE.test(c)) return null;
    try { return await readSettings(c); } catch (_) { return null; }
}

/** Active settings only: enabled by the creator. */
async function activeSettings(channel) {
    const s = await channelSettings(channel);
    return s && s.enabled ? s : null;
}

/**
 * The looks of those of `users` who are active members of `channel` (others are
 * missing from the map): { color, badgeName, months }.
 */
async function memberLooks(channel, users) {
    const out = new Map();
    const c = acct(channel);
    if (!membershipsEnabled() || !ACCOUNT_RE.test(c)) return out;
    const wanted = [...new Set((users || []).map(acct))].filter((u) => ACCOUNT_RE.test(u) && u !== c);
    if (!wanted.length) return out;
    try {
        const d = db();
        const [rows, doc] = await Promise.all([
            d.collection(M.MEMBERSHIPS).find({ channel: c, member: { $in: wanted }, active: true },
                { projection: { _id: 0, member: 1, since: 1 } }).toArray(),
            d.collection(M.SETTINGS).findOne({ channel: c }, { projection: { _id: 0 } }),
        ]);
        const s = settingsView(c, doc, []);
        const now = new Date();
        for (const r of rows) out.set(r.member, { color: s.color, badgeName: s.badgeName, months: M.monthsBetween(r.since, now) });
    } catch (_) { /* unknown: not a member now */ }
    return out;
}

/** One account's look in `channel`, or null when not a member. */
async function memberLook(channel, user) {
    return (await memberLooks(channel, [user])).get(acct(user)) || null;
}

/**
 * The full answer for one account, used before taking points for something
 * only members may buy (a paid playlist). Throws on a database error.
 */
async function membershipCheck(channel, user) {
    const c = acct(channel);
    const u = acct(user);
    if (!membershipsEnabled() || !ACCOUNT_RE.test(c) || !ACCOUNT_RE.test(u)) return null;
    const d = db();
    const [row, doc] = await Promise.all([
        d.collection(M.MEMBERSHIPS).findOne({ channel: c, member: u, active: true }),
        d.collection(M.SETTINGS).findOne({ channel: c }, { projection: { _id: 0 } }),
    ]);
    if (!row) return { color: '', badgeName: '', months: 0, member: false, since: null, paidUntil: null };
    const s = settingsView(c, doc, []);
    const iso = (v) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);
    return {
        color: s.color, badgeName: s.badgeName, months: M.monthsBetween(row.since, new Date()),
        member: true, since: iso(row.since), paidUntil: iso(row.paidUntil),
    };
}

/** True when `user` is an active member of `channel`. */
async function isMember(channel, user) {
    if (!user) return false;
    return !!(await memberLook(channel, user));
}

/** How much less `user` pays for `channel`'s shop items (0 for non-members). */
async function memberDiscountPct(channel, user) {
    const c = acct(channel);
    const u = acct(user);
    if (!c || !u || c === u) return 0;
    const s = await activeSettings(c);
    if (!s || s.shopDiscountPct <= 0) return 0;
    return (await isMember(c, u)) ? s.shopDiscountPct : 0;
}

/** The member price: `pct` off, rounded down, never below 1. */
function discounted(price, pct) {
    const p = Math.floor(price);
    if (!(pct > 0)) return p;
    return Math.max(1, Math.floor((p * (100 - Math.min(50, pct))) / 100));
}

/** True when `channel`'s sticker set is for its members only (member emotes on). */
async function emotesMembersOnly(channel) {
    const s = await activeSettings(channel);
    return !!(s && s.perks.emotes);
}

/** A paid playlist of `channel` that is for sale. Throws on a database error. */
async function paidPlaylist(channel, playlistId) {
    const c = acct(channel);
    const id = String(playlistId === undefined || playlistId === null ? '' : playlistId).trim();
    if (!membershipsEnabled() || !ACCOUNT_RE.test(c) || !id) return null;
    const s = await readSettings(c);
    return (s && s.paidPlaylists.find((p) => p.playlistId === id)) || null;
}

/**
 * The one-time price of a members-only post its author sells once: null when it
 * is not for sale (or memberships are off). Throws on a database error.
 */
async function paidPost(author, permlink) {
    const a = acct(author);
    const p = String(permlink === undefined || permlink === null ? '' : permlink).trim();
    if (!membershipsEnabled() || !ACCOUNT_RE.test(a) || !PERMLINK_RE.test(p)) return null;
    const row = await db().collection(M.PAID_POSTS).findOne(
        { author: a, enabled: { $ne: false }, $or: [{ permlink: p }, { videoId: p }] },
        { projection: { _id: 0, videoId: 1, permlink: 1, offerId: 1, asset: 1, price: 1 } },
    );
    if (!row) return null;
    const price = Number(row.price);
    const offerId = Number(row.offerId);
    if (!Number.isInteger(offerId) || offerId < 0 || !Number.isFinite(price) || price <= 0 || typeof row.asset !== 'string') return null;
    return {
        author: a, permlink: typeof row.permlink === 'string' && row.permlink ? row.permlink : p,
        videoId: typeof row.videoId === 'string' ? row.videoId : '', offerId, asset: row.asset, price,
    };
}

/**
 * What `user` bought once from `channel` ({ posts, playlists }), so a second
 * payment for the same post or playlist is refused. Throws on a database error
 * (the caller does not take points then).
 */
async function purchases(user, channel) {
    const u = acct(user);
    const c = acct(channel);
    if (!membershipsEnabled() || !ACCOUNT_RE.test(u) || !ACCOUNT_RE.test(c)) return { posts: [], playlists: [] };
    const d = db();
    const q = { buyer: u, channel: c };
    const [postRows, playlistRows] = await Promise.all([
        d.collection(M.POST_PURCHASES).find(q, { projection: { _id: 0, videoId: 1, channel: 1 } }).limit(1000).toArray(),
        d.collection(M.PURCHASES).find(q, { projection: { _id: 0, playlistId: 1, channel: 1 } }).limit(1000).toArray(),
    ]);
    const posts = postRows.length
        ? await d.collection(M.PAID_POSTS).find({ videoId: { $in: postRows.map((r) => r.videoId) } },
            { projection: { _id: 0, videoId: 1, author: 1, permlink: 1 } }).toArray()
        : [];
    const byVideo = new Map(posts.map((p) => [p.videoId, p]));
    return {
        posts: postRows.map((r) => {
            const p = byVideo.get(r.videoId);
            return {
                videoId: typeof r.videoId === 'string' ? r.videoId : '', author: acct((p && p.author) || r.channel),
                permlink: (p && typeof p.permlink === 'string') ? p.permlink : null, channel: acct(r.channel),
            };
        }),
        playlists: playlistRows.filter((r) => typeof r.playlistId === 'string').map((r) => ({ playlistId: r.playlistId, channel: acct(r.channel) })),
    };
}

/**
 * The channels with memberships on and their subscription offers, for the
 * collect keeper. As the creators entered them: the provider is not checked here.
 */
async function membershipChannels() {
    if (!membershipsEnabled()) return [];
    const rows = await db().collection(M.SETTINGS)
        .find({ enabled: true }, { projection: { _id: 0, channel: 1, offers: 1 } })
        .sort({ channel: 1 }).limit(5000).toArray();
    return rows.flatMap((r) => {
        const channel = acct(r.channel);
        if (!ACCOUNT_RE.test(channel)) return [];
        const offers = (Array.isArray(r.offers) ? r.offers : []).flatMap((o) => {
            const offerId = Number(o && o.offerId);
            return o && Number.isInteger(offerId) && offerId > 0 && typeof o.asset === 'string' ? [{ offerId, asset: o.asset }] : [];
        });
        return [{ channel, offers }];
    });
}

module.exports = {
    membershipsEnabled, channelSettings, activeSettings, memberLooks, memberLook, membershipCheck, isMember,
    memberDiscountPct, discounted, emotesMembersOnly, paidPlaylist, paidPost, purchases, membershipChannels,
};
