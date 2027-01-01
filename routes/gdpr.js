/**
 * GDPR data-subject requests — "send me my data" (Art. 15) and "delete my data"
 * (Art. 17), submitted from the About / Contact tab in the app's settings.
 *
 *   POST /gdpr-request        → record a request in Mongo
 *   GET  /gdpr-request/scope  → what we hold that is tied to a user (drives the UI copy)
 *
 * This endpoint ONLY records the request to the `gdpr-requests` collection. It sends
 * no email and no chat message itself — notification is handled out-of-band by a
 * separate Discord bot that watches the collection (see the handoff notes at the
 * bottom of this file). Each new row is written with `notified: false` for that bot
 * to poll and flip.
 *
 * Two things this endpoint deliberately does NOT do:
 *
 *   1. It does not delete anything. A request is RECORDED and a human fulfils it via
 *      scripts/gdpr.cjs. A self-service delete button that fires straight at the
 *      database is how you erase the wrong account from an unauthenticated POST. The
 *      law gives us one month (Art. 12(3)) — ample for a human to action it.
 *   2. It does not claim to touch the blockchain. Posts, comments, votes and
 *      viewer-tags are broadcast to Hive by the USER'S OWN KEYS. We are a front-end
 *      reading a public ledger; we cannot unpublish from it, and the UI says so.
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { getDb } = require('../utils/db');
const { resolvePointsUser } = require('../utils/pointsAuth');

const COLLECTION = 'gdpr-requests';
const HIVE_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TYPES = new Set(['export', 'delete']);

/**
 * The personal data we hold that is keyed to a Hive account, and can therefore be
 * exported or deleted. Single source of truth: the UI renders this list verbatim,
 * so the promise the user reads is the promise the code keeps.
 *
 * `onChain: true` means the authoritative copy was signed and broadcast by the
 * user to Hive. We can drop OUR cached copy; the ledger record is beyond anyone's
 * reach, including ours. That distinction is the whole honesty of this feature.
 */
const DATA_SCOPE = [
  { key: 'videos', label: 'Video and audio records', detail: 'Uploads, audio and podcast episodes, scheduled posts, titles, descriptions, thumbnails, subtitles (the ones you wrote too), sounds and encoding metadata.', onChain: true },
  { key: 'profile', label: 'Profile copy', detail: 'Our copy of your Hive profile: name, picture, about text and links.', onChain: true },
  { key: 'playlists', label: 'Playlists', detail: 'Playlists you created and the videos in them.', onChain: false },
  { key: 'moments', label: 'Moments', detail: 'Parts of videos you saved to a stash, with the line you wrote, and the stashes you follow. The comments themselves are on Hive.', onChain: true },
  { key: 'scripts', label: 'Scripts and video plans', detail: 'Ideas, scripts, shot lists and storyboards you planned in Scripts, their saved versions, the comments you wrote there, and the days and posting rhythm of your content plan. In projects others shared with you, your comments and saved versions are deleted and your name is taken off.', onChain: false },
  { key: 'reshares', label: 'Reshares', detail: 'Videos you reshared.', onChain: true },
  { key: 'viewer-tags', label: 'Viewer tags', detail: 'Topic labels you applied to videos when voting.', onChain: true },
  { key: 'watch_history', label: 'Watch history', detail: 'Which videos you watched and where you stopped, and which Ideas shorts you have seen, if you left watch history enabled, and the short-lived playback sessions while you were signed in.', onChain: false },
  { key: 'rewards', label: 'Viewer and listener rewards', detail: 'Whether you turned on viewer or listener rewards, and the watching and listening tied to your name because you did.', onChain: false },
  { key: 'share_earn', label: 'Share & earn', detail: 'The views counted for the share links you sent out. Who watched is never stored with them.', onChain: false },
  { key: 'user-filters', label: 'Feed preferences', detail: 'Creators, videos and Snaps you hid, and your selected interests.', onChain: false },
  { key: 'recommendations', label: 'Recommendation profile', detail: 'The topics and creators your feeds learned you like from what you watched.', onChain: false },
  { key: 'helper', label: 'Helper score', detail: 'How many other creators you helped in the last 30 days with long comments, remixes, boosts and tags, and the small ranking lift that gives your own videos. It is worked out again from your public activity.', onChain: false },
  { key: 'announcement_replies', label: 'Announcement replies', detail: 'What you wrote back to an announcement popup on 3Speak.', onChain: false },
  { key: 'push', label: 'Browser notifications', detail: 'The browsers you turned notifications on in, and which notifications you chose.', onChain: false },
  { key: 'social', label: 'Notification levels, poll votes and collabs', detail: 'Which creators you set to Highlights or Off, up to when you have seen each section of the notification bell (only the dates, not what you opened), how you voted in polls, collab invites you sent or answered, and the badges you follow.', onChain: false },
  { key: 'podcasts', label: 'Podcasts', detail: 'Outside podcasts you follow and how far you listened to their episodes.', onChain: false },
  { key: 'curation_votes', label: 'Votes cast on 3Speak', detail: 'Which posts you upvoted while signed in on 3Speak, for your Curation page.', onChain: false },
  { key: 'comment_inbox', label: 'Comment inbox', detail: 'Which comments on your content you marked done in your comment inbox.', onChain: false },
  { key: 'ask_bot', label: 'Speaky AI chat bot', detail: 'How many questions you asked Speaky AI, the chat bot, each day, kept for two days for the daily limit. Your questions and the answers are not stored.', onChain: false },
  { key: 'premieres', label: 'Premieres', detail: 'Messages you wrote in a premiere chat and the premieres you asked to be reminded of.', onChain: false },
  { key: 'streams', label: 'Live streams', detail: 'Your stream templates, studio overlays, stream keys, scheduled hangouts, stream stats and polls, and recent live chat messages.', onChain: false },
  { key: 'creator_settings', label: 'Channel settings', detail: 'Your ad choices, whether others may fund Share & earn pools on your videos, donation addresses, API keys, channel page layout and spotlight page.', onChain: false },
  { key: 'tools', label: 'Automations and imports', detail: 'Automations you set up and the channels or feeds you imported from.', onChain: false },
  { key: 'linked_accounts', label: 'Linked social accounts', detail: 'Other social accounts you verified as yours on 3Speak.', onChain: false },
  { key: 'legacy_account', label: 'Old 3Speak sign-in', detail: 'The email address and login records of the old 3Speak account sign-in, if you had one, and the channels you followed there.', onChain: false },
  { key: 'feedback', label: 'Feedback and reports', detail: 'Ratings and feedback you sent us, with any screenshots. Reports you filed about videos or accounts are kept for safety, and are included in your export.', onChain: false },
  { key: 'memberships', label: 'Channel memberships', detail: 'Channels you are a member of and since when, and paid playlists and single videos you bought. For your own channel: your membership settings, paid playlists and one-time video prices. The payments themselves are public on Magi.', onChain: true },
  { key: 'points', label: '3Speak Points', detail: 'Your points balance and history, what you bought with points (shop orders, gifts you were given, memberships, playlists and videos paid with points, and what creators earned from their members), the posts you delivered for content requests, the cosmetics you wear, your monthly support totals and streak freezes, bounties you started, points earned in a live stream or a live boost or stake still on its way (kept a few days at most), and the watching and listening counted for points if you turned rewards on. The balance, its history, purchases and payments are kept as records of value, and are included in your export.', onChain: false },
  { key: 'pro_gifts', label: 'Gifted Pro days', detail: 'The 3Speak Pro day passes you gave to other accounts or were given, with who, when and until when. Kept after a deletion request as the record of that Pro (and of the one gift a month), and included in your export.', onChain: false },
  { key: 'subscriptions', label: 'Pro and account standing', detail: 'Your 3Speak Pro status, upload limits and account standing. Kept after a deletion request so a limited account cannot simply start over, and included in your export. Pro payments themselves are on Hive.', onChain: true },
  { key: 'payments', label: 'Payments and payouts', detail: 'Payouts we sent you, tips, boosts, promotions and Share & earn pools you put money into, and advertiser records. Kept as accounting records, and included in your export.', onChain: true },
];

// GET /gdpr-request/scope — what we hold. Drives the explainer in the settings UI.
router.get('/gdpr-request/scope', (_req, res) => {
  res.json({ success: true, scope: DATA_SCOPE });
});

// POST /gdpr-request  body: { username, type: 'export'|'delete', contact, message? }
router.post('/gdpr-request', async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase().replace(/^@/, '');
    const type = String(req.body?.type || '').trim();
    const contact = String(req.body?.contact || '').trim();
    const message = String(req.body?.message || '').trim().slice(0, 2000);

    if (!HIVE_RE.test(username)) return res.status(400).json({ success: false, error: 'A valid Hive account name is required.' });
    if (!TYPES.has(type)) return res.status(400).json({ success: false, error: "type must be 'export' or 'delete'." });
    if (!EMAIL_RE.test(contact)) return res.status(400).json({ success: false, error: 'A valid email address is required so we can reply.' });

    const db = getDb();
    const coll = db.collection(COLLECTION);

    // Block a duplicate only while a request of the SAME TYPE is still OPEN. Once it
    // has been fulfilled (status: 'done') the account can ask again — e.g. request a
    // fresh export later. (This used to block on ANY request within an hour
    // regardless of status, so a fulfilled export wrongly blocked a new one.)
    const openDup = await coll.findOne(
      { username, type, status: 'open' },
      { projection: { _id: 1 } },
    );
    if (openDup) {
      return res.status(429).json({
        success: false,
        error: `You already have a pending ${type === 'delete' ? 'deletion' : 'data'} request for this account — we'll action it shortly. No need to send another.`,
      });
    }

    // Who sent it: the session vouch the settings form sends (pointsAuth.js). The
    // form only works signed in, but the route itself is open, so a request without
    // a vouch for `username` is kept as unproven, and must never be fulfilled before
    // the account holder confirms it some other way (a memo, a signed message).
    const vouched = await resolvePointsUser(req).catch(() => null);
    const proven = vouched === username;

    const now = new Date();
    const row = {
      ref: crypto.randomBytes(6).toString('hex'),
      username,
      type,
      contact,
      message,
      proven,
      status: 'open',
      createdAt: now,
      // Art. 12(3): one month to respond. Stored so it can be sorted/alerted on
      // rather than living in someone's head.
      dueAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      // For the external Discord bot: it polls for `notified: false`, pings the
      // channel, then flips this to true. We never notify from here.
      notified: false,
    };

    await coll.insertOne(row);

    res.json({
      success: true,
      ref: row.ref,
      dueBy: row.dueAt.toISOString().slice(0, 10),
    });
  } catch (err) {
    console.error('gdpr-request error:', err);
    res.status(500).json({ success: false, error: 'Could not record your request. Please email us directly.' });
  }
});

module.exports = router;
module.exports.DATA_SCOPE = DATA_SCOPE;
