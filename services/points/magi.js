/**
 * The 3Speak Points token (3SP) on Magi: reads, contract calls and their
 * outcome (ported from the hangouts server, lib/magi.ts). Points are whole
 * numbers (decimals 0), amounts travel as decimal strings and addresses as
 * `hive:<name>`.
 *
 * A Hive txid only means Hive took the call. Whether the contract ran is a
 * separate answer from Magi (tx): CONFIRMED is applied, FAILED aborted (with
 * the contract's message), anything else is "not yet".
 *
 * MagiApi: read(calls) -> [{ ok, ret, err? }], tx(txid) -> { status:
 * 'pending'|'ok'|'failed', error?, caller?, contract?, action?, payload? } | null,
 * call(user, signerKey, action, payload, rcLimit, contractId?) -> txid,
 * output?(txid) -> { ok, ret } | null, rc?(account) -> { amount, max } | null
 * (the account's Magi resource credits: `amount` is what is left now).
 */
const { PrivateKey } = require('@hiveio/dhive');
const { env } = require('./config');
const { hiveClient } = require('./hive');

const DEFAULT_GRAPHQL = 'https://vsc.techcoderx.com/api/v1/graphql,https://vsc.atexoras.com:2087/api/v1/graphql';

const MISSING_AUTHORITY_RE = /missing required posting authority/i;

function tokenContract() {
    return env('POINTS_TOKEN_CONTRACT');
}

const netId = () => env('POINTS_TOKEN_NET_ID', 'vsc-mainnet') || 'vsc-mainnet';

function hiveAddress(user) {
    return `hive:${user}`;
}

/** The custom_json a contract call is (the client signs this one itself when
 *  the server may not sign for the user). */
function contractCallOp(user, action, payload, rcLimit, contractId = tokenContract()) {
    return {
        id: 'vsc.call',
        required_auths: [],
        required_posting_auths: [user],
        json: JSON.stringify({
            net_id: netId(),
            caller: hiveAddress(user),
            contract_id: contractId,
            action,
            // A JSON string, not an object: the contract parses it itself (a plain
            // string payload, like the subs contract's `4|monthly`, goes as is).
            payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
            rc_limit: rcLimit,
            intents: [],
        }),
    };
}

function graphqlUrls() {
    const raw = process.env.POINTS_TOKEN_GRAPHQL_URLS === undefined ? DEFAULT_GRAPHQL : process.env.POINTS_TOKEN_GRAPHQL_URLS;
    return String(raw).split(',').map((u) => u.trim()).filter(Boolean);
}

async function graphql(query, variables) {
    let last = new Error('No Magi GraphQL endpoint configured');
    // The first endpoint that answers; the next ones are fallbacks.
    for (const url of graphqlUrls()) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ query, variables }),
                signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) throw new Error(`Magi GraphQL ${res.status}`);
            const body = await res.json();
            if (body.errors?.length) throw new Error(body.errors[0].message);
            if (!body.data) throw new Error('Magi GraphQL: no data');
            return body.data;
        } catch (err) {
            last = err;
        }
    }
    throw last;
}

/** "msg: Insufficient balance\nfile: :65460:65460" -> "Insufficient balance". */
function contractError(raw) {
    const s = String(raw ?? '').trim();
    const m = /msg:\s*([^\n]*)/.exec(s);
    return (m ? m[1] : s).trim();
}

const SIMULATE = `query($input: SimulateContractCallsInput!) {
  simulateContractCalls(input: $input) { success err_msg ret }
}`;

const FIND_OUTPUT = `query($id: String!) {
  findContractOutput(filterOptions: { byInput: $id }) { inputs results { ok ret } }
}`;

const FIND_TX = `query($ids: [String!]) {
  findTransaction(filterOptions: { byIds: $ids }) {
    id status error required_auths required_posting_auths ops { type data }
  }
}`;

const ACCOUNT_RC = `query($account: String!) {
  getAccountRC(account: $account) { amount max_rcs }
}`;

const magiGraphql = {
    async read(calls) {
        const out = [];
        // At most 10 calls per request.
        for (let i = 0; i < calls.length; i += 10) {
            const chunk = calls.slice(i, i + 10);
            const data = await graphql(SIMULATE, {
                input: {
                    tx_id: 'read',
                    required_auths: [hiveAddress(env('POINTS_MINTER_ACCOUNT', 'threespeak-pro').toLowerCase() || 'threespeak-pro')],
                    calls: chunk.map((c) => ({ contract_id: tokenContract(), action: c.action, payload: JSON.stringify(c.payload), rc_limit: 50_000 })),
                },
            });
            for (const r of data.simulateContractCalls ?? []) {
                let ret = r.ret;
                try { ret = r.ret ? JSON.parse(r.ret) : null; } catch { /* plain text */ }
                out.push({ ok: !!r.success, ret, ...(r.err_msg ? { err: contractError(r.err_msg) } : {}) });
            }
        }
        return out;
    },

    async tx(txid) {
        const data = await graphql(FIND_TX, { ids: [txid] });
        const t = (data.findTransaction ?? []).find((r) => r.id === txid);
        if (!t) return null;
        const call = (t.ops ?? []).find((o) => o.type === 'call')?.data ?? {};
        const status = t.status === 'CONFIRMED' ? 'ok' : t.status === 'FAILED' ? 'failed' : 'pending';
        return {
            status,
            ...(status === 'failed' ? { error: contractError(t.error) } : {}),
            caller: (t.required_posting_auths ?? [])[0] ?? (t.required_auths ?? [])[0],
            contract: typeof call.contract_id === 'string' ? call.contract_id : undefined,
            action: typeof call.action === 'string' ? call.action : undefined,
            payload: typeof call.payload === 'string' ? call.payload : undefined,
        };
    },

    async output(txid) {
        const data = await graphql(FIND_OUTPUT, { id: txid });
        // One block output carries every input of that block: ours by position.
        for (const row of data.findContractOutput ?? []) {
            const i = (row.inputs ?? []).indexOf(txid);
            if (i >= 0 && row.results?.[i]) return { ok: !!row.results[i].ok, ret: String(row.results[i].ret ?? '') };
        }
        return null;
    },

    async rc(account) {
        const data = await graphql(ACCOUNT_RC, { account });
        const r = data.getAccountRC;
        const amount = Number(r?.amount);
        const max = Number(r?.max_rcs);
        return Number.isFinite(amount) && Number.isFinite(max) ? { amount, max } : null;
    },

    async call(user, signerKey, action, payload, rcLimit, contractId) {
        const op = contractCallOp(user, action, payload, rcLimit, contractId || tokenContract());
        const res = await hiveClient().broadcast.json(op, PrivateKey.fromString(signerKey));
        return res.id;
    },
};

let api = magiGraphql;
/** Tests swap the client (null: the GraphQL one). */
function setMagiApi(next) { api = next || magiGraphql; }
function magi() { return api; }

module.exports = {
    MISSING_AUTHORITY_RE, tokenContract, hiveAddress, contractCallOp, contractError, magiGraphql, setMagiApi, magi,
};
