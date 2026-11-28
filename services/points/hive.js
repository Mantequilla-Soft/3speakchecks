/**
 * The dhive client the points modules broadcast and read accounts with:
 * mainnet HIVE_RPC_ENDPOINTS (dhive rotates on failure), like
 * services/collectSubscriptions.js. Tests swap it (setHiveClient).
 */
const { Client } = require('@hiveio/dhive');
const { HIVE_RPC_ENDPOINTS } = require('../../utils/config');

let client = null;

function hiveClient() {
    if (client) return client;
    const nodes = (HIVE_RPC_ENDPOINTS || []).filter((u) => /^https?:\/\//.test(u) && !/testnet/.test(u));
    client = new Client(nodes.length ? nodes : ['https://api.hive.blog']);
    return client;
}

function setHiveClient(next) { client = next || null; }

module.exports = { hiveClient, setHiveClient };
