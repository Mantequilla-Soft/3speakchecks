/**
 * The points shop, the checker's side. The points server (hangouts) sells the
 * items, takes the points and asks the checker to fulfil the ones that live here
 * (services/pointsShop/*.js): publishslot, story48, storyfreeze, spotlight,
 * premierefront, encode. (Ads are not paid with points.)
 *
 *   PUT /points/grant   header x-points-award-secret: <POINTS_AWARD_SECRET>
 *       body { spendId, item, user, ...the item's fields }
 *     200 { ok: true, ...item details }   granted
 *     200 { ok: true, already: true }     this spendId was granted before
 *     409 { error: '<code>', message }    can not be granted; the points server refunds
 *     400 { error: 'bad_request', message }
 *     401 a wrong secret, 404 while POINTS_AWARD_SECRET is unset (no route then),
 *     503 while writes are off
 *
 *   GET /points/grant/check?item=&user=&<the item's fields>    public, read only
 *     200 { ok: true } or { ok: false, error: '<code>', message }
 *     Asked before the points are taken, so nobody pays for a refusal. PUT checks
 *     everything again.
 *
 * The secret is the same as for PUT /promote/points (utils/pointsSecret.js); the
 * app key is neither needed nor enough. Mounted at '/' before the streamStats gate
 * (see the ordering note in server.js).
 */
const express = require('express');
const { getDb } = require('../utils/db');
const { asText } = require('../utils/input');
const { ENABLE_MONGO_WRITES } = require('../utils/config');
const { pointsSecret, pointsSecretOk } = require('../utils/pointsSecret');
const ITEMS = require('../services/pointsShop');
const { name } = require('../services/pointsShop/common');

const router = express.Router();

const bad = (res, message) => res.status(400).json({ error: 'bad_request', message });

/** item, user and the item's fields, or { message } for a malformed request. */
function readRequest(input, now) {
    const itemName = asText(input.item).trim().toLowerCase();
    const item = ITEMS.get(itemName);
    const user = name(input.user);
    if (!item) return { message: `item must be one of ${[...ITEMS.keys()].join(', ')}` };
    if (!user) return { message: 'user must be a Hive account' };
    try {
        return { itemName, item, user, fields: item.parse(input, now) };
    } catch (e) {
        if (!e.badRequest) throw e;
        return { message: e.message };
    }
}

router.put('/points/grant', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = pointsSecret();
    if (!secret) return res.status(404).json({ error: 'not_found', message: 'Not found' });
    if (!pointsSecretOk(req.get('x-points-award-secret'), secret)) {
        return res.status(401).json({ error: 'unauthorized', message: 'Unauthorized' });
    }
    if (!ENABLE_MONGO_WRITES) return res.status(503).json({ error: 'unavailable', message: 'Writes disabled' });

    const body = req.body || {};
    const now = Date.now();
    const spendId = asText(body.spendId).trim();
    if (!spendId || spendId.length > 64) return bad(res, 'spendId (up to 64 characters) is required');
    const r = readRequest(body, now);
    if (r.message) return bad(res, r.message);

    try {
        const out = await r.item.grant(getDb(), { spendId, user: r.user, ...r.fields }, now);
        if (out.error) return res.status(409).json(out);
        if (!out.already) console.log(`[points-shop] ${r.itemName} for @${r.user} (spend ${spendId})`);
        return res.json({ ok: true, ...out });
    } catch (error) {
        console.error(`[points-shop] ${r.itemName} grant failed:`, error);
        return res.status(500).json({ error: 'internal', message: 'Internal server error' });
    }
});

router.get('/points/grant/check', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const now = Date.now();
    const r = readRequest(req.query || {}, now);
    if (r.message) return res.json({ ok: false, error: 'bad_request', message: r.message });
    try {
        const why = await r.item.check(getDb(), r.user, r.fields, now);
        return res.json(why ? { ok: false, ...why } : { ok: true });
    } catch (error) {
        console.error(`[points-shop] ${r.itemName} check failed:`, error);
        return res.status(500).json({ error: 'internal', message: 'Internal server error' });
    }
});

module.exports = router;
