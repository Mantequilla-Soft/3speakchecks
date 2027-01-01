/**
 * Core GDPR fulfilment logic, shared by the CLI (scripts/gdpr.cjs) and the
 * secret-gated admin HTTP endpoints (routes/gdprAdmin.js). Every function takes a
 * live `db` and RETURNS data (no console output) so both callers behave identically;
 * the CLI just formats what these return.
 *
 * WHAT DELETE ACTUALLY DOES: it purges our hot storage AND writes the account to a
 * suppression list (keyed on the Hive name only, no personal data, so it survives
 * the deletion it enforces). Without the suppression entry the indexer re-pulls the
 * account from Hive on the next sync and silently undoes everything. It does NOT and
 * cannot delete from the Hive blockchain: that is public, immutable, and published
 * by the user's own keys; the reply to the user must say so.
 *
 * ADDING DATA: every collection that stores something tied to a Hive name goes in
 * OWNED (exported and deleted) or EXPORT_ONLY (exported, kept on delete), and its
 * `scope` must be a key of DATA_SCOPE in routes/gdpr.js, which is what the settings
 * form promises the user. tests/routes-misc/gdpr.test.js fails when the two drift.
 */

const { SOCIAL_LINKS_COLLECTION } = require('./config');

// Collections keyed to a Hive account. `field` is the column holding the username.
// `pull: true` marks a list of names inside someone else's row (e.g. an event's
// attendees): delete takes the name out of the list and leaves the row.
const OWNED = [
  // Content records (the posts themselves live on Hive).
  { coll: 'videos', field: 'owner', scope: 'videos' },
  { coll: 'embed-video', field: 'owner', scope: 'videos' },
  { coll: 'embed-audio', field: 'owner', scope: 'videos' },
  { coll: 'scheduled-posts', field: 'owner', scope: 'videos' },
  { coll: 'podcastsettings', field: 'owner', scope: 'videos' },
  { coll: 'podcasts', field: 'podcast_owner', scope: 'videos' },
  { coll: 'podcastepisodes', field: 'owner', scope: 'videos' },
  // Sound pages: each Short's sound, under its Hive author (rebuilt from Hive).
  { coll: 'sound_uses', field: 'author', scope: 'videos' },
  // "Made from this": clips, Shorts and remixes cut from someone's post.
  { coll: 'derived-content', field: 'author', scope: 'videos' },
  // Captions (routes/subtitleEdit.js and the subtitle generator): the subtitle
  // tracks of the account's videos, the ones it wrote itself among them, and its
  // videos waiting in the generator's queue.
  { coll: 'subtitles', field: 'author', scope: 'videos' },
  { coll: 'subtitles-priority', field: 'author', scope: 'videos' },
  { coll: 'hiveprofiles', field: 'username', scope: 'profile' },
  { coll: 'playlists', field: 'owner', scope: 'playlists' },
  // Moments (utils/moments.js): our copy of the parts of videos the account saved
  // (the comments themselves are on Hive), and the stashes it follows.
  { coll: 'moments', field: 'author', scope: 'moments' },
  { coll: 'moment_follows', field: 'user', scope: 'moments' },
  // Scripts (services/scripts.js): video plans the account owns, with their saved
  // versions and comments (`owner` = the project's owner on every row, so a project's
  // versions and comments go with it). In projects others own: the account's own
  // comments and the versions it saved are deleted, and its name is taken out of
  // the collaborator and "who is here" lists (a dotted field pulls `{ user }`).
  { coll: 'script_projects', field: 'owner', scope: 'scripts' },
  { coll: 'script_projects', field: 'collaborators.user', scope: 'scripts', pull: true },
  { coll: 'script_projects', field: 'here.user', scope: 'scripts', pull: true },
  { coll: 'script_versions', field: 'owner', scope: 'scripts' },
  { coll: 'script_versions', field: 'by', scope: 'scripts' },
  { coll: 'script_comments', field: 'owner', scope: 'scripts' },
  { coll: 'script_comments', field: 'author', scope: 'scripts' },
  // The content plan's posting rhythm (posts a week per kind, the week's first day).
  { coll: 'script_plans', field: '_id', scope: 'scripts' },
  { coll: 'reshares', field: 'username', scope: 'reshares' },
  { coll: 'viewer-tags', field: 'voter', scope: 'viewer-tags' },
  // Continue watching and the short-lived playback sessions (most are anonymous;
  // only signed-in ones carry the name).
  { coll: 'viewer_progress', field: 'viewer', scope: 'watch_history' },
  { coll: 'view-sessions', field: 'viewer', scope: 'watch_history' },
  { coll: 'listen-sessions', field: 'listener', scope: 'watch_history' },
  { coll: 'audio-listen-sessions', field: 'username', scope: 'watch_history' },
  { coll: 'ad_sessions', field: 'viewer', scope: 'watch_history' },
  // Which idea shorts (the Ideas tab) an account has seen, sent only with watch history on.
  { coll: 'idea-short-seen', field: 'user', scope: 'watch_history' },
  // Viewer and listener rewards. `ad_viewer_watch` is the ONLY place viewing is tied
  // to a name, and it exists solely because the viewer opted in, so a deletion
  // request has to reach it and the opt-in row that authorised it.
  { coll: 'ad_viewer_prefs', field: '_id', scope: 'rewards' },
  { coll: 'ad_viewer_watch', field: 'viewer', scope: 'rewards' },
  // Share & earn: the views counted for a sharer's links. No viewer is named in them.
  { coll: 'share_views', field: 'sharer', scope: 'share_earn' },
  { coll: 'ad_listener_listen', field: 'listener', scope: 'rewards' },
  { coll: 'audio-listen-log', field: 'username', scope: 'rewards' },
  { coll: 'user-hidden-videos', field: 'username', scope: 'user-filters' },
  { coll: 'user-hidden-creators', field: 'username', scope: 'user-filters' },
  { coll: 'snap-hidden', field: 'user', scope: 'user-filters' },
  { coll: 'snap-interactions', field: 'user', scope: 'user-filters' },
  // What the feeds learned the account likes (topics, creators), from its watching.
  { coll: 'user-engagement', field: '_id', scope: 'recommendations' },
  // Helper score: how many other creators the account helped in the last 30 days and
  // the feed lift that gives (services/helperScore.js). Worked out from public actions.
  { coll: 'creator-pushers', field: '_id', scope: 'helper' },
  // Replies to the opening-popup announcements. Only the VOUCHED name lives in
  // `username`; an unproven one sits in `claimed_username` and is matched too.
  { coll: 'announcement_replies', field: 'username', scope: 'announcement_replies' },
  { coll: 'announcement_replies', field: 'claimed_username', scope: 'announcement_replies' },
  // Browser push: one row per browser (endpoint, keys, user agent) and the
  // account's notification choices (utils/webPush.js).
  { coll: 'push-subscriptions', field: 'username', scope: 'push' },
  { coll: 'push-prefs', field: '_id', scope: 'push' },
  // Social: per-creator notification levels (utils/notifyLevels.js), the bell's
  // "seen until" per section (utils/notifySeen.js, four dates, no items), poll votes
  // (routes/polls.js), collab invites on both sides (routes/collabs.js), badges followed.
  { coll: 'notify_levels', field: 'user', scope: 'social' },
  { coll: 'notify-seen', field: '_id', scope: 'social' },
  { coll: 'poll_votes', field: 'voter', scope: 'social' },
  { coll: 'collabs', field: 'collaborator', scope: 'social' },
  { coll: 'collabs', field: 'author', scope: 'social' },
  { coll: 'verified-badge-follows', field: 'username', scope: 'social' },
  // Outside podcasts the account follows (a private or paid feed URL can carry a
  // personal token) and how far it listened (services/podcastFeeds.js).
  { coll: 'podcast_subs', field: 'user', scope: 'podcasts' },
  { coll: 'podcast_progress', field: 'user', scope: 'podcasts' },
  // Votes cast while signed in on 3Speak, for the Curation page (routes/curation.js).
  { coll: 'curation-site-votes', field: 'voter', scope: 'curation_votes' },
  // Comment inbox: which comments on their content a creator marked done.
  { coll: 'comment_inbox_done', field: 'user', scope: 'comment_inbox' },
  // Speaky AI: questions asked per day (counters only, the questions are never stored).
  { coll: 'ask_bot_usage', field: 'user', scope: 'ask_bot' },
  // Premieres: chat messages sent in one, and "Notify me" reminders (services/premieres.js).
  { coll: 'premiere_chat', field: 'user', scope: 'premieres' },
  { coll: 'premiere_reminders', field: 'user', scope: 'premieres' },
  // Live: templates, studio overlays, stream keys, scheduled hangouts (host, or one
  // name among the attendees), stream stats, polls, recent chat and clip notices.
  { coll: 'stream-templates', field: 'owner', scope: 'streams' },
  { coll: 'studio-overlays', field: 'owner', scope: 'streams' },
  { coll: 'stream-secrets', field: 'owner', scope: 'streams' },
  { coll: 'hangouts-events', field: 'hostUsername', scope: 'streams' },
  { coll: 'hangouts-events', field: 'attendees', scope: 'streams', pull: true },
  { coll: 'live_events', field: 'host', scope: 'streams' },
  { coll: 'stream-stats', field: 'host', scope: 'streams' },
  { coll: 'stream-polls', field: 'host', scope: 'streams' },
  { coll: 'livestreams', field: 'channel', scope: 'streams' },
  { coll: 'chat-backlog', field: 'identity', scope: 'streams' },
  // "Your stream clips are ready" notices (services/streamClipNotices.js).
  { coll: 'stream_clip_notices', field: 'user', scope: 'streams' },
  // Channel settings: ad choices, donation addresses, API keys, page layouts.
  { coll: 'ad_creator_prefs', field: '_id', scope: 'creator_settings' },
  // Share & earn: whether other people may fund pools on your videos.
  { coll: 'share_bounty_prefs', field: '_id', scope: 'creator_settings' },
  { coll: 'ad_video_optouts', field: 'owner', scope: 'creator_settings' },
  { coll: 'ad_audio_choices', field: 'owner', scope: 'creator_settings' },
  { coll: 'donations', field: 'username', scope: 'creator_settings' },
  { coll: 'embed-api-keys', field: 'owner', scope: 'creator_settings' },
  { coll: 'profile_layouts', field: '_id', scope: 'creator_settings' },
  { coll: 'spotlight-pages', field: 'owner', scope: 'creator_settings' },
  { coll: 'channel-rewards', field: 'owner', scope: 'creator_settings' },
  // Automations (rules the account set up) and channel / feed imports.
  { coll: 'automations', field: 'user', scope: 'tools' },
  { coll: 'automation-state', field: 'user', scope: 'tools' },
  { coll: 'automation-runs', field: 'user', scope: 'tools' },
  { coll: 'import-auto', field: 'user', scope: 'tools' },
  { coll: 'import-batches', field: 'user', scope: 'tools' },
  { coll: 'import-records', field: 'user', scope: 'tools' },
  // Other social accounts verified as theirs (utils/db.js getLinksCollection).
  { coll: SOCIAL_LINKS_COLLECTION, field: 'hive_username', scope: 'linked_accounts' },
  // The old 3Speak sign-in: Hive name -> legacy user id, its login challenges and
  // follows. The legacy `users` row (with the email) is reached through
  // `hiveaccounts`, see LEGACY_USERS below.
  { coll: 'hiveaccounts', field: 'account', scope: 'legacy_account' },
  { coll: 'hiveaccountchallenges', field: 'account', scope: 'legacy_account' },
  { coll: 'subscriptions', field: 'userId', scope: 'legacy_account' },
  // Feedback and ratings sent from the app (screenshots: REVIEW_SCREENSHOTS below).
  { coll: 'reviews', field: 'username', scope: 'feedback' },
  // Points: watching and listening counted for points (only with rewards on), the
  // follower count baseline, worn cosmetics and daily stream extras.
  { coll: 'points-activity', field: 'user', scope: 'points' },
  { coll: 'points-follower-base', field: '_id', scope: 'points' },
  // Which award ids the finders already had a final answer for (services/pointsAwards.js,
  // 120 day TTL). Deleting it only makes the next run ask again: the payment itself is
  // in points-awards (EXPORT_ONLY), which answers `already`.
  { coll: 'points-award-log', field: 'user', scope: 'points' },
  { coll: 'points-cosmetics', field: 'user', scope: 'points' },
  { coll: 'stream-extra', field: 'user', scope: 'points' },
  // An account waiting for its 3SP welcome grant or for an on-demand mint
  // (services/points/token.js): a name inside the shared `grant-requests` or
  // `mint-requests` row; delete takes it out of the list.
  { coll: 'points-token', field: 'users', scope: 'points', pull: true },
  // Hangouts writes these two (same database): earn rows waiting for the checker (TTL 7 days).
  { coll: 'points-earn-outbox', field: 'user', scope: 'points' },
  // Hangouts writes this too: live points boosts and stakes waiting for Magi (TTL 1 day).
  { coll: 'points-live-waiting', field: 'user', scope: 'points' },
  // Shop extras that are no record of value themselves (the orders that paid for
  // them are kept below): monthly support totals, streak freeze days, and the
  // bounties (challenge text) the account started in a stream.
  { coll: 'points-support', field: 'user', scope: 'points' },
  { coll: 'points-streak-freezes', field: 'user', scope: 'points' },
  { coll: 'points-bounties', field: 'createdBy', scope: 'points' },
  // Channel memberships (utils/memberships.js): channels the account is a member
  // of, paid playlists and posts it bought, and for its own channel the membership
  // settings, paid playlists and one-time post prices it set up. The payments themselves are on Magi. A creator's
  // member list is not in their export or erasure: each row is the MEMBER's (a
  // collection is either OWNED or EXPORT_ONLY, never both, see the gdpr test).
  { coll: 'channel-memberships', field: 'member', scope: 'memberships' },
  { coll: 'playlist-purchases', field: 'buyer', scope: 'memberships' },
  { coll: 'channel-membership-settings', field: 'channel', scope: 'memberships' },
  { coll: 'paid-playlists', field: 'channel', scope: 'memberships' },
  { coll: 'post-purchases', field: 'buyer', scope: 'memberships' },
  { coll: 'paid-posts', field: 'channel', scope: 'memberships' },
];

// Exported, but KEPT on a deletion request (GDPR Art. 17(3)(b)/(e): records we must
// keep for accounting, or to stop a banned account starting over). The user is told
// so in DATA_SCOPE and in the delete result.
const EXPORT_ONLY = [
  // Payments, payouts, tips, boosts, promotions and advertiser contracts.
  { coll: 'ad_payouts', field: 'account', scope: 'payments' },
  // Share & earn pools someone opened or put money into, the transfers that funded
  // them and the rewards and refunds they paid out.
  { coll: 'share_bounties', field: 'funder', scope: 'payments' },
  // Every account that put money into a pool (anyone may fund any video).
  { coll: 'share_bounties', field: 'funders', scope: 'payments' },
  { coll: 'share_bounty_fundings', field: 'from', scope: 'payments' },
  { coll: 'share_bounty_payouts', field: 'to', scope: 'payments' },
  { coll: 'supports', field: 'tipper', scope: 'payments' },
  { coll: 'supports', field: 'author', scope: 'payments' },
  { coll: 'promotion_payments', field: 'from', scope: 'payments' },
  { coll: 'promotion_payments', field: 'user', scope: 'payments' },
  { coll: 'ad_payments', field: 'from', scope: 'payments' },
  { coll: 'stream-boosts', field: 'sender', scope: 'payments' },
  { coll: 'stream-boosts', field: 'host', scope: 'payments' },
  { coll: 'ad_advertisers', field: 'hiveAccount', scope: 'payments' },
  { coll: 'ad_campaigns', field: 'hiveAccount', scope: 'payments' },
  // Points balance, its history and what was bought with points (records of value).
  { coll: 'points', field: 'user', scope: 'points' },
  { coll: 'points-ledger', field: 'user', scope: 'points' },
  { coll: 'points-spends', field: 'user', scope: 'points' },
  // 3SP mint batches that minted to the account (services/points/token.js `users`).
  { coll: 'points-mint', field: 'users', scope: 'points' },
  { coll: 'points-awards', field: 'user', scope: 'points' },
  { coll: 'points-shop-orders', field: 'user', scope: 'points' },
  { coll: 'points-shop-orders', field: 'target', scope: 'points' },
  // Which content request each post a creator delivered was given for (one post pays
  // one request, services/points/shopAccount.js): kept with the orders it paid.
  { coll: 'points-request-deliveries', field: 'creator', scope: 'points' },
  { coll: 'points-membership-pays', field: 'user', scope: 'points' },
  { coll: 'points-membership-collects', field: 'channel', scope: 'points' },
  { coll: 'audio_length_grants', field: 'user', scope: 'points' },
  { coll: 'publish_slot_grants', field: 'owner', scope: 'points' },
  { coll: 'story_extensions', field: 'user', scope: 'points' },
  { coll: 'story_streak_freezes', field: 'user', scope: 'points' },
  { coll: 'encode_priority_grants', field: 'user', scope: 'points' },
  { coll: 'premiere_front_row', field: 'user', scope: 'points' },
  { coll: 'home_spotlight', field: 'user', scope: 'points' },
  // Pro status, upload limits and account standing (bans, restrictions).
  { coll: 'embed-users', field: 'username', scope: 'subscriptions' },
  // Pro day passes one member gave another (services/proGift.js): the record of a
  // grant between two accounts, on both sides. Kept, like a payment: it is what
  // the receiver's Pro came from, and what limits the giver to one a month.
  { coll: 'pro_gifts', field: 'giver', scope: 'pro_gifts' },
  { coll: 'pro_gifts', field: 'to', scope: 'pro_gifts' },
  { coll: 'contentcreators', field: 'username', scope: 'subscriptions' },
  // Reports the account filed about videos or other accounts (safety records).
  { coll: 'reporteddatas', field: 'reportedBy', scope: 'feedback' },
  { coll: 'reportedusers', field: 'reportedBy', scope: 'feedback' },
];

// watch_history keys by a compound _id "user:owner:permlink", matched by prefix.
const WATCH_HISTORY = 'watch_history';
// The legacy `users` row (email, login) has no Hive name; hiveaccounts maps
// { account, user_id } -> users._id.
const LEGACY_USERS = 'users';
// Feedback screenshots point at their review by `review_id`.
const REVIEW_SCREENSHOTS = 'review_screenshots';
const SUPPRESSION = 'gdpr-suppressed';

// Scope of the rows reached through another collection, for the scope check.
const LINKED_SCOPES = { [WATCH_HISTORY]: 'watch_history', [LEGACY_USERS]: 'legacy_account', [REVIEW_SCREENSHOTS]: 'feedback' };

const HIVE_RE = /^[a-z][a-z0-9.-]{1,15}$/;

// Escape regex metachars: a Hive name can contain '.' which would otherwise match
// any char in the watch_history _id prefix.
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normUser = (u) => String(u || '').trim().toLowerCase().replace(/^@/, '');
// `pull` on `list` takes the name out of a list of names; on `list.key`, the
// entries `{ key: name }` out of a list of objects.
function pullOf(field, username) {
  const dot = field.lastIndexOf('.');
  return dot < 0 ? { [field]: username } : { [field.slice(0, dot)]: { [field.slice(dot + 1)]: username } };
}
const isHex24 = (v) => typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v);

/**
 * Filters for the rows reached through another collection. Computed BEFORE anything
 * is deleted, because deleting hiveaccounts / reviews would lose the link.
 * `users.keep` holds legacy ids another Hive account still points at: that row is
 * exported but not deleted, so erasing one account never breaks another.
 */
async function linkedFilters(db, username) {
  const { ObjectId } = require('mongodb');
  const links = await db.collection('hiveaccounts').find({ account: username }, { projection: { user_id: 1 } }).toArray();
  const raw = links.map((l) => l.user_id).filter((v) => v != null);
  const ids = [];
  for (const v of raw) {
    ids.push(v);
    if (isHex24(v)) ids.push(new ObjectId(v));
    else if (v instanceof ObjectId) ids.push(String(v));
  }
  const shared = ids.length
    ? await db.collection('hiveaccounts').find({ user_id: { $in: ids }, account: { $ne: username } }, { projection: { user_id: 1 } }).toArray()
    : [];
  const sharedKeys = new Set(shared.map((s) => String(s.user_id)));
  const own = ids.filter((v) => !sharedKeys.has(String(v)));

  const reviews = await db.collection('reviews').find({ username }, { projection: { _id: 1 } }).toArray();
  const reviewIds = reviews.flatMap((r) => [r._id, String(r._id)]);

  return {
    [WATCH_HISTORY]: { all: { _id: { $regex: `^${esc(username)}:` } } },
    [LEGACY_USERS]: { all: ids.length ? { _id: { $in: ids } } : null, own: own.length ? { _id: { $in: own } } : null, kept: sharedKeys.size },
    [REVIEW_SCREENSHOTS]: { all: reviewIds.length ? { review_id: { $in: reviewIds } } : null },
  };
}

/** Data-subject requests. status: 'open' (default) | 'done' | 'all'. */
async function listRequests(db, { status = 'open' } = {}) {
  const q = status === 'all' ? {} : { status };
  const rows = await db.collection('gdpr-requests').find(q).sort({ dueAt: 1 }).toArray();
  return rows.map((r) => ({
    ...r,
    daysLeft: r.dueAt ? Math.ceil((new Date(r.dueAt).getTime() - Date.now()) / 86400000) : null,
  }));
}

/** Everything we hold for an account (Art. 15). Returns the export object. */
async function exportUser(db, usernameRaw) {
  const username = normUser(usernameRaw);
  const out = { account: username, exportedAt: new Date().toISOString(), data: {} };
  // A row named on two of its columns (a version she saved in her own project) is listed once.
  const add = (coll, rows) => {
    const have = new Set((out.data[coll] || []).map((r) => String(r._id)));
    const fresh = rows.filter((r) => !have.has(String(r._id)));
    if (fresh.length) out.data[coll] = (out.data[coll] || []).concat(fresh);
  };

  for (const { coll, field } of [...OWNED, ...EXPORT_ONLY]) {
    // A collection may be listed twice (two name columns), so add up, never overwrite.
    add(coll, await db.collection(coll).find({ [field]: username }).toArray());
  }
  const linked = await linkedFilters(db, username);
  for (const [coll, f] of Object.entries(linked)) {
    if (f.all) add(coll, await db.collection(coll).find(f.all).toArray());
  }

  out.note = [
    'This is everything 3Speak holds in its own database for this account.',
    'Your posts, comments, votes and viewer-tags also exist on the Hive blockchain,',
    'which is public and outside our control: you published them there with your own',
    'keys. You can read them directly from any Hive API node, e.g.',
    `https://api.hive.blog  (account: ${username})`,
    'We cannot delete blockchain records, and neither can anyone else.',
    'Keys, stream keys and other secrets are left out: they still work, so they never',
    'leave our database; replace them in your settings instead.',
  ].join(' ');
  out.data = redactSecrets(out.data);
  return out;
}

// Credentials never leave in an export: it goes by email to whoever filed the
// request. Per collection, the fields known to hold one (stream keys, API keys and
// their encrypted or hashed forms, automation env); everywhere, any field whose name
// says it is a secret.
const SECRET_FIELDS = {
  'stream-secrets': ['enc', 'hash', 'dockEnc', 'dockHash'],
  'embed-api-keys': ['key'],
  livestreams: ['streamkey'],
  automations: ['env'],
  'import-auto': ['env'],
  users: ['password', 'hash', 'salt'],
  'push-subscriptions': ['keys', 'endpoint'],
};
const SECRET_NAME_RE = /(secret|token|password|passwd|apikey|api_key|privatekey|private_key|streamkey|stream_key|wif)$/i;

function redactValue(value, exact) {
  if (Array.isArray(value)) return value.map((v) => redactValue(v, exact));
  if (!value || typeof value !== 'object' || value instanceof Date || value._bsontype) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = k !== '_id' && (exact.has(k) || SECRET_NAME_RE.test(k)) ? '[redacted]' : redactValue(v, new Set());
  }
  return out;
}

function redactSecrets(data) {
  const out = {};
  for (const [coll, rows] of Object.entries(data)) {
    out[coll] = redactValue(rows, new Set(SECRET_FIELDS[coll] || []));
  }
  return out;
}

/**
 * Purge our copies for an account (Art. 17) + suppression-list it. dryRun:true (the
 * default) counts without deleting. Returns a per-collection breakdown of what was
 * (or would be) deleted, and `kept`: the EXPORT_ONLY rows left in place on purpose.
 */
async function deleteUser(db, usernameRaw, { dryRun = true } = {}) {
  const username = normUser(usernameRaw);
  const breakdown = {};
  const kept = {};
  let total = 0;
  const count = (coll, n) => { if (n) { total += n; breakdown[coll] = (breakdown[coll] || 0) + n; } };

  // Before anything goes: the deletes below remove the rows these links run through.
  const linked = await linkedFilters(db, username);

  for (const { coll, field, pull } of OWNED) {
    const q = { [field]: username };
    const n = await db.collection(coll).countDocuments(q);
    if (!n) continue;
    count(coll, n);
    if (dryRun) continue;
    if (pull) await db.collection(coll).updateMany(q, { $pull: pullOf(field, username) });
    else await db.collection(coll).deleteMany(q);
  }
  for (const [coll, f] of Object.entries(linked)) {
    const q = coll === LEGACY_USERS ? f.own : f.all;
    if (!q) continue;
    const n = await db.collection(coll).countDocuments(q);
    count(coll, n);
    if (n && !dryRun) await db.collection(coll).deleteMany(q);
  }
  if (linked[LEGACY_USERS].kept) kept[LEGACY_USERS] = linked[LEGACY_USERS].kept;

  for (const { coll, field } of EXPORT_ONLY) {
    const n = await db.collection(coll).countDocuments({ [field]: username });
    if (n) kept[coll] = (kept[coll] || 0) + n;
  }

  // The step everyone forgets: without this the next indexer sync re-adds the account.
  if (!dryRun) {
    await db.collection(SUPPRESSION).updateOne(
      { _id: username },
      { $set: { suppressedAt: new Date() } },
      { upsert: true },
    );
  }

  return {
    username,
    dryRun,
    total,
    breakdown,
    kept,
    suppressed: !dryRun,
    note: 'Not deleted (and cannot be): this account\'s posts, comments, votes and viewer-tags on the Hive blockchain. '
      + 'Kept on purpose (see `kept`): payment, points and account-standing records, and reports the account filed; they are in the export.',
  };
}

/** Mark a request fulfilled. */
async function closeRequest(db, ref) {
  const r = await db.collection('gdpr-requests').updateOne(
    { ref: String(ref) },
    { $set: { status: 'done', closedAt: new Date() } },
  );
  return { ref: String(ref), closed: r.matchedCount > 0 };
}

module.exports = {
  listRequests, exportUser, deleteUser, closeRequest,
  OWNED, EXPORT_ONLY, LINKED_SCOPES, HIVE_RE, normUser,
};
