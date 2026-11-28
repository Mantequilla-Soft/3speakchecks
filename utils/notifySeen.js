/**
 * "Seen until" per section of the notification bell, kept on the server so a
 * second device does not show the same items as new again.
 *
 * One row per account in `notify-seen`:
 *
 *   { _id: <user>, sections: { stories, podcasts, checker, points }: Date, updatedAt }
 *
 * Each cursor only ever moves forward ($max per field, in one update) and never
 * past now, so an older time from a second device cannot un-read anything and a
 * wrong clock cannot hide tomorrow's items. Saved and read through routes/notify.js
 * with the session vouch.
 *
 * Privacy: these four dates are ALL that is stored. Never which story, episode or
 * notification was opened (the per-story ring in the Stories row stays in the
 * browser). GDPR: OWNED by the user, scope 'social' (utils/gdprAdmin.js).
 */
const { getDb } = require('./db');
const { NOTIFY_SEEN_COLLECTION } = require('./config');

const SECTIONS = ['stories', 'podcasts', 'checker', 'points'];

const col = () => getDb().collection(NOTIFY_SEEN_COLLECTION);

const toIso = (d) => (d instanceof Date && Number.isFinite(d.getTime()) ? d.toISOString() : null);

function shape(doc) {
  const s = (doc && doc.sections) || {};
  return Object.fromEntries(SECTIONS.map((name) => [name, toIso(s[name])]));
}

/**
 * Check a client's { name: iso } map. Returns { dates: { name: Date } } or
 * { error, ... } for a 400. A null value leaves that section as it is.
 */
function parseSections(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'sections must be an object' };
  const names = Object.keys(input);
  const unknown = names.filter((n) => !SECTIONS.includes(n));
  if (unknown.length) return { error: 'unknown section', unknown, allowed: SECTIONS };
  const dates = {};
  const bad = [];
  for (const name of names) {
    const v = input[name];
    if (v === null) continue;
    const t = typeof v === 'string' && v.length <= 40 ? Date.parse(v) : (typeof v === 'number' ? v : NaN);
    if (!Number.isFinite(t) || t <= 0) { bad.push(name); continue; }
    dates[name] = new Date(Math.min(t, now));
  }
  if (bad.length) return { error: 'invalid date', sections: bad };
  return { dates };
}

/** The four cursors of an account, ISO or null each. */
async function getSeen(user) {
  return shape(await col().findOne({ _id: user }, { projection: { sections: 1 } }));
}

/** Move the given cursors forward (never back), then return all four. */
async function markSeen(user, dates) {
  const max = {};
  for (const [name, d] of Object.entries(dates || {})) if (SECTIONS.includes(name)) max[`sections.${name}`] = d;
  if (Object.keys(max).length) {
    await col().updateOne(
      { _id: user },
      { $max: max, $set: { updatedAt: new Date() } },
      { upsert: true },
    );
  }
  return getSeen(user);
}

module.exports = { SECTIONS, parseSections, getSeen, markSeen };
