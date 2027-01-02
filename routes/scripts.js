/**
 * /scripts: plan a video from idea to upload (services/scripts.js; the site's
 * /scripts pages), and /script-plan, the posting rhythm of the site's /plan
 * calendar. Every route needs the site's day-long session vouch
 * (X-Points-User / -Signature / -Timestamp): a Hive account's, or a warm-up
 * account's `~handle` (utils/claimedUser.js provenUser, which asks
 * utils/pointsAuth.js resolvePointsUser first); without it: 401 { message, code: 'session' }.
 *
 *   GET    /scripts                              { mine: [Summary], shared: [Summary] }
 *   POST   /scripts { title, kind?, stage?, idea?, planDate?, planTime? }   201 Project
 *   GET    /scripts/:id                          Project
 *   PATCH  /scripts/:id { title?, stage?, kind?, color?, planDate?, planTime?, idea?, video? }   Project
 *   PUT    /scripts/:id/script { rev, format, wpm, blocks }       { rev, updatedAt, updatedBy }
 *   PUT    /scripts/:id/shots  { rev, items }                     (same)
 *   PUT    /scripts/:id/frames { rev, items }                     (same)
 *   PUT    /scripts/:id/mood   { rev, items }                     (same)
 *   DELETE /scripts/:id                          { ok }  (owner)
 *   POST   /scripts/:id/ping { part }            Revs, and "who is here"
 *   GET    /scripts/:id/versions                 [Version]
 *   GET    /scripts/:id/versions/:vid            Version + script
 *   POST   /scripts/:id/versions { label }       201 Version
 *   PUT    /scripts/:id/collaborators { user, role }   { collaborators }  (owner)
 *   DELETE /scripts/:id/collaborators/:user      { collaborators }  (owner, or leaving)
 *   GET    /scripts/:id/comments                 [Comment]
 *   POST   /scripts/:id/comments { target, text }      201 Comment
 *   PATCH  /scripts/:id/comments/:cid { resolved }     Comment
 *   DELETE /scripts/:id/comments/:cid            { ok }
 *   GET    /script-plan                          { plan }
 *   PUT    /script-plan { cadence, period?, weekStart }    { plan }
 *
 * planDate is '' or 'YYYY-MM-DD', planTime '' or 'HH:MM' (a time needs a date;
 * planDate '' clears both). Plan = { cadence: { video, short, audio, live }
 * (posts per period), period: { video, ... } ('week', 0 to 21, or 'month', 0
 * to 60; 'week' when left out), weekStart (1 Monday, 0 Sunday), updatedAt },
 * the defaults (all 0, every kind a week, Monday, null) until the account saves one. The rhythm is not
 * under /scripts/: /scripts/plan would be read as a project id.
 *
 * Errors: { message, code } with code session 401, not_found 404 (also for a
 * project the caller has no access to), forbidden 403, invalid 400 (+ field),
 * stale 409 (+ current), limit 409 (+ limit), too_many 429.
 * Limits per account: 120 writes a minute, 30 new projects an hour, 60 comments
 * in 10 minutes. The four PUTs take bodies up to 1 MB (utils/jsonBody.js leaves
 * them to this router's parser).
 */
const express = require('express');
const { getDb } = require('../utils/db');
const { provenUser } = require('../utils/claimedUser');
const scripts = require('../services/scripts');

const router = express.Router();
const bigJson = express.json({ limit: '1mb' });

// The site sends a warm-up account as its `~handle` (its lib/scriptsApi.js), with
// that account's own session vouch; the points routes take Hive accounts only.
async function session(req, res, next) {
    const user = await provenUser(req).catch(() => null);
    if (!user) return res.status(401).json({ message: 'Sign in again to use Scripts.', code: 'session' });
    req.scriptsUser = user;
    return next();
}

// Per account, in this process: a sliding window of hit times.
const windows = [];
function perUser(max, windowMs) {
    const hits = new Map();
    windows.push(hits);
    return (req, res, next) => {
        const now = Date.now();
        const key = req.scriptsUser;
        const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
        if (recent.length >= max) {
            hits.set(key, recent);
            return res.status(429).json({ message: 'Too many changes at once. Try again in a moment.', code: 'too_many' });
        }
        recent.push(now);
        if (hits.size > 20000) hits.clear();
        hits.set(key, recent);
        return next();
    };
}
const writes = perUser(120, 60 * 1000);
const creates = perUser(30, 60 * 60 * 1000);
const commentLimit = perUser(60, 10 * 60 * 1000);

/** Runs `fn(db, user, req)` and answers with its result, or the error's status. */
const handle = (fn, status = 200) => async (req, res) => {
    try {
        const out = await fn(getDb(), req.scriptsUser, req);
        return res.status(status).json(out);
    } catch (err) {
        if (err instanceof scripts.ScriptError) return res.status(err.status).json({ message: err.message, code: err.code, ...err.extra });
        console.error(`${req.method} /scripts error:`, err && err.message);
        return res.status(500).json({ message: 'internal', code: 'internal' });
    }
};

router.get('/scripts', session, handle((db, user) => scripts.listProjects(db, user)));
router.post('/scripts', session, writes, creates, handle((db, user, req) => scripts.createProject(db, user, req.body), 201));
router.get('/scripts/:id', session, handle((db, user, req) => scripts.getProject(db, req.params.id, user)));
router.patch('/scripts/:id', session, writes, handle((db, user, req) => scripts.patchProject(db, req.params.id, user, req.body)));
for (const part of scripts.PARTS) {
    router.put(`/scripts/:id/${part}`, bigJson, session, writes, handle((db, user, req) => scripts.savePart(db, req.params.id, user, part, req.body)));
}
router.delete('/scripts/:id', session, writes, handle((db, user, req) => scripts.deleteProject(db, req.params.id, user)));
router.post('/scripts/:id/ping', session, writes, handle((db, user, req) => scripts.ping(db, req.params.id, user, req.body && req.body.part)));
router.get('/scripts/:id/versions', session, handle((db, user, req) => scripts.listVersions(db, req.params.id, user)));
router.get('/scripts/:id/versions/:vid', session, handle((db, user, req) => scripts.getVersion(db, req.params.id, user, req.params.vid)));
router.post('/scripts/:id/versions', session, writes, handle((db, user, req) => scripts.saveVersion(db, req.params.id, user, req.body), 201));
router.put('/scripts/:id/collaborators', session, writes, handle((db, user, req) => scripts.setCollaborator(db, req.params.id, user, req.body)));
router.delete('/scripts/:id/collaborators/:user', session, writes, handle((db, user, req) => scripts.removeCollaborator(db, req.params.id, user, req.params.user)));
router.get('/scripts/:id/comments', session, handle((db, user, req) => scripts.listComments(db, req.params.id, user)));
router.post('/scripts/:id/comments', session, writes, commentLimit, handle((db, user, req) => scripts.addComment(db, req.params.id, user, req.body), 201));
router.patch('/scripts/:id/comments/:cid', session, writes, handle((db, user, req) => scripts.resolveComment(db, req.params.id, user, req.params.cid, req.body)));
router.delete('/scripts/:id/comments/:cid', session, writes, handle((db, user, req) => scripts.deleteComment(db, req.params.id, user, req.params.cid)));
router.get('/script-plan', session, handle((db, user) => scripts.getPlan(db, user)));
router.put('/script-plan', session, writes, handle((db, user, req) => scripts.savePlan(db, user, req.body)));

router._test = { reset() { for (const w of windows) w.clear(); } };

module.exports = router;
