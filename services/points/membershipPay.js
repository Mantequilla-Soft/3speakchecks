/**
 * Paying a channel membership, a paid playlist or a single post sold once with
 * 3Speak Points (3SP). Ported from hangouts lib/membershipPay.ts; what the
 * channel sells is read from the checker's own membership collections
 * (services/points/memberships.js), no HTTP any more.
 *
 * The Okinoko subs contract takes the token like this: the payer `approve`s the
 * subs contract as spender on the token for the price, then calls subs
 * `pay_offer` (the same payload as an HBD payment: `<offerId>|<interval>` for a
 * membership, `<offerId>` for a one-time offer), and the contract pulls the
 * points with `transferFrom`. A one-time payment (a paid playlist or post) goes
 * straight to the creator; a membership's goes into the contract and reaches the
 * creator when it is collected (services/points/membershipCollect.js). The points
 * always go to the creator, never to 3Speak.
 *
 * Both calls are the USER's, signed by @threespeak under their posting authority
 * (POINTS_SPEND_SIGNER_POSTING_KEY), exactly like a points spend. The pay is sent
 * only once Magi confirmed the approve. When the server may not sign (no key, or
 * `missing required posting authority`), a 428 hands the client the op to sign:
 * first the approve (`txField: 'approveTx'`), then, sent again with that txid,
 * the pay (`txField: 'payTx'`).
 *
 * The client follows a pending payment at GET /points/spends/:id (ids `mp-`,
 * memberPayStatus + payView). Needs the token live and SUBS_CONTRACT_ID.
 * memberPayTick follows the open ones (every 10 seconds, on the writer: commerce.js).
 */
const crypto = require('crypto');
const { mongoCol, memoryCol } = require('./shopDb');
const M = require('./memberships');
const { MISSING_AUTHORITY_RE, contractCallOp, hiveAddress, magi, tokenContract } = require('./magi');
const { pointsStore } = require('./points');
const { ledgerStore, newRow } = require('./ledger');
const { PointsSpendError, SPEND_WAIT_MS, chainBalance, insufficient, spendSignerKey, tokenConfigured } = require('./token');

const APPROVE_RC_LIMIT = 2000;
const PAY_RC_LIMIT = 10000;
const GIVE_UP_MS = 60 * 60 * 1000;
const POLL_MS = 1500;
/** How long a confirmed membership pay waits for the contract's answer. */
const OUTPUT_WAIT_MS = 10 * 60 * 1000;
/** A second server-signed request for the same thing while one runs is refused. */
const BUSY_MS = 10 * 60 * 1000;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const TX_RE = /^[0-9a-f]{40}$/;

class MemberPayError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

// ── store ─────────────────────────────────────────────────────────────────

let store = null;
function pays() {
    return (store = store || mongoCol('points-membership-pays', [
        // A wallet-signed payment's id is its pay txid: one transaction pays once.
        { keys: { id: 1 }, unique: true },
        { keys: { payTx: 1 } },
        { keys: { status: 1, createdAt: 1 } },
        { keys: { user: 1, createdAt: -1 } },
    ]));
}
function memoryMemberPays() { return memoryCol([['id']]); }
/** Tests: a memory store (null: Mongo again). */
function setMemberPayStore(next) { store = next; }

// ── what is paid ──────────────────────────────────────────────────────────

function subsContract() { return String(process.env.SUBS_CONTRACT_ID || '').trim(); }

/** The asset string an offer priced in 3SP carries (`token:<contract>`). */
function pointsAsset() { return `token:${tokenContract()}`; }

const acct = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : '');
const unavailable = () => new MemberPayError(503, 'unavailable', 'Memberships cannot be paid with points right now. Try again in a minute.');

function wholePoints(price) {
    // 3SP has no decimals: a fraction would abort on the contract.
    if (!Number.isInteger(price) || price < 1) throw new MemberPayError(409, 'invalid', 'This price cannot be paid in points.');
    return price;
}

/** What the user bought from the channel; it must be known before points are taken. */
async function bought(user, channel) {
    try { return await M.purchases(user, channel); } catch (_) { throw unavailable(); }
}

/** A membership of `channel` on one of its 3SP offers, for one interval. */
async function planJoin(user, input) {
    const u = acct(user);
    const channel = acct(input.channel);
    if (!ACCOUNT_RE.test(channel)) throw new MemberPayError(400, 'invalid', 'Which channel?');
    if (channel === u) throw new MemberPayError(400, 'own', 'You cannot join your own channel.');
    const s = await M.activeSettings(channel);
    if (!s) throw new MemberPayError(404, 'not_found', 'This channel has no memberships.');
    const offer = s.offers.find((o) => o.offerId === Number(input.offerId));
    if (!offer) throw new MemberPayError(404, 'no_offer', 'There is no such membership on this channel.');
    if (offer.asset !== pointsAsset()) throw new MemberPayError(409, 'not_points', 'This membership is not paid in points.');
    const iv = offer.intervals.find((i) => i.interval === input.interval);
    if (!iv) throw new MemberPayError(400, 'invalid', 'Pick how often you pay.');
    return {
        kind: 'join', channel, offerId: offer.offerId, interval: iv.interval,
        amount: wholePoints(iv.price), payload: `${offer.offerId}|${iv.interval}`,
    };
}

/**
 * A paid playlist of `channel`: one-time, only for active members of that
 * channel (the contract takes a pay from anyone, so this is where the rule holds).
 */
async function planPlaylist(user, input) {
    const u = acct(user);
    const channel = acct(input.channel);
    const id = typeof input.playlistId === 'string' ? input.playlistId.trim() : '';
    if (!id || !ACCOUNT_RE.test(channel)) throw new MemberPayError(400, 'invalid', 'Which playlist?');
    let pl;
    try { pl = await M.paidPlaylist(channel, id); } catch (_) { throw unavailable(); }
    if (!pl) throw new MemberPayError(404, 'not_found', 'This playlist is not for sale.');
    if (pl.asset !== pointsAsset()) throw new MemberPayError(409, 'not_points', 'This playlist is not paid in points.');
    if (pl.channel === u) throw new MemberPayError(400, 'own', 'This is your own playlist.');
    let check;
    try { check = await M.membershipCheck(pl.channel, u); } catch (_) { throw unavailable(); }
    if (!check || !check.member) {
        throw new MemberPayError(403, 'members_only', `Only members of @${pl.channel} can buy this playlist.`, { channel: pl.channel, join: true });
    }
    if ((await bought(u, pl.channel)).playlists.some((p) => p.playlistId === id)) {
        throw new MemberPayError(409, 'already_bought', 'You already have this playlist.');
    }
    return { kind: 'playlist', channel: pl.channel, offerId: pl.offerId, playlistId: id, amount: wholePoints(pl.price), payload: `${pl.offerId}` };
}

/** A members-only post its author sells once: anyone may buy it, member or not, except the author. */
async function planPost(user, input) {
    const u = acct(user);
    const author = acct(input.author);
    const permlink = typeof input.permlink === 'string' ? input.permlink.trim() : '';
    if (!ACCOUNT_RE.test(author) || !/^[a-z0-9-]{1,255}$/.test(permlink)) throw new MemberPayError(400, 'invalid', 'Which video?');
    if (author === u) throw new MemberPayError(400, 'own', 'This is your own video.');
    let post;
    try { post = await M.paidPost(author, permlink); } catch (_) { throw unavailable(); }
    if (!post) throw new MemberPayError(404, 'not_for_sale', 'This video cannot be bought on its own.');
    if (post.asset !== pointsAsset()) throw new MemberPayError(409, 'not_points', 'This video is not paid in points.');
    const had = (await bought(u, author)).posts.some((p) => (post.videoId && p.videoId === post.videoId)
        || (p.author === author && (p.permlink === permlink || p.permlink === post.permlink)));
    if (had) throw new MemberPayError(409, 'already_bought', 'You already have this video.');
    return { kind: 'post', channel: author, offerId: post.offerId, permlink, amount: wholePoints(post.price), payload: `${post.offerId}` };
}

// ── the two calls ─────────────────────────────────────────────────────────

const approvePayload = (amount) => ({ spender: `contract:${subsContract()}`, amount: String(amount) });

function signApprove(user, plan) {
    return new PointsSpendError(428, 'sign', 'Confirm this payment in your wallet (1 of 2).', {
        op: ['custom_json', contractCallOp(user, 'approve', approvePayload(plan.amount), APPROVE_RC_LIMIT)],
        txField: 'approveTx', step: 'approve',
    });
}

function signPay(user, plan, approveTx) {
    return new PointsSpendError(428, 'sign', 'Confirm this payment in your wallet (2 of 2).', {
        op: ['custom_json', contractCallOp(user, 'pay_offer', plan.payload, PAY_RC_LIMIT, subsContract())],
        txField: 'payTx', step: 'pay', approveTx,
    });
}

function approveMatches(t, user, amount) {
    if (t.caller !== hiveAddress(user) || t.contract !== tokenContract() || t.action !== 'approve') return false;
    try {
        const p = JSON.parse(t.payload || '{}');
        return p.spender === `contract:${subsContract()}` && Number(p.amount) >= amount;
    } catch (_) { return false; }
}

function payMatches(t, user, payload) {
    return t.caller === hiveAddress(user) && t.contract === subsContract() && t.action === 'pay_offer' && t.payload === payload;
}

// ── following a payment ───────────────────────────────────────────────────

async function patch(doc, from, set) {
    return pays().update({ id: doc.id, status: { $in: from } }, { $set: set });
}

/** Paid on chain: the Mongo balances and ledger follow (the points moved with transferFrom, nothing to mint or burn). */
async function settle(doc, now) {
    const ref = doc.kind === 'join' ? `member:${doc.channel}`
        : doc.kind === 'post' ? `post:${doc.channel}/${doc.permlink}` : `playlist:${doc.playlistId}`;
    const deltas = new Map([[doc.user, -doc.amount]]);
    const rows = [newRow(doc.user, -doc.amount, 'transfer', now, ref, 'chain')];
    // A one-time offer, and the first interval of a new or reactivated membership,
    // pay the creator at once; a top-up waits in the subs contract until it is
    // collected (services/points/membershipCollect.js credits it then).
    if (doc.creatorPaid) {
        deltas.set(doc.channel, doc.amount);
        rows.push(newRow(doc.channel, doc.amount, 'transfer', now, doc.user, 'chain'));
    }
    await pointsStore().apply(deltas);
    await ledgerStore().insert(rows).catch(() => undefined);
}

/** One step for one payment. Returns its status after the step. */
async function advancePay(doc, now = Date.now()) {
    if (doc.status !== 'approving' && doc.status !== 'paying') return doc.status;
    const txid = doc.status === 'approving' ? doc.approveTx : doc.payTx;
    let t;
    try { t = txid ? await magi().tx(txid) : null; } catch (_) { t = undefined; }
    if (!t || t.status === 'pending') {
        if (now - doc.createdAt > GIVE_UP_MS) {
            await patch(doc, [doc.status], { status: 'unknown', doneAt: now, error: 'Not confirmed within an hour.' });
            console.warn(`[Memberships] payment ${doc.id} unconfirmed after an hour`);
            return 'unknown';
        }
        return doc.status;
    }

    if (doc.status === 'approving') {
        if (t.status === 'failed' || !approveMatches(t, doc.user, doc.amount)) {
            const error = t.status === 'failed' ? (t.error || 'failed') : 'That transaction is not this payment.';
            await patch(doc, ['approving'], { status: 'failed', error, doneAt: now });
            return 'failed';
        }
        // Approved: now the pay itself (server-signed only; a wallet-signed approve
        // came with its pay, or the client sends it next).
        const key = spendSignerKey();
        if (!key) return 'approving';
        let payTx;
        try {
            payTx = await magi().call(doc.user, key, 'pay_offer', doc.payload, PAY_RC_LIMIT, subsContract());
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (MISSING_AUTHORITY_RE.test(msg)) {
                await patch(doc, ['approving'], { status: 'failed', error: 'The posting authority was removed. Pay again from your wallet.', doneAt: now });
                return 'failed';
            }
            return 'approving'; // tried again next tick
        }
        const next = await patch(doc, ['approving'], { status: 'paying', payTx });
        if (!next) return ((await pays().findOne({ id: doc.id })) || {}).status || 'failed';
        return 'paying';
    }

    if (t.status === 'failed' || !payMatches(t, doc.user, doc.payload)) {
        const error = t.status === 'failed' ? (t.error || 'failed') : 'That transaction is not this payment.';
        await patch(doc, ['paying'], { status: 'failed', error, doneAt: now });
        return 'failed';
    }
    // Who got the points: the contract's answer says (never guessed).
    let creatorPaid = doc.kind !== 'join';
    if (doc.kind === 'join') {
        let out = null;
        try { out = (magi().output ? await magi().output(doc.payTx) : null) || null; } catch (_) { out = null; }
        if (!out && now - doc.createdAt < OUTPUT_WAIT_MS) return 'paying';
        creatorPaid = !!out && /^subscription (started|reactivated)/.test(out.ret);
        if (!out) console.warn(`[Memberships] payment ${doc.id}: no contract answer, the creator's points are not credited`);
    }
    const won = await patch(doc, ['paying'], { status: 'ok', doneAt: now, creatorPaid });
    if (!won) return ((await pays().findOne({ id: doc.id })) || {}).status || 'ok';
    await settle(won, now);
    return 'ok';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = () => `mp-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;

/**
 * Pay `plan` with the user's points. Without txids the server signs both calls;
 * `approveTx` / `payTx` are the user's wallet signatures after a 428. Waits up to
 * `waitMs` for Magi, then answers pending (memberPayTick finishes it):
 * { state: 'done', payment, balance } or { state: 'pending', payment }.
 */
async function payWithPoints(user, plan, opts = {}) {
    const u = acct(user);
    if (!tokenConfigured() || !subsContract()) throw unavailable();
    let doc;
    const base = {
        id: newId(), user: u, kind: plan.kind, channel: plan.channel, offerId: plan.offerId,
        ...(plan.interval ? { interval: plan.interval } : {}), ...(plan.playlistId ? { playlistId: plan.playlistId } : {}),
        ...(plan.permlink ? { permlink: plan.permlink } : {}),
        amount: plan.amount, payload: plan.payload, createdAt: Date.now(),
    };

    if (opts.payTx) {
        const payTx = opts.payTx.trim().toLowerCase();
        if (!TX_RE.test(payTx)) throw new MemberPayError(400, 'invalid', 'That is not a transaction id.');
        const t = await magi().tx(payTx).catch(() => null);
        if (t && !payMatches(t, u, plan.payload)) throw new MemberPayError(400, 'invalid', 'That transaction is not this payment.');
        const a = opts.approveTx ? opts.approveTx.trim().toLowerCase() : '';
        const approveTx = TX_RE.test(a) ? a : undefined;
        doc = { ...base, id: `mp-${payTx}`, ...(approveTx ? { approveTx } : {}), payTx, signedBy: 'user', status: 'paying' };
        if (await pays().findOne({ payTx })) throw new MemberPayError(409, 'used', 'That transaction already paid for something.');
    } else if (opts.approveTx) {
        // The wallet signed the approve: check it, then the wallet signs the pay.
        const approveTx = opts.approveTx.trim().toLowerCase();
        if (!TX_RE.test(approveTx)) throw new MemberPayError(400, 'invalid', 'That is not a transaction id.');
        const t = await magi().tx(approveTx).catch(() => null);
        if (t && (t.status === 'failed' || !approveMatches(t, u, plan.amount))) {
            throw new MemberPayError(400, 'invalid', t.status === 'failed' ? (t.error || 'The approval did not go through.') : 'That transaction is not this payment.');
        }
        throw signPay(u, plan, approveTx);
    } else {
        const busy = await pays().find({ user: u, channel: plan.channel, kind: plan.kind, status: { $in: ['approving', 'paying'] } }, { limit: 5 });
        if (busy.some((d) => Date.now() - d.createdAt < BUSY_MS && d.playlistId === plan.playlistId && d.permlink === plan.permlink)) {
            throw new MemberPayError(409, 'busy', 'Your last payment for this is still going through.');
        }
        let onChain;
        try { onChain = await chainBalance(u); } catch (_) { throw unavailable(); }
        if (onChain < plan.amount) throw await insufficient(u, plan.amount, onChain);
        const key = spendSignerKey();
        if (!key) throw signApprove(u, plan);
        let approveTx;
        try {
            approveTx = await magi().call(u, key, 'approve', approvePayload(plan.amount), APPROVE_RC_LIMIT);
        } catch (err) {
            if (MISSING_AUTHORITY_RE.test(err instanceof Error ? err.message : String(err))) throw signApprove(u, plan);
            throw unavailable();
        }
        doc = { ...base, approveTx, signedBy: 'server', status: 'approving' };
    }
    if (!(await pays().insertOne(doc))) throw new MemberPayError(409, 'used', 'That transaction already paid for something.');

    const deadline = Date.now() + (opts.waitMs === undefined ? SPEND_WAIT_MS : opts.waitMs);
    for (;;) {
        const cur = (await pays().findOne({ id: doc.id })) || doc;
        const state = await advancePay(cur);
        // The approve just went through and the pay is out: look at it at once.
        if (state === 'paying' && cur.status === 'approving') continue;
        if ((state === 'approving' || state === 'paying') && Date.now() < deadline) { await sleep(POLL_MS); continue; }
        const now = (await pays().findOne({ id: doc.id })) || doc;
        if (state === 'approving' || state === 'paying' || state === 'unknown') return { state: 'pending', payment: now };
        if (state === 'failed') {
            if (/insufficient|allowance/i.test(now.error || '')) throw await insufficient(u, plan.amount, await chainBalance(u).catch(() => 0));
            throw new PointsSpendError(400, 'failed', now.error || 'The payment did not go through.');
        }
        return { state: 'done', payment: now, balance: await pointsStore().get(u) };
    }
}

/** A payment of its owner, as GET /points/spends/:id shows it. */
async function memberPayStatus(user, id) {
    const d = await pays().findOne({ id });
    return d && d.user === acct(user) ? d : null;
}

/** The spend view of a payment (the SDK polls it like a spend). */
function payView(d) {
    const status = d.status === 'approving' || d.status === 'paying' ? 'sent' : d.status;
    return {
        id: d.id, status, amount: d.amount, type: d.kind === 'join' ? 'membership' : d.kind,
        tx: d.payTx || d.approveTx || null, channel: d.channel,
        ...(d.interval ? { interval: d.interval } : {}), ...(d.playlistId ? { playlistId: d.playlistId } : {}),
        ...(d.permlink ? { author: d.channel, permlink: d.permlink } : {}),
        ...(d.error ? { message: d.error } : {}),
    };
}

/** Follow the open payments (every 10 seconds, on the writer). */
async function memberPayTick(now = Date.now()) {
    if (!tokenConfigured() || !subsContract()) return;
    for (const d of await pays().find({ status: { $in: ['approving', 'paying'] } }, { sort: { createdAt: 1 }, limit: 50 })) {
        await advancePay(d, now).catch(() => undefined);
    }
}

module.exports = {
    MemberPayError, memoryMemberPays, setMemberPayStore, subsContract, pointsAsset,
    planJoin, planPlaylist, planPost, advancePay, payWithPoints, memberPayStatus, payView,
    memberPayTick,
};
