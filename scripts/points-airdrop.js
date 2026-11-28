/**
 * The one-time 3SP airdrop (services/points/airdrop.js): every balance goes on
 * Magi, then the token is live. Run `node scripts/points-replay.js` first and
 * check it matches Mongo, then set POINTS_TOKEN_CONTRACT on the points writer
 * (POINTS_WRITER=true), restart it, and run this there at least two minutes
 * later. Without --yes it only prints the plan.
 *
 *   node scripts/points-airdrop.js           (dry run)
 *   node scripts/points-airdrop.js --yes     (broadcast, wait for each batch)
 *
 * Prints account names and amounts, never a key.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { MongoClient } = require('mongodb');
const { MONGODB_URI, DATABASE_NAME } = require('../utils/config');
const { setPointsDb } = require('../services/points/db');
const { planAirdrop, runAirdrop, minterAndKey } = require('../services/points/airdrop');
const { tokenContract } = require('../services/points/magi');

const yes = process.argv.includes('--yes');
const log = (msg) => process.stdout.write(`${msg}\n`);

(async () => {
    const client = new MongoClient(MONGODB_URI, { maxPoolSize: 2 });
    await client.connect();
    const db = client.db(DATABASE_NAME);
    setPointsDb(db);
    let code = 0;
    try {
        const plan = await planAirdrop(db);
        if (plan.error) { log(plan.error); code = plan.done ? 0 : 1; return; }
        const { minter } = minterAndKey();
        log(`Contract ${tokenContract()} on ${process.env.POINTS_TOKEN_NET_ID || 'vsc-mainnet'}, minter @${minter}`);
        log(`Snapshot ${plan.snapshot.toISOString()}: ${plan.ledgerRows.length} ledger rows, ${plan.rows.length} to airdrop, ${plan.total} points in ${plan.batches.length} batch(es)`);
        for (const d of plan.differ) log(`  note: @${d.user} replays to ${d.balance}, Mongo has ${d.mongo} (activity after the snapshot is minted later)`);
        if (plan.already.length) log(`Already granted on chain (skipped): ${plan.already.join(', ')}`);
        if (plan.missing.length) log(`Not on Hive (skipped): ${plan.missing.join(', ')}`);
        for (const r of plan.rows) log(`  ${r[0]}  ${r[1]}`);
        if (plan.total > plan.dayRoom) log(`Today's mint cap has room for ${plan.dayRoom}: the rest needs the next day window (run again then).`);
        if (!yes) { log('Dry run. Again with --yes to broadcast.'); return; }
        const res = await runAirdrop(db, plan, { log });
        if (res.error) { log(res.error); code = res.code; return; }
        log(`Done: ${res.marked} ledger rows marked pre. The token is live within 30 seconds.`);
    } finally {
        await client.close();
        process.exit(code);
    }
})().catch((err) => { log(`Failed: ${err.message}`); process.exit(1); });
