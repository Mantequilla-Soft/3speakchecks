/**
 * Helper score of one account: GET /helper/:username
 *
 * What the profile popup shows next to the points balance: how much the account's
 * own videos are lifted in the feeds because it helped OTHER creators in the last
 * HELPER_WINDOW_DAYS (long comments, remixes, boosts, tags; utils/helperScore.js).
 * Public: it is worked out from public actions only. No row = no lift yet.
 *
 *   200 { success, username, percent, lift, max_percent, window_days, helped,
 *         comments, remixes, boosts, tags, updated_at }
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../utils/db');
const { COLLECTION } = require('../utils/helperBoost');
const { HELPER_ENABLED, HELPER_MAX_LIFT, HELPER_WINDOW_DAYS } = require('../utils/config');

const router = express.Router();
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: false,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests' },
});

router.get('/helper/:username', limiter, async (req, res) => {
  const username = String(req.params.username || '').trim().toLowerCase().replace(/^@/, '');
  if (!ACCOUNT_RE.test(username)) return res.status(400).json({ success: false, error: 'Invalid username' });
  const base = {
    success: true, username, enabled: HELPER_ENABLED,
    max_percent: Math.round(HELPER_MAX_LIFT * 100), window_days: HELPER_WINDOW_DAYS,
  };
  const none = { ...base, percent: 0, lift: 0, helped: 0, comments: 0, remixes: 0, boosts: 0, tags: 0, updated_at: null };
  if (!HELPER_ENABLED) return res.json(none);
  try {
    const row = await getDb().collection(COLLECTION).findOne({ _id: username });
    res.set('Cache-Control', 'public, max-age=300');
    if (!row) return res.json(none);
    res.json({
      ...base,
      percent: row.percent || 0,
      lift: row.lift || 0,
      helped: row.helped || 0,
      comments: row.comments || 0,
      remixes: row.remixes || 0,
      boosts: row.boosts || 0,
      tags: row.tags || 0,
      updated_at: row.updatedAt || null,
    });
  } catch (err) {
    console.error('[helper] read failed:', err && err.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

module.exports = router;
