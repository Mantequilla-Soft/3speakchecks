/**
 * Channel memberships sync (Okinoko subs contract on Magi -> channel-memberships,
 * playlist-purchases). Modelled on services/premiumSubsSync.js and reads the same
 * Hasura indexer.
 *
 * Every run:
 *   1. The offers creators listed in their channel-membership-settings (enabled
 *      ones) and the one-time offers behind their paid-playlists.
 *   2. Those offers from `oki_subs_offer_current`. An offer counts for a channel
 *      ONLY when its provider is `hive:<channel>`: listing somebody else's offer
 *      in your settings unlocks nothing.
 *   3. Their subscriptions from `oki_subs_subscription_current`. A sub is active
 *      while status is 'active' and next billing (+ MEMBERSHIPS_GRACE_HOURS, as
 *      collection runs after the due time) is still ahead. paidUntil = next billing.
 *   4. `since` is the start of the current run of membership: the latest
 *      started/reactivated event (`oki_subs_subscriber_history`) when a member
 *      (re)joins, kept while they stay; months = whole months since then.
 *   5. One row per (channel, member). Rows the run did not see active go inactive.
 *   6. Paid playlist and paid post purchases from `oki_subs_onetime_purchases`
 *      (the contract's offer-paid events) for their one-time offers, by provider
 *      again. A post buyer needs no membership.
 *
 * Accounts on the GDPR suppression list (gdpr-suppressed) are skipped, or the next
 * run would bring back what an erasure removed.
 *
 * Named *Sync, not *Worker: services/*Worker.js files are re-read from disk by
 * worker threads on the live box. This one runs in the main process.
 */
const { getDb } = require('../utils/db');
const { ENABLE_MONGO_WRITES } = require('../utils/config');
const M = require('../utils/memberships');

const HASURA_URL = process.env.OKI_HASURA_URL || 'https://api.okinoko.io/hasura/v1/graphql';
const SUBSCRIBER_PREFIX = 'hive:';
const PURCHASE_OVERLAP_MS = 60 * 60 * 1000;
const START_EVENTS = ['started', 'reactivated'];

function stripPrefix(address) {
    const id = String(address || '');
    if (!id.startsWith(SUBSCRIBER_PREFIX)) return null;
    const u = id.slice(SUBSCRIBER_PREFIX.length).toLowerCase();
    return M.ACCOUNT_RE.test(u) ? u : null;
}

// Hasura timestamps are UTC without a zone.
const hasuraDate = (s) => {
    if (!s) return null;
    const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
    return Number.isFinite(d.getTime()) ? d : null;
};

// next_billing_at is unix seconds (0 = none).
const billingDate = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return null;
    return new Date(v < 1e12 ? v * 1000 : v);
};

async function hasura(query, variables) {
    const resp = await fetch(HASURA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
    });
    if (!resp.ok) throw new Error(`Hasura HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.errors) throw new Error(data.errors[0]?.message || 'Hasura GraphQL error');
    return data.data || {};
}

const OFFERS_Q = `
  query MembershipOffers($ids: [numeric!]) {
    rows: oki_subs_offer_current(where: { id: { _in: $ids } }) { id provider asset type state }
  }`;
const SUBS_Q = `
  query MembershipSubs($ids: [numeric!]) {
    rows: oki_subs_subscription_current(where: { offer_id: { _in: $ids } }) {
      subscriber offer_id asset interval status next_billing_at
    }
  }`;
const STARTS_Q = `
  query MembershipStarts($ids: [numeric!], $events: [String!]) {
    rows: oki_subs_subscriber_history(
      where: { offer_id: { _in: $ids }, event: { _in: $events } }
      order_by: { indexer_ts: desc }
    ) { subscriber offer_id event indexer_ts }
  }`;
const PURCHASES_Q = `
  query PlaylistPurchases($ids: [numeric!], $after: timestamp!) {
    rows: oki_subs_onetime_purchases(
      where: { offer_id: { _in: $ids }, indexer_ts: { _gt: $after } }
      order_by: { indexer_ts: asc }
    ) { buyer offer_id provider asset amount indexer_ts indexer_tx_hash }
  }`;

async function suppressedSet(db, names) {
    if (!names.length) return new Set();
    const rows = await db.collection('gdpr-suppressed')
        .find({ _id: { $in: [...new Set(names)] } }, { projection: { _id: 1 } }).toArray();
    return new Set(rows.map((r) => r._id));
}

/**
 * Offer-paid events for the one-time offers behind paid playlists or paid posts.
 * `byOffer`: offerId -> [{ channel, [key] }]. A purchase counts only when the
 * offer's provider is the item's channel. Reads from an hour before the newest
 * stored purchase; re-reading is harmless (unique per item + buyer).
 */
async function syncPurchases(db, { coll, byOffer, key }, providerOf) {
    const ids = [...byOffer.keys()].filter((id) => providerOf.get(id));
    if (!ids.length) return 0;
    const purchases = db.collection(coll);
    const last = await purchases.find({}, { projection: { at: 1 } }).sort({ at: -1 }).limit(1).toArray();
    const after = last.length && last[0].at ? new Date(last[0].at.getTime() - PURCHASE_OVERLAP_MS) : new Date(0);
    const rows = (await hasura(PURCHASES_Q, { ids, after: after.toISOString().slice(0, 19) })).rows || [];
    const suppressed = await suppressedSet(db, rows.map((r) => stripPrefix(r.buyer)).filter(Boolean));
    const ops = [];
    for (const r of rows) {
        const buyer = stripPrefix(r.buyer);
        const offerId = Number(r.offer_id);
        const provider = providerOf.get(offerId);
        const at = hasuraDate(r.indexer_ts);
        if (!buyer || !at || suppressed.has(buyer)) continue;
        if (r.provider && stripPrefix(r.provider) !== provider) continue;
        for (const item of byOffer.get(offerId) || []) {
            if (item.channel !== provider) continue;
            ops.push({
                updateOne: {
                    filter: { [key]: item[key], buyer },
                    update: {
                        $setOnInsert: {
                            [key]: item[key], buyer, channel: item.channel, offerId,
                            asset: M.normalizeAsset(r.asset) || String(r.asset || ''),
                            amount: Number(r.amount) || 0,
                            trxId: String(r.indexer_tx_hash || ''), at,
                        },
                    },
                    upsert: true,
                },
            });
        }
    }
    if (!ops.length || !ENABLE_MONGO_WRITES) return 0;
    const w = await purchases.bulkWrite(ops, { ordered: false });
    return w.upsertedCount || 0;
}

/**
 * Run one sync pass.
 * @returns {{ channels, active, joined, ended, purchases, errors }}
 */
async function syncChannelMemberships() {
    const result = { channels: 0, active: 0, joined: 0, ended: 0, purchases: 0, errors: 0 };
    if (!M.membershipsEnabled()) return { ...result, skipped: true };
    const db = getDb();
    const now = new Date();

    const [settings, paid, paidPosts] = await Promise.all([
        db.collection(M.SETTINGS).find({ enabled: true }, { projection: { channel: 1, offers: 1 } }).toArray(),
        db.collection(M.PAID_PLAYLISTS).find({}, { projection: { playlistId: 1, channel: 1, offerId: 1 } }).toArray(),
        db.collection(M.PAID_POSTS).find({}, { projection: { videoId: 1, channel: 1, offerId: 1 } }).toArray(),
    ]);
    result.channels = settings.length;

    // offerId -> the channels that list it (a provider check below picks the real one).
    const listedBy = new Map();
    for (const s of settings) {
        for (const o of s.offers || []) {
            if (!listedBy.has(o.offerId)) listedBy.set(o.offerId, new Set());
            listedBy.get(o.offerId).add(s.channel);
        }
    }
    const playlistOffers = new Map(); // offerId -> [{ playlistId, channel }]
    for (const p of paid) {
        if (!playlistOffers.has(p.offerId)) playlistOffers.set(p.offerId, []);
        playlistOffers.get(p.offerId).push(p);
    }

    const postOffers = new Map(); // offerId -> [{ videoId, channel }]
    for (const p of paidPosts) {
        if (!postOffers.has(p.offerId)) postOffers.set(p.offerId, []);
        postOffers.get(p.offerId).push(p);
    }

    const allIds = [...new Set([...listedBy.keys(), ...playlistOffers.keys(), ...postOffers.keys()])];
    let offers = [];
    let subs = [];
    let starts = [];
    try {
        if (allIds.length) offers = (await hasura(OFFERS_Q, { ids: allIds })).rows || [];
    } catch (err) {
        console.error('[memberships] Hasura offers query failed:', err.message);
        return { ...result, errors: 1 };
    }
    const providerOf = new Map(offers.map((o) => [Number(o.id), stripPrefix(o.provider)]));

    // A subscription offer counts for the channel that listed it AND provides it.
    const subOfferChannel = new Map();
    for (const [offerId, channels] of listedBy) {
        const provider = providerOf.get(offerId);
        if (provider && channels.has(provider)) subOfferChannel.set(offerId, provider);
    }

    const subIds = [...subOfferChannel.keys()];
    if (subIds.length) {
        try {
            [subs, starts] = await Promise.all([
                hasura(SUBS_Q, { ids: subIds }).then((d) => d.rows || []),
                hasura(STARTS_Q, { ids: subIds, events: START_EVENTS }).then((d) => d.rows || []),
            ]);
        } catch (err) {
            console.error('[memberships] Hasura subscriptions query failed:', err.message);
            return { ...result, errors: 1 };
        }
    }

    // Latest (re)start per subscriber + offer (rows come newest first).
    const startedAt = new Map();
    for (const r of starts) {
        const key = `${Number(r.offer_id)}|${stripPrefix(r.subscriber)}`;
        const at = hasuraDate(r.indexer_ts);
        if (at && !startedAt.has(key)) startedAt.set(key, at);
    }

    // The best active sub per (channel, member): the one paid furthest ahead.
    const grace = M.graceMs();
    const best = new Map();
    for (const r of subs) {
        const member = stripPrefix(r.subscriber);
        const offerId = Number(r.offer_id);
        const channel = subOfferChannel.get(offerId);
        if (!member || !channel || member === channel) continue;
        if (r.status !== 'active') continue;
        const paidUntil = billingDate(r.next_billing_at);
        if (paidUntil && paidUntil.getTime() + grace < now.getTime()) continue;
        const key = `${channel}|${member}`;
        const prev = best.get(key);
        const rank = paidUntil ? paidUntil.getTime() : Number.MAX_SAFE_INTEGER;
        if (!prev || rank > prev.rank) {
            best.set(key, {
                channel, member, offerId, rank, paidUntil,
                asset: M.normalizeAsset(r.asset) || String(r.asset || ''),
                interval: r.interval || null,
                startedAt: startedAt.get(`${offerId}|${member}`) || null,
            });
        }
    }

    const suppressed = await suppressedSet(db, [...best.values()].map((b) => b.member));
    for (const [key, b] of best) if (suppressed.has(b.member)) best.delete(key);
    result.active = best.size;

    const col = db.collection(M.MEMBERSHIPS);
    try {
        const existing = await col.find({ active: true }, { projection: { channel: 1, member: 1, since: 1, source: 1 } }).toArray();
        const wasActive = new Map(existing.map((r) => [`${r.channel}|${r.member}`, r]));
        const ops = [];
        for (const [key, b] of best) {
            const prev = wasActive.get(key);
            const joining = !prev;
            const since = joining ? (b.startedAt || now) : (prev.since || b.startedAt || now);
            const $set = {
                offerId: b.offerId, asset: b.asset, interval: b.interval,
                paidUntil: b.paidUntil, active: true, since,
                months: M.monthsBetween(since, now), source: 'subs', updatedAt: now,
            };
            if (joining) { $set.activatedAt = now; result.joined++; }
            ops.push({
                updateOne: {
                    filter: { channel: b.channel, member: b.member },
                    update: { $set, $setOnInsert: { channel: b.channel, member: b.member, createdAt: now }, $unset: { endedAt: '' } },
                    upsert: true,
                },
            });
        }
        for (const [key, r] of wasActive) {
            if (best.has(key) || (r.source && r.source !== 'subs')) continue;
            ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: { active: false, endedAt: now, updatedAt: now } } } });
            result.ended++;
        }
        if (ops.length && ENABLE_MONGO_WRITES) await col.bulkWrite(ops, { ordered: false });
    } catch (err) {
        console.error('[memberships] membership write failed:', err.message);
        result.errors++;
    }

    // One-time purchases (lifetime access: rows are never switched off here).
    for (const kind of [
        { coll: M.PURCHASES, byOffer: playlistOffers, key: 'playlistId' },
        { coll: M.POST_PURCHASES, byOffer: postOffers, key: 'videoId' },
    ]) {
        try {
            result.purchases += await syncPurchases(db, kind, providerOf);
        } catch (err) {
            console.error(`[memberships] ${kind.coll} sync failed:`, err.message);
            result.errors++;
        }
    }

    console.log(`[memberships] ${result.channels} channels, ${result.active} active, ${result.joined} joined, ${result.ended} ended, ${result.purchases} purchases, ${result.errors} errors`);
    return result;
}

module.exports = { syncChannelMemberships, _test: { stripPrefix, billingDate, hasuraDate } };
