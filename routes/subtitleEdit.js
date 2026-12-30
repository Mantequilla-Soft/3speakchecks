/**
 * A video's author correcting the automatic captions of their own video.
 *
 * The captions are SRT files on IPFS, one per language, listed in the
 * `subtitles` collection as { author, permlink, subtitles: { <lang>: <cid> } }.
 * The pipeline that generates them runs elsewhere; this route only REPLACES the
 * file for one language that already exists, or (the author only, e.g. the
 * captions the shorts editor made for a Short it just published) adds a language
 * the video has no captions in yet:
 *
 *   1. the author proves it is them (signature, see below),
 *   2. the SRT is rebuilt here from the submitted lines, so what is stored is
 *      always clean SRT and never bytes the browser chose,
 *   3. it is added to the IPFS node next door WITH a pin, so garbage collection
 *      can never take an author's edit away (unpinned files are how captions
 *      went missing before),
 *   4. `subtitles.<lang>` points at the new file, and `subtitle_edits.<lang>`
 *      records who, when, who signed, and every file it replaced, so an edit can
 *      be undone and the generator can tell an author's version from its own.
 *
 * 🚨 The generator must not overwrite a language listed in `subtitle_edits`.
 *
 * `burnedIn: true` (only read when the request ADDS the language): the words are
 * already in the picture (the editor's "Show in the video"). Kept as
 * `subtitle_edits.<lang>.burnedIn`, so readers can list the track for the
 * transcript and search without switching CC on by default over the same words.
 *
 * `source: true` (the uploader's subtitle editor): the author wrote this track
 * themselves, in this language, and the generator translates every other language
 * FROM it instead of from its own transcript. Kept on the row as
 * `subtitle_source: { lang, cid, at, by }`, and the language's record gets
 * `source: true`. A later edit of that language (the transcript editor) keeps
 * `subtitle_source.cid` current, so the translations follow the author's text.
 * `embedPermlink`, sent with it: the early upload gives the encoded file its own
 * permlink, and the generator works on THAT row (mirroring to the Hive post's
 * row). It must be the author's own upload, not linked to another post; the
 * track is written there too and the Hive row is marked as its alias, as the
 * generator's own mirror does. A video the generator has already been through
 * (its row has processing_seconds) is put back on its queue for the translations.
 *
 * Proof of authorship, same shape as the ad preferences (routes/advertise.js):
 * a signature over a message WE build from the request, accepted from the
 * author's own posting key or from a posting-authority delegate we sign with
 * (@threespeak, for HiveSigner / Butter Auth sessions that hold no key in the
 * browser). The SHA-256 of the rebuilt SRT is in the message, so a signature
 * made for one text cannot be replayed to store another.
 */
const express = require('express');
const crypto = require('crypto');
const { getDb } = require('../utils/db');
const { verifyHiveAuthority } = require('../utils/hiveAuth');
const { asText } = require('../utils/input');
const { SIGNATURE_TIMESTAMP_TOLERANCE_MS, AD_SIGNING_DELEGATES } = require('../utils/config');

const router = express.Router();

const LOCAL_IPFS_API = (process.env.IPFS_API_URL || 'http://127.0.0.1:5001').replace(/\/$/, '');

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[a-z0-9-]{1,255}$/;
const LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;
const MAX_CUES = 6000;
const MAX_LINE_CHARS = 500;
const MAX_SRT_BYTES = 1024 * 1024;
const MAX_SECONDS = 24 * 3600;
const HISTORY_KEEP = 20;
// Languages an author may add to one video by hand (the generator adds its own)
const MAX_LANGUAGES = 30;

// Must match captionEditMessage() in the frontend (src/lib/captionEdit.js) and
// the signer in server/index.cjs exactly.
const editMessage = (author, permlink, lang, srtSha256, timestamp) =>
  ['3speak-captions', 'edit', author, permlink, lang, srtSha256, String(timestamp)].join('|');

// ── SRT, byte-for-byte the same as the frontend builds it ──────────────────
const pad = (n, w = 2) => String(n).padStart(w, '0');
function srtTime(seconds) {
  const ms = Math.max(0, Math.round(Number(seconds) * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}
// Plain text only: no HTML (the player renders cue text), no control characters,
// at most two lines per cue, trimmed.
function cleanText(text) {
  return String(text)
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2)
    .join('\n')
    .slice(0, MAX_LINE_CHARS);
}
function cuesToSrt(cues) {
  // Every block ends with a blank line, the last one too: the generator's exact
  // layout, so saving unchanged captions yields the same file (same CID).
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n\n`).join('');
}

function validCues(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_CUES) return null;
  const out = [];
  for (const c of raw) {
    if (!c || typeof c !== 'object') return null;
    const start = Number(c.start);
    const end = Number(c.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (start < 0 || end < start || end > MAX_SECONDS) return null;
    const text = cleanText(asText(c.text));
    if (!text) continue; // an emptied line is a deleted line
    out.push({ start, end, text });
  }
  return out.length ? out : null;
}

async function ipfsAddPinned(text) {
  const form = new FormData();
  form.append('file', new Blob([text], { type: 'text/plain' }), 'captions.srt');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(`${LOCAL_IPFS_API}/api/v0/add?pin=true&cid-version=0`, {
      method: 'POST', body: form, signal: controller.signal,
    });
    if (!r.ok) throw new Error(`ipfs add ${r.status}`);
    const data = await r.json();
    if (!data || !data.Hash) throw new Error('ipfs add returned no hash');
    return data.Hash;
  } finally {
    clearTimeout(timer);
  }
}

// What a later edit keeps of the language's earlier record
const pickKept = (rec) => ({
  ...(rec && rec.created ? { created: true } : {}),
  ...(rec && rec.burnedIn ? { burnedIn: true } : {}),
  ...(rec && rec.source ? { source: true } : {}),
});

// What the route reads of a row
const ROW_FIELDS = {
  subtitles: 1, subtitle_edits: 1, subtitle_source: 1, is_alias: 1, embed_permlink: 1, processing_seconds: 1,
};

// Asking the generator to translate again is a whole pass over the video's
// languages: a few times a day per video is plenty for fixing typos.
const recentRequeues = new Map();
const REQUEUES_PER_DAY = 6;
function mayRequeue(key) {
  const now = Date.now();
  const list = (recentRequeues.get(key) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);
  if (list.length >= REQUEUES_PER_DAY) return false;
  list.push(now);
  recentRequeues.set(key, list);
  return true;
}

/**
 * The generator's row for a video: the embed permlink's row when the video went
 * through the early upload (the Hive post's row is then its alias), else its own.
 */
function generatorKey(permlink, doc, embedPermlink) {
  return embedPermlink || (doc && doc.embed_permlink) || permlink;
}

/**
 * Puts a video the generator has already been through back on its queue, so it
 * translates the author's new source text. A video it has not been through yet
 * needs nothing: its first pass reads the source. Never fails the save.
 */
async function queueTranslation(db, author, key, generatorRow) {
  try {
    if (!generatorRow || generatorRow.processing_seconds == null) return false;
    if (!mayRequeue(`${author}/${key}`)) return false;
    // One entry per video however many edits come before it is picked up
    await db.collection('subtitles-priority').updateOne(
      { author, permlink: key },
      { $setOnInsert: { author, permlink: key, requested_at: new Date(), reason: 'author-subtitles' } },
      { upsert: true },
    );
    return true;
  } catch (err) {
    console.error('[subtitle-edit] queue', author, key, err.message);
    return false;
  }
}

/**
 * The author's source track also on their upload's own row (the generator's),
 * with the history of whatever that row had in the language before.
 */
async function writeToUpload(col, { author, embedPermlink, hivePermlink, lang, cid, base, burnedIn, source, now }) {
  const prev = await col.findOne({ author, permlink: embedPermlink }, { projection: ROW_FIELDS });
  const prevCid = prev && prev.subtitles && prev.subtitles[lang];
  const prevRec = prev && prev.subtitle_edits && prev.subtitle_edits[lang];
  const oldHistory = (prevRec && prevRec.history) || [];
  const history = prevCid && prevCid !== cid
    ? [{ cid: prevCid, replacedAt: now }].concat(oldHistory).slice(0, HISTORY_KEEP)
    : oldHistory;
  const oldSource = prev && prev.subtitle_source && prev.subtitle_source.lang;
  await col.updateOne(
    { author, permlink: embedPermlink },
    {
      $set: {
        [`subtitles.${lang}`]: cid,
        [`subtitle_edits.${lang}`]: {
          ...base, ...pickKept(prevRec), ...(prevCid ? {} : { created: true }),
          // Burnt into the picture on the post's row: CC stays off here too
          ...(burnedIn ? { burnedIn: true } : {}),
          source: true, history,
        },
        subtitle_source: source,
      },
      ...(oldSource && oldSource !== lang ? { $unset: { [`subtitle_edits.${oldSource}.source`]: '' } } : {}),
      $setOnInsert: { isEmbed: true, isAudio: false, created_at: now },
    },
    { upsert: true },
  );
  // The Hive post's row is the upload's alias, as the generator's mirror marks it
  await col.updateOne(
    { author, permlink: hivePermlink },
    { $set: { is_alias: true, embed_permlink: embedPermlink } },
  );
  return prev;
}

// A small per-author brake: a save is a pin and a database write.
const recentSaves = new Map();
function tooMany(author) {
  const now = Date.now();
  const list = (recentSaves.get(author) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (list.length >= 60) return true;
  list.push(now);
  recentSaves.set(author, list);
  return false;
}

// POST /subtitles/edit: { author, permlink, lang, cues: [{start,end,text}], signature, timestamp,
//   burnedIn?, source?, embedPermlink? }
router.post('/subtitles/edit', express.json({ limit: '2mb' }), async (req, res) => {
  const b = req.body || {};
  const author = asText(b.author).toLowerCase();
  const permlink = asText(b.permlink);
  const lang = asText(b.lang).toLowerCase();
  if (!ACCOUNT_RE.test(author) || !PERMLINK_RE.test(permlink) || !LANG_RE.test(lang)) {
    return res.status(400).json({ success: false, error: 'invalid author, permlink or language' });
  }
  const asSource = b.source === true;
  let embedPermlink = null;
  if (asSource && b.embedPermlink != null && b.embedPermlink !== '') {
    const e = asText(b.embedPermlink);
    if (!PERMLINK_RE.test(e)) return res.status(400).json({ success: false, error: 'invalid upload' });
    if (e !== permlink) embedPermlink = e;
  }

  const cues = validCues(b.cues);
  if (!cues) return res.status(400).json({ success: false, error: 'invalid captions' });
  const srt = cuesToSrt(cues);
  if (Buffer.byteLength(srt, 'utf8') > MAX_SRT_BYTES) {
    return res.status(413).json({ success: false, error: 'captions too large' });
  }
  const srtSha256 = crypto.createHash('sha256').update(srt, 'utf8').digest('hex');

  const signature = typeof b.signature === 'string' ? b.signature.slice(0, 200) : '';
  const timestamp = parseInt(b.timestamp, 10);
  if (!signature || !Number.isFinite(timestamp)) {
    return res.status(401).json({
      success: false,
      error: 'Signature required',
      expected_message: editMessage(author, permlink, lang, srtSha256, '<ms>'),
    });
  }
  if (Math.abs(Date.now() - timestamp) > SIGNATURE_TIMESTAMP_TOLERANCE_MS) {
    return res.status(401).json({ success: false, error: 'timestamp out of tolerance' });
  }

  let verdict = { ok: false, signer: null };
  try {
    verdict = await verifyHiveAuthority({
      message: editMessage(author, permlink, lang, srtSha256, timestamp),
      signature,
      username: author,
      allowedDelegates: AD_SIGNING_DELEGATES,
    });
  } catch (err) {
    if (err && err.code === 'HIVE_ACCOUNT_NOT_FOUND') {
      return res.status(404).json({ success: false, error: 'Hive account not found' });
    }
  }
  // Same answer for a wrong text, a wrong key and a wrong account: the message
  // includes the content hash, so "the text changed after signing" lands here too.
  if (!verdict.ok) return res.status(401).json({ success: false, error: 'Invalid signature' });

  if (tooMany(author)) return res.status(429).json({ success: false, error: 'too many edits, try again later' });

  try {
    const db = getDb();
    const col = db.collection('subtitles');
    if (embedPermlink) {
      // The author's own upload, not linked to a post yet or linked to this one
      const ev = await db.collection('embed-video').findOne(
        { owner: author, permlink: embedPermlink },
        { projection: { hive_permlink: 1 } },
      );
      if (!ev || (ev.hive_permlink && ev.hive_permlink !== permlink)) {
        return res.status(404).json({ success: false, error: 'upload not found' });
      }
    }
    const doc = await col.findOne({ author, permlink }, { projection: ROW_FIELDS });
    const previous = doc && doc.subtitles && doc.subtitles[lang];
    const oldSource = doc && doc.subtitle_source && doc.subtitle_source.lang;
    // Saved as the source, or an edit of the language that already is the source
    const isSource = asSource || oldSource === lang;
    const now = new Date();
    const base = { by: author, signedBy: verdict.signer, at: now, lines: cues.length };
    const sourceSet = (cid) => (isSource ? { subtitle_source: { lang, cid, at: now, by: author } } : {});
    // A new source language: the old one is an ordinary author track again
    const unsetOld = asSource && oldSource && oldSource !== lang
      ? { $unset: { [`subtitle_edits.${oldSource}.source`]: '' } } : {};
    // Words burnt into the picture: read when the language is added, kept after
    const prevEdit = doc && doc.subtitle_edits && doc.subtitle_edits[lang];
    const burnedIn = previous ? !!(prevEdit && prevEdit.burnedIn) : b.burnedIn === true;

    let cid;
    let answer;
    // A language the video has no captions in yet: the signature above proved the
    // author (or @threespeak for them), and the row is keyed by that author, so
    // only they can add one, and only to their own videos.
    if (!previous) {
      const langs = Object.keys((doc && doc.subtitles) || {});
      if (langs.length >= MAX_LANGUAGES) return res.status(409).json({ success: false, error: 'too many languages' });
      cid = await ipfsAddPinned(srt);
      const set = {
        [`subtitles.${lang}`]: cid,
        [`subtitle_edits.${lang}`]: {
          ...base,
          created: true,
          ...(burnedIn ? { burnedIn: true } : {}),
          ...(isSource ? { source: true } : {}),
          history: [],
        },
        ...sourceSet(cid),
      };
      // A video without any captions has no row yet: made here (upsert). One
      // with other languages must still lack this one, or someone added it meanwhile.
      const r = doc
        ? await col.updateOne({ author, permlink, [`subtitles.${lang}`]: { $exists: false } }, { $set: set, ...unsetOld })
        : await col.updateOne({ author, permlink }, { $set: set }, { upsert: true });
      if (!r.matchedCount && !r.upsertedCount) {
        return res.status(409).json({ success: false, error: 'The captions were changed meanwhile. Reload and try again.' });
      }
      answer = { success: true, cid, created: true };
    } else {
      cid = await ipfsAddPinned(srt);
      const prevRec = doc.subtitle_edits && doc.subtitle_edits[lang];
      if (cid === previous) {
        if (!asSource) return res.json({ success: true, cid, unchanged: true });
        // The same text sent as the source (a retry whose answer was lost, say):
        // nothing to replace, but it is the source from now on.
        await col.updateOne(
          { author, permlink },
          { $set: { [`subtitle_edits.${lang}.source`]: true, ...sourceSet(cid) }, ...unsetOld },
        );
        answer = { success: true, cid, unchanged: true };
      } else {
        const history = [{ cid: previous, replacedAt: now }]
          .concat((prevRec && prevRec.history) || [])
          .slice(0, HISTORY_KEEP);
        const r = await col.updateOne(
          { author, permlink, [`subtitles.${lang}`]: previous }, // nobody replaced it meanwhile
          {
            $set: {
              [`subtitles.${lang}`]: cid,
              [`subtitle_edits.${lang}`]: {
                // "@threespeak on their behalf" and "the author's own key" are
                // different facts; keep which one it was.
                ...base,
                // An author-added language stays marked as such (burnt in or not)
                ...pickKept(prevRec),
                ...(isSource ? { source: true } : {}),
                history,
              },
              ...sourceSet(cid),
            },
            ...unsetOld,
          },
        );
        if (!r.matchedCount) {
          return res.status(409).json({ success: false, error: 'The captions were changed meanwhile. Reload and try again.' });
        }
        answer = { success: true, cid };
      }
    }

    if (isSource) {
      // The upload's own row: the one sent from the uploader, or the one this
      // post's row is the alias of (a later edit on the watch page). Embedded
      // players read that row, and it is the generator's.
      const upload = embedPermlink
        || (doc && doc.is_alias && PERMLINK_RE.test(asText(doc.embed_permlink)) ? doc.embed_permlink : null);
      const key = generatorKey(permlink, doc, upload);
      let generatorRow = key === permlink ? doc : null;
      if (upload) {
        generatorRow = await writeToUpload(col, {
          author, embedPermlink: upload, hivePermlink: permlink, lang, cid, base, burnedIn,
          source: { lang, cid, at: now, by: author }, now,
        });
      } else if (key !== permlink) {
        generatorRow = await col.findOne({ author, permlink: key }, { projection: { processing_seconds: 1 } });
      }
      if (await queueTranslation(db, author, key, generatorRow)) answer.translating = true;
    }
    return res.json(answer);
  } catch (err) {
    console.error('[subtitle-edit]', author, permlink, lang, err.message);
    return res.status(502).json({ success: false, error: 'could not save the captions' });
  }
});

module.exports = router;
module.exports._test = { cuesToSrt, cleanText, validCues, editMessage, srtTime, generatorKey, recentRequeues };
