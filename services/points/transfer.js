/**
 * Send points to another Hive account: a gift from the wallet, or a points tip
 * on a 3Speak post (`post`, `<author>/<permlink>`, always the receiver's).
 * Ported from the hangouts server (lib/pointsTransfer.ts).
 *
 *   token on   a Magi `transfer` as the sender, signed by @threespeak under
 *              their posting authority (or by their own wallet after a 428),
 *              through the same spend flow as a burn (spendOnChain), fast: as
 *              soon as it is out on Hive both Mongo balances follow, with
 *              `chain` rows that are never minted or burned again. Should Magi
 *              refuse it after all, both move back (token.js reverseFast).
 *   token off  the Mongo balances move at once.
 *
 * Either way both accounts get a `transfer` row: the sender's ref is the
 * receiver (or the tipped post), the receiver's is the sender. Not an earning,
 * so double points never touch it.
 */
const { pointsStore } = require('./points');
const { ledgerStore, newRow } = require('./ledger');
const { PointsSpendError, existingAccounts, logSpendNotDone, registerSpendCompleter, registerSpendUndo, spendOnChain, tokenLive } = require('./token');
const { recordSupport, setRecordSupport, takeBackSupport } = require('./support');

const TRANSFER_MAX = 10_000_000;

async function transferPoints(input) {
    const from = String(input.from).toLowerCase();
    const to = String(input.to).toLowerCase().replace(/^@/, '');
    const amount = Math.floor(input.amount);
    if (!(amount >= 1 && amount <= TRANSFER_MAX)) throw new PointsSpendError(400, 'invalid', 'Send at least 1 point.');
    if (to === from) throw new PointsSpendError(400, 'invalid', 'You cannot send points to yourself.');
    if (input.post && input.post.split('/')[0] !== to) throw new PointsSpendError(400, 'invalid', 'A tip goes to the post\'s author.');
    let found;
    try { found = await existingAccounts([to]); } catch (err) {
        logSpendNotDone('the account check', from, amount, { type: 'transfer' }, err);
        throw new PointsSpendError(503, 'unavailable', 'Points cannot be sent right now. Try again in a minute.');
    }
    if (!found.has(to)) throw new PointsSpendError(400, 'invalid', `There is no Hive account @${to}.`);
    const ref = input.post || to;

    if (await tokenLive()) {
        const res = await spendOnChain(from, amount, { type: 'transfer', room: ref, to }, { burnTx: input.burnTx, fast: true });
        if (res.state === 'pending') return { pending: true, spendId: res.spend.id };
        return { balance: res.balance, to, amount };
    }

    const left = await pointsStore().spend(from, amount);
    if (left === null) throw new PointsSpendError(400, 'insufficient', 'You do not have that many points.');
    await pointsStore().apply(new Map([[to, amount]]));
    const now = Date.now();
    await ledgerStore().insert([newRow(from, -amount, 'transfer', now, ref), newRow(to, amount, 'transfer', now, from)]).catch(() => undefined);
    await recordSupport(from, to, amount, now);
    return { balance: left, to, amount };
}

// A confirmed Magi transfer (token.js moved both balances): it counts toward
// the recipient's supporters like any points spent on them.
registerSpendCompleter('transfer', async (spend) => {
    if (spend.purpose.type === 'transfer') await recordSupport(spend.user, spend.purpose.to, spend.amount);
    return null;
});

// A fast transfer that failed on chain: token.js moved both balances back; the
// support it counted goes too.
registerSpendUndo('transfer', async (spend) => {
    if (spend.purpose.type === 'transfer') await takeBackSupport(spend.user, spend.purpose.to, spend.amount, spend.createdAt);
});

module.exports = { TRANSFER_MAX, transferPoints, setRecordSupport };
