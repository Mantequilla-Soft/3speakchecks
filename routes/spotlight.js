/**
 * The home page spotlight (services/pointsShop/spotlight.js), public:
 *
 *   GET /feeds/spotlight
 *   200 { success: true, spotlight: { author, permlink, week, until, ...the video
 *         card of GET /feeds/promoted } }   for the current ISO week
 *       { success: true, spotlight: null }  none booked, or the video can not be
 *                                           shown (any more, or to this viewer: NSFW)
 *
 * The video must still pass the promoted feed's filters (utils/promoted.js), so
 * moderation after the sale takes it down. Cached per week and NSFW variant for
 * CACHE_MS, and by clients for as long.
 */
const express = require('express');
const { getDb } = require('../utils/db');
const { promotedMatch, videoCardOf } = require('../utils/promoted');
const { isNsfwAllowed } = require('../utils/filters');
const { isoWeekOf, weekEndIso, COLL } = require('../services/pointsShop/spotlight');

const router = express.Router();

const CACHE_MS = 30 * 1000;
const cache = new Map(); // 'week|nsfw' -> { at, payload }

async function spotlightOf(db, req, week) {
    const row = await db.collection(COLL).findOne({ week });
    if (!row) return null;
    // The promoted feed's filters without the paid promotion itself.
    const { promotedUntil, ...showable } = promotedMatch(req);
    const ev = await db.collection('embed-video').findOne({
        $and: [showable, { hive_author: row.author, hive_permlink: row.permlink }],
    });
    if (!ev) return null;
    return { ...videoCardOf(ev), author: row.author, permlink: row.permlink, week, until: weekEndIso(week) };
}

router.get('/spotlight', async (req, res) => {
    const week = isoWeekOf(Date.now());
    const key = `${week}|${isNsfwAllowed(req) ? 'nsfw' : 'sfw'}`;
    try {
        const hit = cache.get(key);
        let payload = hit && Date.now() - hit.at < CACHE_MS ? hit.payload : null;
        if (!payload) {
            payload = { success: true, spotlight: await spotlightOf(getDb(), req, week) };
            if (cache.size > 20) cache.clear();
            cache.set(key, { at: Date.now(), payload });
        }
        res.set('Cache-Control', `public, max-age=${CACHE_MS / 1000}`);
        res.json(payload);
    } catch (error) {
        console.error('[spotlight] read failed:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

module.exports = router;
module.exports._clearCache = () => cache.clear();
