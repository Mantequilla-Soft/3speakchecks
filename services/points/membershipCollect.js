/**
 * The membership collect keeper (ported from hangouts lib/membershipCollect.ts).
 * A subscription's later intervals sit in the subs contract until someone runs
 * `collect_subscriptions "<offerId>"`, which anyone may do (payouts only ever go
 * to the offer's provider, and only for intervals that are due, so running it
 * again changes nothing).
 *
 * Every POINTS_MEMBERSHIP_COLLECT_MIN minutes (default 60), for every
 * subscription offer of the channels with memberships on (read from the
 * checker's own channel-membership-settings, services/points/memberships.js),
 * the writer sends that call as POINTS_LOG_ACCOUNT (posting key
 * POINTS_LOG_POSTING_KEY), one at a time per offer, through the same Magi client
 * as every points call (services/points/magi.js: it needs the txid and Magi's
 * confirmation and answer, which services/collectSubscriptions.js does not
 * follow), and follows it:
 *
 *   1. Magi confirms the call, and its answer says how many intervals it
 *      collected (`subscriptions collected: N`).
 *   2. For a 3SP offer whose provider is hive:<channel> (read from the Okinoko
 *      indexer, OKI_HASURA_URL), the creator's points ledger is credited with
 *      what the contract's `ocb` events for that transaction paid out, once all N
 *      are indexed. HBD and HIVE offers are only collected (no points). Nothing is
 *      credited from a guess: missing data leaves the run uncredited with a warning.
 *
 * Off without MEMBERSHIPS_ENABLED, SUBS_CONTRACT_ID or POINTS_LOG_POSTING_KEY.
 * Writer only (services/points/commerce.js registers collectTick with the timers).
 */
const { mongoCol, memoryCol } = require('./shopDb');
const { membershipChannels, membershipsEnabled } = require('./memberships');
const { pointsAsset, subsContract } = require('./membershipPay');
const { magi } = require('./magi');
const { pointsStore } = require('./points');
const { ledgerStore, newRow } = require('./ledger');

const COLLECT_RC_LIMIT = 50000;
const GIVE_UP_MS = 60 * 60 * 1000;
/** How long the indexer may take to show the events of a confirmed collect. */
const INDEX_WAIT_MS = 24 * 60 * 60 * 1000;

let store = null;
function runs() {
    return (store = store || mongoCol('points-membership-collects', [
        { keys: { id: 1 }, unique: true },
        { keys: { status: 1, sentAt: 1 } },
        { keys: { offerId: 1, sentAt: -1 } },
    ]));
}
function memoryCollectStore() { return memoryCol([['id']]); }
function setCollectStore(next) { store = next; }

let fetchFn = (input, init) => fetch(input, init);
/** Tests: answer the indexer (null: the real fetch). */
function setCollectIndexerFetch(fn) { fetchFn = fn || ((input, init) => fetch(input, init)); }

const signerAccount = () => String(process.env.POINTS_LOG_ACCOUNT || 'threespeak-pro').trim().toLowerCase();
const signerKey = () => String(process.env.POINTS_LOG_POSTING_KEY || '').trim();
const hasuraUrl = () => process.env.OKI_HASURA_URL || 'https://api.okinoko.io/hasura/v1/graphql';
const collectMinutes = () => {
    const n = Math.floor(Number(process.env.POINTS_MEMBERSHIP_COLLECT_MIN || 60));
    return Number.isFinite(n) && n >= 1 ? n : 60;
};

function collectEnabled() {
    return membershipsEnabled() && !!subsContract() && !!signerKey() && !!signerAccount();
}

let log = (m) => console.log(m);

// ── the indexer ───────────────────────────────────────────────────────────

async function hasura(query, variables) {
    const res = await fetchFn(hasuraUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`indexer ${res.status}`);
    const body = await res.json();
    if ((body.errors && body.errors.length) || !body.data) throw new Error((body.errors && body.errors[0] && body.errors[0].message) || 'indexer: no data');
    return body.data;
}

/** The offer's provider as the contract has it (`hive:<name>`), or null. */
async function offerProvider(offerId) {
    const data = await hasura(
        'query($id: numeric!) { oki_subs_offer_current(where: { id: { _eq: $id } }, limit: 1) { provider } }', { id: offerId },
    );
    const row = (data.oki_subs_offer_current || [])[0];
    return (row && row.provider) || null;
}

/** The `ocb` (collected) events one collect transaction logged for that offer. */
async function collectedEvents(txid, offerId) {
    const data = await hasura(
        `query($tx: String!, $id: numeric!) {
      oki_subs_collected_events(where: { indexer_tx_hash: { _like: $tx }, id: { _eq: $id } }) { amount asset }
    }`,
        { tx: `${txid}-%`, id: offerId },
    );
    return (data.oki_subs_collected_events || []).map((e) => ({ amount: Number(e.amount), asset: String(e.asset) }));
}

// ── one run ───────────────────────────────────────────────────────────────

async function patch(d, from, set) {
    return runs().update({ id: d.id, status: { $in: from } }, { $set: set });
}
const statusOf = async (id, fallback) => ((await runs().findOne({ id })) || {}).status || fallback;

/** One step for one collect. Returns its status after the step. */
async function followCollect(d, now = Date.now()) {
    if (d.status === 'sent') {
        let t;
        try { t = await magi().tx(d.id); } catch (_) { t = undefined; }
        if (!t || t.status === 'pending') {
            if (now - d.sentAt > GIVE_UP_MS) {
                await patch(d, ['sent'], { status: 'unknown', doneAt: now });
                log(`[Memberships] collect ${d.id} (offer ${d.offerId}) not confirmed within an hour`);
                return 'unknown';
            }
            return 'sent';
        }
        if (t.status === 'failed') {
            await patch(d, ['sent'], { status: 'failed', error: t.error || 'failed', doneAt: now });
            log(`[Memberships] collect offer ${d.offerId} (@${d.channel}) failed: ${t.error || 'failed'}`);
            return 'failed';
        }
        let out = null;
        try { out = (magi().output ? await magi().output(d.id) : null) || null; } catch (_) { out = null; }
        const m = out ? /subscriptions collected:\s*(\d+)/.exec(out.ret) : null;
        if (!m) {
            if (now - d.sentAt < GIVE_UP_MS) return 'sent';
            await patch(d, ['sent'], { status: 'uncredited', error: 'no contract answer', doneAt: now });
            log(`[Memberships] collect ${d.id}: confirmed but no contract answer, nothing credited`);
            return 'uncredited';
        }
        const collected = Number(m[1]);
        const next = await patch(d, ['sent'], { status: 'ok', collected });
        log(`[Memberships] collected offer ${d.offerId} (@${d.channel}): ${collected} interval(s)`);
        if (!next) return statusOf(d.id, 'ok');
        d = next; // eslint-disable-line no-param-reassign
    }
    if (d.status !== 'ok') return d.status;

    // HBD/HIVE offers pay no points; nothing collected means nothing to credit.
    if (d.asset !== pointsAsset() || !d.collected) {
        await patch(d, ['ok'], { status: 'done', doneAt: now });
        return 'done';
    }
    let provider;
    let events;
    try {
        provider = await offerProvider(d.offerId);
        events = await collectedEvents(d.id, d.offerId);
    } catch (_) {
        return 'ok'; // the indexer is down: asked again next tick
    }
    if (provider !== `hive:${d.channel}`) {
        await patch(d, ['ok'], { status: 'done', error: `provider is ${provider || 'unknown'}`, doneAt: now });
        log(`[Memberships] collect offer ${d.offerId}: provider ${provider || 'unknown'} is not @${d.channel}, no points credited`);
        return 'done';
    }
    const mine = events.filter((e) => e.asset === d.asset);
    if (mine.length < (d.collected || 0)) {
        if (now - d.sentAt < INDEX_WAIT_MS) return 'ok';
        await patch(d, ['ok'], { status: 'uncredited', error: `${mine.length} of ${d.collected} events indexed`, doneAt: now });
        log(`[Memberships] collect ${d.id}: only ${mine.length} of ${d.collected} events indexed after a day, nothing credited`);
        return 'uncredited';
    }
    // 3SP has no decimals; the events print three ("500.000").
    const amount = mine.reduce((s, e) => s + Math.round(e.amount), 0);
    const won = await patch(d, ['ok'], { status: 'credited', amount, doneAt: now });
    if (!won) return statusOf(d.id, 'credited');
    if (amount > 0) {
        await pointsStore().apply(new Map([[d.channel, amount]]));
        await ledgerStore().insert([newRow(d.channel, amount, 'transfer', now, `collect:${d.offerId}`, 'chain')]).catch(() => undefined);
    }
    log(`[Memberships] credited @${d.channel} ${amount} points collected on offer ${d.offerId}`);
    return 'credited';
}

/** Send one collect for every listed offer that has none running. Returns the txids. */
async function runCollect(now = Date.now()) {
    if (!collectEnabled()) return [];
    let channels;
    try { channels = await membershipChannels(); } catch (err) {
        log(`[Memberships] collect: the channels cannot be listed: ${err instanceof Error ? err.message : err}`);
        return [];
    }
    const open = new Set((await runs().find({ status: { $in: ['sent', 'ok'] } }, { limit: 500 })).map((d) => d.offerId));
    const seen = new Set();
    const sent = [];
    for (const ch of channels) {
        for (const o of ch.offers) {
            if (seen.has(o.offerId) || open.has(o.offerId)) continue;
            seen.add(o.offerId);
            let txid;
            try {
                txid = await magi().call(signerAccount(), signerKey(), 'collect_subscriptions', String(o.offerId), COLLECT_RC_LIMIT, subsContract());
            } catch (err) {
                log(`[Memberships] collect offer ${o.offerId} (@${ch.channel}) not sent: ${err instanceof Error ? err.message : err}`);
                continue;
            }
            await runs().insertOne({ id: txid, offerId: o.offerId, channel: ch.channel, asset: o.asset, status: 'sent', sentAt: now });
            sent.push(txid);
        }
    }
    if (sent.length) log(`[Memberships] collect sent for ${sent.length} offer(s)`);
    return sent;
}

let lastRun = 0;
/** Every minute: follow the open collects; every POINTS_MEMBERSHIP_COLLECT_MIN minutes, a new run. */
async function collectTick(now = Date.now()) {
    if (!collectEnabled()) return;
    for (const d of await runs().find({ status: { $in: ['sent', 'ok'] } }, { sort: { sentAt: 1 }, limit: 100 })) {
        await followCollect(d, now).catch(() => undefined);
    }
    if (now - lastRun < collectMinutes() * 60000) return;
    lastRun = now;
    await runCollect(now);
}

/** Tests. */
function resetMemberCollect() { lastRun = 0; log = () => undefined; }
/** Where the keeper logs (default console.log). */
function setCollectLogger(fn) { log = fn || ((m) => console.log(m)); }

module.exports = {
    memoryCollectStore, setCollectStore, setCollectIndexerFetch, collectEnabled, offerProvider, collectedEvents,
    followCollect, runCollect, collectTick, resetMemberCollect, setCollectLogger,
};
