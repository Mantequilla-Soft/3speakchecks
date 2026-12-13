/**
 * /scheduled-posts routes — user-facing API for the scheduled-posts feature.
 *
 * Write paths (POST create, update, cancel) take a signature under the owner's
 * posting authority, so a stranger can't queue, rewrite or cancel posts on behalf
 * of another user: the app key alone is public (it ships in the frontend bundle),
 * and the cron publishes a queued post AS its owner. The list (GET /:username)
 * holds the owner's drafts and queued posts: it takes the owner's session vouch
 * (utils/privateReads.js, PRIVATE_READS_PROOF).
 *
 * Signed message format (body fields `signature` and `timestamp`, ms):
 *   create:  scheduled-post|create|<owner>|<permlink>|<scheduledOn as sent>|<timestamp>
 *   draft:   scheduled-post|draft|<owner>|<permlink>|<timestamp>     (create with draft: true)
 *   publish: scheduled-post|publish|<owner>|<permlink>|<scheduledOn as sent>|<timestamp>
 *   update:  scheduled-post|update|<owner>|<permlink>|<timestamp>
 *   cancel:  scheduled-post|cancel|<owner>|<permlink>|<timestamp>
 *
 * Drafts: a post saved with `draft: true` is kept with status "draft" and no
 * scheduledOn, so the cron never touches it. POST /publish turns it into an
 * ordinary scheduled post, due at the time given (the current time = at the
 * cron's next run). Update and cancel work on drafts as on scheduled posts.
 *
 * Audio: `audioPermlink` names the upload on audio.3speak.tv, which the cron
 * links to the post once it is out (embed-audio post_permlink), and
 * `playlistAdd` ({ playlist_id, position }) is broadcast with the post as the
 * owner's 3speak_playlist_add (services/scheduledPosts.js).
 *
 * Signed by the owner's own posting key (Keychain and the other wallets), or by
 * @threespeak (AD_SIGNING_DELEGATES) under the posting authority the owner granted
 * it: HiveSigner and Butter Auth sessions hold no key in the browser, so 3speak.tv's
 * API signs for them once it has verified the session, as it does for the ad
 * preferences. That grant is required anyway: without it the cron cannot publish.
 *
 * Enforced unless SCHEDULED_POSTS_REQUIRE_SIGNATURE=false. That switch is only a
 * rollback: with it, an unsigned write is taken (the old app-key model) and logged
 * once per owner and action.
 *
 * Daily publish limit (utils/publishQuota.js): create (not a draft), update
 * (when the time changes) and publish refuse a video or Short that would go
 * over the free accounts' limit at its time with a 429 { error, code:
 * 'daily_publish_limit', kind, limit, conflicts, next_free_at, upgrade_url },
 * after the checks above. Any lookup error lets it through.
 */

const express = require('express');
const router = express.Router();
const { ObjectId } = require('mongodb');
const { getDb } = require('../utils/db');
const { verifyHiveAuthority } = require('../utils/hiveAuth');
const { validateApiKey } = require('../utils/middleware');
const { asText } = require('../utils/input');
const { COLLECTION, hasThreespeakPostingAuthority } = require('../services/scheduledPosts');
const { publishLimitRefusal } = require('../utils/publishQuota');
const { requirePrivateRead } = require('../utils/privateReads');
const { SIGNATURE_TIMESTAMP_TOLERANCE_MS, HIVE_AUTH_REQUIRED, AD_SIGNING_DELEGATES } = require('../utils/config');

const VALID_PAYOUT = new Set(['default', 'powerup', 'decline']);
// What update may change: a post still waiting for its time, or a draft.
const EDITABLE = ['scheduled', 'draft'];
// Backend floor is 5 minutes (slack for cron drift / clock skew); the frontend
// keeps a stricter 15-minute floor for the schedule picker.
const MIN_LEAD_MS = 5 * 60 * 1000;
const MAX_LEAD_MS = 90 * 24 * 60 * 60 * 1000; // and no more than 90 days

function buildCreateMessage({ owner, permlink, scheduledOn, timestamp }) {
    return ['scheduled-post', 'create', owner, permlink, scheduledOn, String(timestamp)].join('|');
}
function buildDraftMessage({ owner, permlink, timestamp }) {
    return ['scheduled-post', 'draft', owner, permlink, String(timestamp)].join('|');
}
function buildPublishMessage({ owner, permlink, scheduledOn, timestamp }) {
    return ['scheduled-post', 'publish', owner, permlink, scheduledOn, String(timestamp)].join('|');
}
function buildCancelMessage({ owner, permlink, timestamp }) {
    return ['scheduled-post', 'cancel', owner, permlink, String(timestamp)].join('|');
}
function buildUpdateMessage({ owner, permlink, timestamp }) {
    return ['scheduled-post', 'update', owner, permlink, String(timestamp)].join('|');
}

const AUDIO_PERMLINK_RE = /^[a-z0-9-]{1,255}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/** The audio fields of a create: { audioPermlink, playlistAdd } or { error }. */
function audioFields(body) {
    const out = { audioPermlink: null, playlistAdd: null };
    if (body.audioPermlink != null && body.audioPermlink !== '') {
        if (typeof body.audioPermlink !== 'string' || !AUDIO_PERMLINK_RE.test(body.audioPermlink)) return { error: 'audioPermlink is invalid' };
        out.audioPermlink = body.audioPermlink;
    }
    if (body.playlistAdd != null) {
        const pa = body.playlistAdd;
        const position = Number.isInteger(pa && pa.position) ? Math.max(0, Math.min(100000, pa.position)) : 0;
        if (!pa || typeof pa.playlist_id !== 'string' || !PLAYLIST_ID_RE.test(pa.playlist_id)) return { error: 'playlistAdd.playlist_id is invalid' };
        out.playlistAdd = { playlist_id: pa.playlist_id, position };
    }
    return out;
}

// Enforced unless SCHEDULED_POSTS_REQUIRE_SIGNATURE is explicitly 'false' (the
// rollback switch): the app has signed every write since the signing shipped.
const signatureRequired = () => String(process.env.SCHEDULED_POSTS_REQUIRE_SIGNATURE || '').trim().toLowerCase() !== 'false';

/**
 * Does the body carry a signature for `buildMessage(timestamp)` under `owner`'s
 * posting authority? 'ok', or why not: 'missing', 'expired', 'invalid'.
 */
async function ownerProof(body, owner, buildMessage) {
    if (!HIVE_AUTH_REQUIRED) return 'ok';
    const signature = asText(body.signature).trim().slice(0, 200);
    const tsRaw = asText(body.timestamp).trim();
    if (!signature || !tsRaw) return 'missing';
    const timestamp = parseInt(tsRaw, 10);
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > SIGNATURE_TIMESTAMP_TOLERANCE_MS) return 'expired';
    try {
        const { ok, signer } = await verifyHiveAuthority({
            message: buildMessage(timestamp), signature, username: owner, allowedDelegates: AD_SIGNING_DELEGATES,
        });
        if (ok && signer !== owner) console.log(`[scheduledPosts] write for @${owner} signed by delegate @${signer}`);
        return ok ? 'ok' : 'invalid';
    } catch (_) {
        return 'invalid'; // unknown account, or a signature that does not parse
    }
}

const PROOF_ERRORS = { missing: 'Signature required', expired: 'timestamp out of tolerance', invalid: 'Invalid signature' };
const loggedUnsigned = new Set();

/**
 * The signature gate of one write. Returns true when the request may go on;
 * otherwise it has answered 401 (enforced) and returns false.
 */
async function signedByOwner(req, res, action, owner, buildMessage) {
    const why = await ownerProof(req.body || {}, owner, buildMessage);
    if (why === 'ok') return true;
    if (signatureRequired()) {
        res.status(401).json({ error: PROOF_ERRORS[why], expected_message: buildMessage('<ms>') });
        return false;
    }
    const key = `${action}:${owner}`;
    if (!loggedUnsigned.has(key)) {
        if (loggedUnsigned.size >= 5000) loggedUnsigned.clear();
        loggedUnsigned.add(key);
        console.warn(`[scheduledPosts] ${action} for @${owner} without a valid owner signature (${why}); SCHEDULED_POSTS_REQUIRE_SIGNATURE=false`);
    }
    return true;
}

/* ─── POST /scheduled-posts/create ────────────────────────────────────── */
router.post('/create', validateApiKey, express.json({ limit: '2mb' }), async (req, res) => {
    try {
        const {
            owner,
            permlink,
            scheduledOn,           // ISO-8601 string
            title = '',
            description = '',
            body,                  // full post body — frontend builds it (description + embed URL etc.)
            tags = [],
            jsonMetadata,          // optional; if missing, we build a minimal one from app/tags
            beneficiaries = [],
            payoutOptions = 'default',
            thumbnail = null,
            parentAuthor = '',
            parentPermlink = 'hive-181335',
            embedPermlink = null,   // embedvideos service's internal permlink; lets the cron link the video record to the broadcast Hive post afterwards
            reblog = false,         // "Add to my blog": the cron reblogs the post onto the owner's blog after posting
            premiere = false,       // "List as a premiere" (opt-in): countdown page, Notify me, live chat (routes/premieres.js)
            draft = false,          // keep it as a draft: no time, never published until POST /publish
        } = req.body || {};
        const isDraft = draft === true;

        // ─── basic validation ──────────────────────────────────────────
        if (!owner || typeof owner !== 'string') {
            return res.status(422).json({ error: 'owner is required' });
        }
        if (!permlink || typeof permlink !== 'string') {
            return res.status(422).json({ error: 'permlink is required' });
        }
        const scheduledMs = isDraft ? null : Date.parse(scheduledOn);
        if (!isDraft && !Number.isFinite(scheduledMs)) {
            return res.status(422).json({ error: 'scheduledOn must be a valid ISO-8601 date' });
        }
        const leadMs = isDraft ? null : scheduledMs - Date.now();
        if (!isDraft && (leadMs < MIN_LEAD_MS || leadMs > MAX_LEAD_MS)) {
            return res.status(422).json({ error: 'scheduledOn must be between 5 minutes and 90 days from now' });
        }
        const audio = audioFields(req.body || {});
        if (audio.error) return res.status(422).json({ error: audio.error });
        if (!VALID_PAYOUT.has(String(payoutOptions).toLowerCase())) {
            return res.status(422).json({ error: 'payoutOptions must be default | powerup | decline' });
        }

        // ─── the owner's signature (see the file header) ───────────────
        const signedOn = asText(scheduledOn);
        if (!await signedByOwner(req, res, isDraft ? 'draft' : 'create', owner,
            (timestamp) => (isDraft
                ? buildDraftMessage({ owner, permlink, timestamp })
                : buildCreateMessage({ owner, permlink, scheduledOn: signedOn, timestamp })))) return undefined;

        // ─── authorize: the on-chain @threespeak grant ─────────────────
        // Without that grant the cron couldn't broadcast for the owner anyway. On
        // its own (with the public app key) it only meant "act as any user who
        // opted into @threespeak", which is what the signature above closes.
        let granted;
        try {
            granted = await hasThreespeakPostingAuthority(owner);
        } catch (err) {
            console.error('[scheduledPosts] posting-auth check error:', err.message || err);
            return res.status(502).json({ error: 'Could not verify posting authority' });
        }
        if (!granted) {
            return res.status(403).json({ error: 'owner has not granted @threespeak posting authority' });
        }

        // ─── the daily publish limit (free accounts) ───────────────────
        if (!isDraft) {
            const refusal = await publishLimitRefusal(owner, { permlink, embedPermlink, audioPermlink: audio.audioPermlink }, scheduledMs);
            if (refusal) return res.status(429).json(refusal);
        }

        // ─── upsert (allow re-scheduling a not-yet-posted entry) ──────
        const db = await getDb();
        const coll = db.collection(COLLECTION);

        const now = new Date();
        const finalJsonMetadata = jsonMetadata && typeof jsonMetadata === 'object'
            ? jsonMetadata
            : { app: '3speak/embed', tags: Array.isArray(tags) ? tags : [] };

        const doc = {
            owner,
            permlink,
            status: isDraft ? 'draft' : 'scheduled',
            scheduledOn: isDraft ? null : new Date(scheduledMs),
            title,
            description,
            body: body || description, // body is what gets broadcast; fall back to description.
            tags: Array.isArray(tags) ? tags : [],
            jsonMetadata: finalJsonMetadata,
            beneficiaries: Array.isArray(beneficiaries) ? beneficiaries : [],
            payoutOptions: String(payoutOptions).toLowerCase(),
            thumbnail,
            parentAuthor,
            parentPermlink,
            embedPermlink,
            ...(audio.audioPermlink ? { audioPermlink: audio.audioPermlink } : {}),
            ...(audio.playlistAdd ? { playlistAdd: audio.playlistAdd } : {}),
            reblog: reblog === true,
            premiere: premiere === true,
            attempts: 0,
            lastError: null,
            createdAt: now,
            updatedAt: now,
        };

        try {
            const result = await coll.findOneAndUpdate(
                { owner, permlink },
                { $set: doc },
                { upsert: true, returnDocument: 'after' },
            );
            const saved = result && (result.value || result);
            // The audio upload is already on audio.3speak.tv, and every audio list
            // shows a published row whether it has a post or not: hold it back
            // (status "scheduled") until the cron publishes the post and links it.
            if (audio.audioPermlink) {
                await db.collection('embed-audio').updateOne(
                    { owner, permlink: audio.audioPermlink, status: 'published', post_permlink: { $in: [null, ''] } },
                    { $set: { status: 'scheduled', scheduled_post: permlink } },
                );
            }
            return res.status(201).json({ success: true, id: saved && saved._id, scheduledOn: doc.scheduledOn, ...(isDraft ? { status: 'draft' } : {}) });
        } catch (err) {
            // Duplicate-key on (owner, permlink) shouldn't happen under upsert,
            // but surface it loudly if it ever does.
            console.error('[scheduledPosts] create error:', err.message || err);
            return res.status(500).json({ error: 'Could not save scheduled post' });
        }
    } catch (err) {
        console.error('[scheduledPosts] /create unexpected error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

/* ─── GET /scheduled-posts/:username ──────────────────────────────────── */
// The owner's own drafts and queued posts: only for the owner (utils/privateReads.js).
router.get('/:username', requirePrivateRead((req) => req.params.username), async (req, res) => {
    try {
        const owner = String(req.params.username || '').trim().toLowerCase();
        if (!owner) return res.status(400).json({ error: 'username required' });

        const status = req.query.status ? String(req.query.status) : null;
        const limit = Math.min(100, parseInt(req.query.limit, 10) || 50);

        const db = await getDb();
        const query = { owner };
        if (status) query.status = status;

        const docs = await db.collection(COLLECTION)
            .find(query)
            .sort({ scheduledOn: 1 })
            .limit(limit)
            .toArray();

        // Which of the video posts are Shorts: their embed upload says so (the
        // studio's publish-limit check needs the kind, see utils/publishQuota.js)
        const videoDocs = docs.filter(d => !d.audioPermlink);
        const shortKeys = new Set();
        if (videoDocs.length) {
            const rows = await db.collection('embed-video').find(
                { owner, permlink: { $in: videoDocs.map(d => d.embedPermlink || d.permlink) }, short: true },
                { projection: { permlink: 1 } },
            ).toArray();
            rows.forEach(r => shortKeys.add(r.permlink));
        }

        // Strip the large `body` / `jsonMetadata` fields from the list view to keep responses small.
        const list = docs.map(d => ({
            id: d._id,
            owner: d.owner,
            permlink: d.permlink,
            status: d.status,
            scheduledOn: d.scheduledOn,
            title: d.title,
            description: d.description,
            tags: d.tags,
            beneficiaries: d.beneficiaries,
            payoutOptions: d.payoutOptions,
            thumbnail: d.thumbnail,
            premiere: d.premiere === true,
            // An audio post (scheduled or a draft) names its upload; a video its
            // embed, which may be a Short.
            kind: d.audioPermlink ? 'audio' : (shortKeys.has(d.embedPermlink || d.permlink) ? 'short' : 'video'),
            postedAt: d.postedAt || null,
            broadcastTxId: d.broadcastTxId || null,
            lastError: d.lastError || null,
            attempts: d.attempts || 0,
            createdAt: d.createdAt,
            updatedAt: d.updatedAt,
        }));

        return res.json({ count: list.length, scheduled_posts: list });
    } catch (err) {
        console.error('[scheduledPosts] /:username error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

/* ─── POST /scheduled-posts/update ────────────────────────────────────── */
// Edit a still-`scheduled` post or a draft: title/description/body/scheduledOn/tags/
// beneficiaries/payoutOptions/thumbnail/jsonMetadata/embedPermlink can all
// change. Posts already in `processing`, `posted`, `cancelled`, or `failed`
// states are immutable — the route returns 404 / 409 for those.
router.post('/update', validateApiKey, express.json({ limit: '2mb' }), async (req, res) => {
    try {
        const { owner, permlink, updates } = req.body || {};

        if (!owner || typeof owner !== 'string') return res.status(422).json({ error: 'owner required' });
        if (!permlink || typeof permlink !== 'string') return res.status(422).json({ error: 'permlink required' });
        if (!updates || typeof updates !== 'object') return res.status(422).json({ error: 'updates object required' });

        if (!await signedByOwner(req, res, 'update', owner,
            (timestamp) => buildUpdateMessage({ owner, permlink, timestamp }))) return undefined;

        // And the on-chain @threespeak grant, as for /create (see the note there).
        let granted;
        try {
            granted = await hasThreespeakPostingAuthority(owner);
        } catch (err) {
            console.error('[scheduledPosts] posting-auth check error:', err.message || err);
            return res.status(502).json({ error: 'Could not verify posting authority' });
        }
        if (!granted) {
            return res.status(403).json({ error: 'owner has not granted @threespeak posting authority' });
        }

        // Whitelist of fields the user can edit — never lets the client touch
        // status / attempts / postedAt / broadcastTxId etc.
        const ALLOWED = [
            'title', 'description', 'body', 'tags', 'jsonMetadata',
            'beneficiaries', 'payoutOptions', 'thumbnail',
            'parentAuthor', 'parentPermlink', 'embedPermlink', 'reblog', 'premiere',
        ];
        const $set = { updatedAt: new Date() };
        for (const k of ALLOWED) {
            if (Object.prototype.hasOwnProperty.call(updates, k)) {
                $set[k] = updates[k];
            }
        }
        if ('reblog' in $set) $set.reblog = $set.reblog === true;
        if ('premiere' in $set) $set.premiere = $set.premiere === true;
        if (Object.prototype.hasOwnProperty.call(updates, 'payoutOptions')) {
            const v = String(updates.payoutOptions).toLowerCase();
            if (!VALID_PAYOUT.has(v)) {
                return res.status(422).json({ error: 'payoutOptions must be default | powerup | decline' });
            }
            $set.payoutOptions = v;
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'scheduledOn')) {
            const ms = Date.parse(updates.scheduledOn);
            if (!Number.isFinite(ms)) {
                return res.status(422).json({ error: 'scheduledOn must be a valid ISO-8601 date' });
            }
            const lead = ms - Date.now();
            if (lead < MIN_LEAD_MS || lead > MAX_LEAD_MS) {
                return res.status(422).json({ error: 'scheduledOn must be between 5 minutes and 90 days from now' });
            }
            $set.scheduledOn = new Date(ms);
            // Re-arming the schedule: zero the failure bookkeeping so the cron
            // gets a fresh shot at it.
            $set.attempts = 0;
            $set.lastError = null;
        }

        const db = await getDb();

        // Keep jsonMetadata (the actual broadcast payload) in sync with field-level
        // edits. Tags and thumbnail changes both live in jsonMetadata too (tags
        // array + top-level `image: [url]` + nested `video.thumbnail`). Without
        // this, the cron would broadcast with stale metadata while the doc fields
        // show the new values.
        const fieldsThatAffectJsonMeta = ['tags', 'thumbnail', 'premiere'];
        const touchesJsonMeta = fieldsThatAffectJsonMeta.some(
            k => Object.prototype.hasOwnProperty.call(updates, k)
        );
        if (touchesJsonMeta) {
            const current = await db.collection(COLLECTION).findOne(
                { owner, permlink, status: { $in: EDITABLE } },
                { projection: { jsonMetadata: 1 } },
            );
            if (current) {
                const meta = Object.assign({}, current.jsonMetadata || {});
                if (Object.prototype.hasOwnProperty.call(updates, 'tags')) {
                    meta.tags = Array.isArray(updates.tags) ? updates.tags : [];
                }
                if (Object.prototype.hasOwnProperty.call(updates, 'thumbnail')) {
                    const t = updates.thumbnail;
                    if (t) {
                        meta.image = [t];
                        meta.video = Object.assign({}, meta.video || {});
                        meta.video.thumbnail = t;
                    } else {
                        delete meta.image;
                        if (meta.video) delete meta.video.thumbnail;
                    }
                }
                // The premiere listing rides in the post too (video.premiere), so the
                // watch page knows to ask for its chat long after the premiere.
                if (Object.prototype.hasOwnProperty.call(updates, 'premiere')) {
                    meta.video = Object.assign({}, meta.video || {});
                    if (updates.premiere === true) meta.video.premiere = true;
                    else delete meta.video.premiere;
                }
                $set.jsonMetadata = meta;
            }
        }

        // A draft keeps no time: it gets one from POST /publish.
        const isDraftDoc = await db.collection(COLLECTION).countDocuments({ owner, permlink, status: 'draft' }, { limit: 1 });
        if (isDraftDoc) { delete $set.scheduledOn; delete $set.attempts; delete $set.lastError; }
        // A new time for a scheduled post: the daily publish limit at that time,
        // without the post itself. The same time again is no new publish.
        if ($set.scheduledOn) {
            const current = await db.collection(COLLECTION).findOne(
                { owner, permlink, status: 'scheduled' },
                { projection: { scheduledOn: 1, embedPermlink: 1, audioPermlink: 1 } },
            ).catch(() => null); // fail open, like the limit check itself
            const moved = current && (!current.scheduledOn || current.scheduledOn.getTime() !== $set.scheduledOn.getTime());
            if (moved) {
                const embedPermlink = 'embedPermlink' in $set ? $set.embedPermlink : current.embedPermlink;
                const refusal = await publishLimitRefusal(owner, { permlink, embedPermlink, audioPermlink: current.audioPermlink }, $set.scheduledOn.getTime());
                if (refusal) return res.status(429).json(refusal);
            }
        }
        const result = await db.collection(COLLECTION).findOneAndUpdate(
            { owner, permlink, status: { $in: EDITABLE } },
            { $set },
            { returnDocument: 'after' },
        );
        const saved = result && (result.value || result);
        if (!saved) {
            // Either the doc doesn't exist or it's already past the editable state.
            return res.status(404).json({ error: 'No editable scheduled post found (must be in status=scheduled)' });
        }
        return res.json({ success: true, id: saved._id, scheduledOn: saved.scheduledOn });
    } catch (err) {
        console.error('[scheduledPosts] /update error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

/* ─── POST /scheduled-posts/publish ───────────────────────────────────── */
// A draft goes out: it becomes a scheduled post due at `scheduledOn`, which may
// be the current time (then the cron publishes it on its next run, within
// SCHEDULED_POSTS_INTERVAL_MIN) or up to 90 days ahead.
router.post('/publish', validateApiKey, express.json(), async (req, res) => {
    try {
        const { owner, permlink, scheduledOn } = req.body || {};
        if (!owner || !permlink || typeof owner !== 'string' || typeof permlink !== 'string') {
            return res.status(422).json({ error: 'owner and permlink required' });
        }
        const ms = Date.parse(scheduledOn);
        if (!Number.isFinite(ms)) return res.status(422).json({ error: 'scheduledOn must be a valid ISO-8601 date' });
        // "Now" may be a little behind our clock; a time in the future is a schedule.
        const lead = ms - Date.now();
        if (lead < -SIGNATURE_TIMESTAMP_TOLERANCE_MS || lead > MAX_LEAD_MS) {
            return res.status(422).json({ error: 'scheduledOn must be now or within 90 days' });
        }
        if (lead > 0 && lead < MIN_LEAD_MS) {
            return res.status(422).json({ error: 'scheduledOn must be now or at least 5 minutes from now' });
        }

        const signedOn = asText(scheduledOn);
        if (!await signedByOwner(req, res, 'publish', owner,
            (timestamp) => buildPublishMessage({ owner, permlink, scheduledOn: signedOn, timestamp }))) return undefined;

        let granted;
        try {
            granted = await hasThreespeakPostingAuthority(owner);
        } catch (err) {
            console.error('[scheduledPosts] posting-auth check error:', err.message || err);
            return res.status(502).json({ error: 'Could not verify posting authority' });
        }
        if (!granted) {
            return res.status(403).json({ error: 'owner has not granted @threespeak posting authority' });
        }

        const db = await getDb();
        const now = new Date();
        const due = new Date(Math.max(ms, now.getTime()));
        // The daily publish limit at the time it goes out.
        const draft = await db.collection(COLLECTION).findOne(
            { owner, permlink, status: 'draft' },
            { projection: { embedPermlink: 1, audioPermlink: 1 } },
        ).catch(() => null); // fail open, like the limit check itself
        if (draft) {
            const refusal = await publishLimitRefusal(owner, { permlink, embedPermlink: draft.embedPermlink, audioPermlink: draft.audioPermlink }, due.getTime());
            if (refusal) return res.status(429).json(refusal);
        }
        const result = await db.collection(COLLECTION).findOneAndUpdate(
            { owner, permlink, status: 'draft' },
            { $set: { status: 'scheduled', scheduledOn: due, attempts: 0, lastError: null, updatedAt: now } },
            { returnDocument: 'after' },
        );
        const saved = result && (result.value || result);
        if (!saved) return res.status(404).json({ error: 'No draft found' });
        return res.json({ success: true, id: saved._id, status: saved.status, scheduledOn: saved.scheduledOn });
    } catch (err) {
        console.error('[scheduledPosts] /publish error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

/* ─── POST /scheduled-posts/cancel ────────────────────────────────────── */
router.post('/cancel', validateApiKey, express.json(), async (req, res) => {
    try {
        const { owner, permlink } = req.body || {};
        if (!owner || !permlink || typeof owner !== 'string' || typeof permlink !== 'string') {
            return res.status(422).json({ error: 'owner and permlink required' });
        }

        if (!await signedByOwner(req, res, 'cancel', owner,
            (timestamp) => buildCancelMessage({ owner, permlink, timestamp }))) return undefined;

        // And the on-chain @threespeak grant, as for /create.
        let granted;
        try {
            granted = await hasThreespeakPostingAuthority(owner);
        } catch (err) {
            console.error('[scheduledPosts] posting-auth check error:', err.message || err);
            return res.status(502).json({ error: 'Could not verify posting authority' });
        }
        if (!granted) {
            return res.status(403).json({ error: 'owner has not granted @threespeak posting authority' });
        }

        const db = await getDb();
        const result = await db.collection(COLLECTION).findOneAndUpdate(
            { owner, permlink, status: { $in: ['scheduled', 'failed', 'draft'] } },
            { $set: { status: 'cancelled', updatedAt: new Date() } },
            { returnDocument: 'after' },
        );
        const saved = result && (result.value || result);
        if (!saved) return res.status(404).json({ error: 'No cancellable scheduled post found' });
        return res.json({ success: true, id: saved._id, status: saved.status });
    } catch (err) {
        console.error('[scheduledPosts] /cancel error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = router;
