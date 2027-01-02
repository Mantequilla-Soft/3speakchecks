/**
 * Scripts: plan a video from idea to upload (the site's /scripts pages).
 *
 * One project per video idea, owned by one Hive account and shared with up to ten
 * collaborators (view, comment or edit). A project holds five parts:
 *
 *   idea    hook, notes, title ideas (one picked), tags, reference links, a score
 *   script  blocks (hook, intro, section, cta, outro, note), each with its words
 *           (`text`) and, in the two-column format, what is on screen (`visual`)
 *   shots   the shot list (size, angle, movement, lens, location, notes, done)
 *   frames  the storyboard (an image on our image servers, caption, dialogue, seconds)
 *   mood    the mood board: images (ours, or found on Wikimedia Commons, with
 *           their credit and licence), colours and notes, each with an optional note
 *
 * Content plan (the site's /plan calendar): a project planned for a day carries
 * `planDate` ('' or 'YYYY-MM-DD', a real day from 2000-01-01 to 2100-12-31) and
 * `planTime` ('' or 'HH:MM', 24 hours). A time needs a date, and clearing the date
 * clears the time. Both are set on create and patched like the title (below).
 * The posting rhythm of an account (posts a week per kind, the day its week starts)
 * is one row in script_plans, `_id` = the account (getPlan, savePlan).
 *
 * Saving: the idea and the project's title, stage, kind, colour and plan day and
 * time are patched field by field (last write wins, `metaRev` goes up). script,
 * shots, frames and mood are saved whole, each with its own `rev`: a save names the
 * rev it was made from and is refused (409 stale, with the part as stored now) when
 * someone saved in between. The site then offers "Load theirs" or "Keep mine" (a
 * save on the new rev).
 *
 * Versions: a script save stores a snapshot when the newest one is older than
 * 15 minutes; editors can also save a named one. The newest 60 unnamed and 30
 * named snapshots of a project are kept.
 *
 * Presence: `ping` puts the caller in the project's `here` list for 45 seconds
 * and answers the revs, so an open page sees what changed and who else is in.
 *
 * Collections (db threespeak): script_projects, script_versions, script_comments,
 * script_plans. GDPR: utils/gdprAdmin.js lists them under the `scripts` scope.
 */
const { ObjectId } = require('mongodb');

const PROJECTS = 'script_projects';
const VERSIONS = 'script_versions';
const COMMENTS = 'script_comments';
const PLANS = 'script_plans';

const STAGES = ['idea', 'research', 'script', 'ready', 'filming', 'editing', 'published', 'dropped'];
const KINDS = ['video', 'short', 'audio', 'live'];
const COLORS = ['', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink'];
const BLOCK_KINDS = ['hook', 'intro', 'section', 'cta', 'outro', 'note'];
const SHOT_SIZES = ['', 'ews', 'ws', 'fs', 'ms', 'mcu', 'cu', 'ecu', 'insert'];
const SHOT_ANGLES = ['', 'eye', 'high', 'low', 'overhead', 'dutch', 'pov', 'ots'];
const SHOT_MOVES = ['', 'static', 'pan', 'tilt', 'push', 'pull', 'track', 'handheld', 'gimbal', 'drone', 'zoom'];
const ROLES = ['view', 'comment', 'edit'];
const PARTS = ['script', 'shots', 'frames', 'mood'];
const PING_PARTS = ['', 'idea', 'script', 'shots', 'frames', 'mood', 'board'];
const TARGET_KINDS = ['project', 'block', 'shot', 'frame', 'mood'];
const IMAGE_HOSTS = ['images.3speak.tv', 'images.hive.blog', 'files.peakd.com', 'images.ecency.com'];
// The mood board also shows images found on Wikimedia Commons, linked where they are
// (Commons allows it), with their credit, licence and source page.
const MOOD_KINDS = ['image', 'color', 'note'];
const MOOD_PROVIDERS = ['upload', 'commons'];
const MOOD_IMAGE_HOSTS = [...IMAGE_HOSTS, 'upload.wikimedia.org'];
const MOOD_PAGE_HOSTS = ['commons.wikimedia.org'];

const LIMITS = {
    title: 140, note: 10000, hook: 1000, titles: 12, titleText: 140, tags: 12, links: 40, url: 500, linkNote: 300,
    blocks: 400, blockTitle: 140, blockText: 20000, blockVisual: 5000, scriptChars: 300000,
    shots: 600, lens: 40, location: 120, desc: 1000, notes: 1000,
    frames: 400, caption: 1000, dialogue: 2000, image: 500,
    moods: 200, moodNote: 1000, sourceTitle: 200, credit: 200, license: 80, palette: 6, imageSide: 20000,
    collaborators: 10, projects: 500, comments: 2000, comment: 2000, versionLabel: 80,
    keepVersions: 60, keepNamedVersions: 30,
    cadence: 21, cadenceMonth: 60, planFirstDay: '2000-01-01', planLastDay: '2100-12-31',
};
const SNAPSHOT_EVERY_MS = 15 * 60 * 1000;
const HERE_MS = 45 * 1000;
const RANK = { view: 1, comment: 2, edit: 3, owner: 4 };

const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;
const HEX24_RE = /^[0-9a-f]{24}$/i;
const COLOR_RE = /^#[0-9a-f]{6}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

class ScriptError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}
const invalid = (field, message) => new ScriptError(400, 'invalid', message || `${field} is not valid`, { field });
const overLimit = (what, limit) => new ScriptError(409, 'limit', `At most ${limit} ${what}.`, { limit });
const notFound = () => new ScriptError(404, 'not_found', 'No such project.');
const forbidden = () => new ScriptError(403, 'forbidden', 'You cannot do that in this project.');

// ── normalising ─────────────────────────────────────────────────────────

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function text(v, max, field) {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw invalid(field, `${field} must be text`);
    if (v.length > max) throw invalid(field, `${field} is longer than ${max} characters`);
    return v;
}

function oneOf(v, list, field, dflt) {
    if (v === undefined || v === null || v === '') return dflt;
    if (!list.includes(v)) throw invalid(field);
    return v;
}

function list(v, max, what, field) {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw invalid(field, `${field} must be a list`);
    if (v.length > max) throw overLimit(what, max);
    return v;
}

/** Item ids: present, well formed and unique inside their list. */
function itemId(v, seen, field) {
    if (typeof v !== 'string' || !ID_RE.test(v)) throw invalid(`${field}.id`);
    if (seen.has(v)) throw invalid(`${field}.id`, `${field}.id is used twice`);
    seen.add(v);
    return v;
}

const refId = (v, field) => {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v !== 'string' || !ID_RE.test(v)) throw invalid(field);
    return v;
};

function httpUrl(v, field) {
    const s = text(v, LIMITS.url, field).trim();
    let u;
    try { u = new URL(s); } catch (_) { throw invalid(field, `${field} is not a link`); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw invalid(field, `${field} is not a link`);
    return s;
}

function imageUrl(v, field, hosts = IMAGE_HOSTS) {
    const s = text(v, LIMITS.image, field).trim();
    if (!s) return '';
    let u;
    try { u = new URL(s); } catch (_) { throw invalid(field, `${field} is not a link`); }
    if (u.protocol !== 'https:' || !hosts.includes(u.hostname)) throw invalid(field, `${field} must be on one of our image servers`);
    return s;
}

/** An optional link: '' or http(s). `hosts` narrows it to https on those hosts. */
function optionalUrl(v, field, hosts) {
    const s = text(v, LIMITS.url, field).trim();
    if (!s) return '';
    let u;
    try { u = new URL(s); } catch (_) { throw invalid(field, `${field} is not a link`); }
    if (hosts ? (u.protocol !== 'https:' || !hosts.includes(u.hostname)) : (u.protocol !== 'http:' && u.protocol !== 'https:')) throw invalid(field, `${field} is not a link we keep`);
    return s;
}

/** '#rrggbb' (lower case) or '' when empty and allowed. */
function color(v, field, required) {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : v;
    if ((s === undefined || s === null || s === '') && !required) return '';
    if (typeof s !== 'string' || !COLOR_RE.test(s)) throw invalid(field, 'A colour is #rrggbb.');
    return s;
}

function title(v, field = 'title') {
    if (typeof v !== 'string' || !v.trim()) throw invalid(field, 'A title is needed.');
    const s = v.trim();
    if (s.length > LIMITS.title) throw invalid(field, `${field} is longer than ${LIMITS.title} characters`);
    return s;
}

/** The day a project is planned for: '' (not planned) or a real calendar day 'YYYY-MM-DD'. */
function planDate(v, field = 'planDate') {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw invalid(field, 'A date is YYYY-MM-DD.');
    const s = v.trim();
    if (!s) return '';
    const m = DATE_RE.exec(s);
    if (!m) throw invalid(field, 'A date is YYYY-MM-DD.');
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const day = new Date(Date.UTC(y, mo - 1, d));
    // Date.UTC rolls 2027-02-30 over to 2027-03-02: a day that does not exist comes back changed.
    if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) throw invalid(field, 'That day does not exist.');
    if (s < LIMITS.planFirstDay || s > LIMITS.planLastDay) throw invalid(field, 'A date is from 2000-01-01 to 2100-12-31.');
    return s;
}

/** The time of day a project is planned for: '' or 'HH:MM' (24 hours, 00:00 to 23:59). */
function planTime(v, field = 'planTime') {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw invalid(field, 'A time is HH:MM, from 00:00 to 23:59.');
    const s = v.trim();
    if (s && !TIME_RE.test(s)) throw invalid(field, 'A time is HH:MM, from 00:00 to 23:59.');
    return s;
}

const timeNeedsDate = () => invalid('planTime', 'Pick a day before a time.');

const IDEA_FIELDS = {
    note: (v) => text(v, LIMITS.note, 'idea.note'),
    hook: (v) => text(v, LIMITS.hook, 'idea.hook'),
    titles: (v) => {
        const seen = new Set();
        let picked = false;
        return list(v, LIMITS.titles, 'title ideas', 'idea.titles').map((t, i) => {
            const f = `idea.titles[${i}]`;
            if (!isObj(t)) throw invalid(f);
            const one = { id: itemId(t.id, seen, f), text: text(t.text, LIMITS.titleText, `${f}.text`), picked: t.picked === true && !picked };
            if (one.picked) picked = true;
            return one;
        });
    },
    tags: (v) => {
        const out = [];
        list(v, LIMITS.tags, 'tags', 'idea.tags').forEach((t, i) => {
            const s = typeof t === 'string' ? t.trim().toLowerCase().replace(/^#/, '') : t;
            if (typeof s !== 'string' || !TAG_RE.test(s)) throw invalid(`idea.tags[${i}]`, 'A tag is letters, numbers and dashes.');
            if (!out.includes(s)) out.push(s);
        });
        return out;
    },
    links: (v) => {
        const seen = new Set();
        return list(v, LIMITS.links, 'links', 'idea.links').map((l, i) => {
            const f = `idea.links[${i}]`;
            if (!isObj(l)) throw invalid(f);
            return { id: itemId(l.id, seen, f), url: httpUrl(l.url, `${f}.url`), note: text(l.note, LIMITS.linkNote, `${f}.note`) };
        });
    },
    score: (v) => {
        if (v === undefined || v === null) return 0;
        if (!Number.isInteger(v) || v < 0 || v > 5) throw invalid('idea.score', 'The score is 0 to 5.');
        return v;
    },
};
const IDEA_DEFAULT = () => ({ note: '', hook: '', titles: [], tags: [], links: [], score: 0 });

/** A whole idea (create): every field, defaults for the missing ones. */
function normaliseIdea(v) {
    if (v === undefined || v === null) return IDEA_DEFAULT();
    if (!isObj(v)) throw invalid('idea');
    const out = {};
    for (const [k, fn] of Object.entries(IDEA_FIELDS)) out[k] = fn(v[k]);
    return out;
}

/** Only the idea fields sent (PATCH), as `idea.<field>` sets. */
function ideaPatch(v) {
    if (!isObj(v)) throw invalid('idea');
    const set = {};
    for (const [k, fn] of Object.entries(IDEA_FIELDS)) if (Object.prototype.hasOwnProperty.call(v, k)) set[`idea.${k}`] = fn(v[k]);
    return set;
}

const words = (s) => (String(s || '').match(/\S+/g) || []).length;

function normaliseScript(b) {
    const format = oneOf(b.format, ['single', 'av'], 'format', 'single');
    let wpm = 150;
    if (b.wpm !== undefined && b.wpm !== null) {
        if (!Number.isInteger(b.wpm) || b.wpm < 80 || b.wpm > 250) throw invalid('wpm', 'Words a minute is 80 to 250.');
        wpm = b.wpm;
    }
    const seen = new Set();
    let chars = 0;
    const blocks = list(b.blocks, LIMITS.blocks, 'blocks', 'blocks').map((x, i) => {
        const f = `blocks[${i}]`;
        if (!isObj(x)) throw invalid(f);
        const one = {
            id: itemId(x.id, seen, f),
            kind: oneOf(x.kind, BLOCK_KINDS, `${f}.kind`, 'section'),
            title: text(x.title, LIMITS.blockTitle, `${f}.title`),
            text: text(x.text, LIMITS.blockText, `${f}.text`),
            visual: text(x.visual, LIMITS.blockVisual, `${f}.visual`),
        };
        chars += one.title.length + one.text.length + one.visual.length;
        return one;
    });
    if (chars > LIMITS.scriptChars) throw invalid('blocks', `A script holds at most ${LIMITS.scriptChars} characters.`);
    return { value: { format, wpm, blocks }, stats: { 'stats.words': blocks.reduce((n, x) => n + words(x.text), 0), 'stats.blocks': blocks.length } };
}

function normaliseShots(b) {
    const seen = new Set();
    const items = list(b.items, LIMITS.shots, 'shots', 'items').map((x, i) => {
        const f = `items[${i}]`;
        if (!isObj(x)) throw invalid(f);
        return {
            id: itemId(x.id, seen, f),
            blockId: refId(x.blockId, `${f}.blockId`),
            size: oneOf(x.size, SHOT_SIZES, `${f}.size`, ''),
            angle: oneOf(x.angle, SHOT_ANGLES, `${f}.angle`, ''),
            move: oneOf(x.move, SHOT_MOVES, `${f}.move`, ''),
            lens: text(x.lens, LIMITS.lens, `${f}.lens`),
            location: text(x.location, LIMITS.location, `${f}.location`),
            desc: text(x.desc, LIMITS.desc, `${f}.desc`),
            notes: text(x.notes, LIMITS.notes, `${f}.notes`),
            done: x.done === true,
        };
    });
    return { value: { items }, stats: { 'stats.shots': items.length, 'stats.shotsDone': items.filter((s) => s.done).length } };
}

function normaliseFrames(b) {
    const seen = new Set();
    const items = list(b.items, LIMITS.frames, 'frames', 'items').map((x, i) => {
        const f = `items[${i}]`;
        if (!isObj(x)) throw invalid(f);
        let duration = 3;
        if (x.duration !== undefined && x.duration !== null) {
            if (typeof x.duration !== 'number' || !Number.isFinite(x.duration) || x.duration < 0.5 || x.duration > 120) {
                throw invalid(`${f}.duration`, 'A frame lasts 0.5 to 120 seconds.');
            }
            duration = Math.round(x.duration * 10) / 10;
        }
        return {
            id: itemId(x.id, seen, f),
            shotId: refId(x.shotId, `${f}.shotId`),
            blockId: refId(x.blockId, `${f}.blockId`),
            image: imageUrl(x.image, `${f}.image`),
            caption: text(x.caption, LIMITS.caption, `${f}.caption`),
            dialogue: text(x.dialogue, LIMITS.dialogue, `${f}.dialogue`),
            duration,
        };
    });
    const cover = (items.find((x) => x.image) || {}).image || '';
    return { value: { items }, stats: { 'stats.frames': items.length, 'stats.cover': cover } };
}

function imageSide(v, field) {
    if (v === undefined || v === null) return 0;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > LIMITS.imageSide) throw invalid(field);
    return Math.round(v);
}

function moodSource(v, field) {
    if (v === undefined || v === null) v = {};
    if (!isObj(v)) throw invalid(field);
    return {
        provider: oneOf(v.provider, MOOD_PROVIDERS, `${field}.provider`, 'upload'),
        title: text(v.title, LIMITS.sourceTitle, `${field}.title`).trim(),
        credit: text(v.credit, LIMITS.credit, `${field}.credit`).trim(),
        license: text(v.license, LIMITS.license, `${field}.license`).trim(),
        licenseUrl: optionalUrl(v.licenseUrl, `${field}.licenseUrl`),
        page: optionalUrl(v.page, `${field}.page`, MOOD_PAGE_HOSTS),
    };
}

/** The mood board: images, colours and notes in board order. Fields a kind does not use are stored empty. */
function normaliseMood(b) {
    const seen = new Set();
    const items = list(b.items, LIMITS.moods, 'mood board items', 'items').map((x, i) => {
        const f = `items[${i}]`;
        if (!isObj(x)) throw invalid(f);
        const kind = oneOf(x.kind, MOOD_KINDS, `${f}.kind`, '');
        if (!kind) throw invalid(`${f}.kind`);
        const isImage = kind === 'image';
        const image = isImage ? imageUrl(x.image, `${f}.image`, MOOD_IMAGE_HOSTS) : '';
        if (isImage && !image) throw invalid(`${f}.image`, 'An image item needs its image.');
        let palette = [];
        if (isImage && x.palette !== undefined && x.palette !== null) {
            if (!Array.isArray(x.palette) || x.palette.length > LIMITS.palette) throw invalid(`${f}.palette`, `A palette is at most ${LIMITS.palette} colours.`);
            palette = x.palette.map((c, n) => color(c, `${f}.palette[${n}]`, true));
        }
        return {
            id: itemId(x.id, seen, f),
            kind,
            image,
            thumb: isImage ? imageUrl(x.thumb, `${f}.thumb`, MOOD_IMAGE_HOSTS) : '',
            w: isImage ? imageSide(x.w, `${f}.w`) : 0,
            h: isImage ? imageSide(x.h, `${f}.h`) : 0,
            color: kind === 'color' ? color(x.color, `${f}.color`, true) : '',
            palette,
            note: text(x.note, LIMITS.moodNote, `${f}.note`),
            source: isImage ? moodSource(x.source, `${f}.source`) : moodSource(null, `${f}.source`),
        };
    });
    const first = items.find((x) => x.image);
    return { value: { items }, stats: { 'stats.mood': items.length, 'stats.moodCover': first ? (first.thumb || first.image) : '' } };
}

const NORMALISE = { script: normaliseScript, shots: normaliseShots, frames: normaliseFrames, mood: normaliseMood };

const normUser = (v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/^@/, '') : '');

// ── shapes ──────────────────────────────────────────────────────────────

const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);

function partOut(doc, part) {
    const p = (doc && doc[part]) || {};
    const meta = { rev: p.rev || 0, updatedAt: iso(p.updatedAt), updatedBy: p.updatedBy || '' };
    if (part === 'script') return { format: p.format || 'single', wpm: p.wpm || 150, blocks: p.blocks || [], ...meta };
    return { items: p.items || [], ...meta };
}

function roleOf(doc, user) {
    if (doc.owner === user) return 'owner';
    const c = (doc.collaborators || []).find((x) => x.user === user);
    return c ? c.role : null;
}

const collaboratorsOut = (doc) => (doc.collaborators || []).map((c) => ({ user: c.user, role: c.role, addedAt: iso(c.addedAt) }));

// A project made before the content plan has neither field; a time never shows without its day.
const planOf = (doc) => {
    const date = doc.planDate || '';
    return { planDate: date, planTime: date ? doc.planTime || '' : '' };
};

function projectOut(doc, role) {
    return {
        id: String(doc._id),
        owner: doc.owner,
        role,
        title: doc.title,
        stage: doc.stage,
        kind: doc.kind,
        color: doc.color || '',
        ...planOf(doc),
        metaRev: doc.metaRev || 0,
        idea: { ...IDEA_DEFAULT(), ...(doc.idea || {}) },
        script: partOut(doc, 'script'),
        shots: partOut(doc, 'shots'),
        frames: partOut(doc, 'frames'),
        mood: partOut(doc, 'mood'),
        collaborators: collaboratorsOut(doc),
        video: doc.video || null,
        createdAt: iso(doc.createdAt),
        updatedAt: iso(doc.updatedAt),
    };
}

function summaryOut(doc, role, openComments) {
    const s = doc.stats || {};
    return {
        id: String(doc._id),
        owner: doc.owner,
        role,
        title: doc.title,
        stage: doc.stage,
        kind: doc.kind,
        color: doc.color || '',
        ...planOf(doc),
        score: (doc.idea && doc.idea.score) || 0,
        tags: (doc.idea && doc.idea.tags) || [],
        updatedAt: iso(doc.updatedAt),
        createdAt: iso(doc.createdAt),
        words: s.words || 0,
        blocks: s.blocks || 0,
        shots: s.shots || 0,
        shotsDone: s.shotsDone || 0,
        frames: s.frames || 0,
        mood: s.mood || 0,
        cover: s.cover || s.moodCover || '',
        openComments: openComments || 0,
        collaborators: (doc.collaborators || []).map((c) => c.user),
    };
}

function commentOut(c) {
    return {
        id: String(c._id),
        target: c.target,
        author: c.author,
        text: c.text,
        createdAt: iso(c.createdAt),
        resolved: !!c.resolved,
        resolvedBy: c.resolvedBy || '',
        resolvedAt: iso(c.resolvedAt),
    };
}

const versionOut = (v) => ({ id: String(v._id), at: iso(v.at), by: v.by, label: v.label || '', words: v.words || 0 });

// ── storage ─────────────────────────────────────────────────────────────

let indexesEnsured = false;
async function ensureIndexes(db) {
    if (indexesEnsured) return;
    indexesEnsured = true;
    try {
        await db.collection(PROJECTS).createIndex({ owner: 1, updatedAt: -1 });
        await db.collection(PROJECTS).createIndex({ 'collaborators.user': 1, updatedAt: -1 });
        await db.collection(PROJECTS).createIndex({ owner: 1, planDate: 1 });
        await db.collection(VERSIONS).createIndex({ projectId: 1, at: -1 });
        await db.collection(VERSIONS).createIndex({ owner: 1 });
        await db.collection(VERSIONS).createIndex({ by: 1 });
        await db.collection(COMMENTS).createIndex({ projectId: 1, createdAt: 1 });
        await db.collection(COMMENTS).createIndex({ owner: 1 });
        await db.collection(COMMENTS).createIndex({ author: 1 });
    } catch (err) {
        indexesEnsured = false;
        console.error('[scripts] index setup failed:', err && err.message);
    }
}

/** Does this Hive account exist? true / false, or null when no node answered. Tests swap it. */
const accountCache = new Map(); // name -> { exists, at }
const ACCOUNT_TTL_MS = 10 * 60 * 1000;
const defaultAccountExists = async (name) => {
    const hit = accountCache.get(name);
    if (hit && Date.now() - hit.at < ACCOUNT_TTL_MS) return hit.exists;
    // Loaded here: utils/hive.js reads the node list.
    const { hiveRpcCall } = require('../utils/hive');
    const found = await hiveRpcCall('condenser_api.get_accounts', [[name]]).catch(() => null);
    if (!Array.isArray(found)) return null;
    const exists = found.some((a) => a && a.name === name);
    if (accountCache.size > 5000) accountCache.clear();
    accountCache.set(name, { exists, at: Date.now() });
    return exists;
};
let accountExists = defaultAccountExists;

/** The project and the caller's role in it, or 404 (also when they have no access). */
async function access(db, id, user, need = 'view') {
    if (typeof id !== 'string' || !HEX24_RE.test(id)) throw notFound();
    const doc = await db.collection(PROJECTS).findOne({ _id: new ObjectId(id), $or: [{ owner: user }, { 'collaborators.user': user }] });
    const role = doc && roleOf(doc, user);
    if (!role) throw notFound();
    if (RANK[role] < RANK[need]) throw forbidden();
    return { doc, role };
}

async function openCounts(db, ids) {
    if (!ids.length) return new Map();
    const rows = await db.collection(COMMENTS).aggregate([
        { $match: { projectId: { $in: ids }, resolved: false } },
        { $group: { _id: '$projectId', n: { $sum: 1 } } },
    ]).toArray();
    return new Map(rows.map((r) => [String(r._id), r.n]));
}

const SUMMARY_FIELDS = { owner: 1, title: 1, stage: 1, kind: 1, color: 1, planDate: 1, planTime: 1, 'idea.score': 1, 'idea.tags': 1, updatedAt: 1, createdAt: 1, stats: 1, collaborators: 1 };

async function listProjects(db, user) {
    await ensureIndexes(db);
    const c = db.collection(PROJECTS);
    const [mine, shared] = await Promise.all([
        c.find({ owner: user }, { projection: SUMMARY_FIELDS }).sort({ updatedAt: -1 }).limit(LIMITS.projects).toArray(),
        c.find({ 'collaborators.user': user }, { projection: SUMMARY_FIELDS }).sort({ updatedAt: -1 }).limit(LIMITS.projects).toArray(),
    ]);
    const open = await openCounts(db, [...mine, ...shared].map((d) => d._id));
    return {
        mine: mine.map((d) => summaryOut(d, 'owner', open.get(String(d._id)))),
        shared: shared.map((d) => summaryOut(d, roleOf(d, user), open.get(String(d._id)))),
    };
}

async function createProject(db, user, body) {
    await ensureIndexes(db);
    const b = isObj(body) ? body : {};
    const doc = {
        owner: user,
        title: title(b.title),
        stage: oneOf(b.stage, STAGES, 'stage', 'idea'),
        kind: oneOf(b.kind, KINDS, 'kind', 'video'),
        color: '',
        planDate: planDate(b.planDate),
        planTime: planTime(b.planTime),
        metaRev: 0,
        idea: normaliseIdea(b.idea),
        script: { format: 'single', wpm: 150, blocks: [], rev: 0, updatedAt: null, updatedBy: '' },
        shots: { items: [], rev: 0, updatedAt: null, updatedBy: '' },
        frames: { items: [], rev: 0, updatedAt: null, updatedBy: '' },
        mood: { items: [], rev: 0, updatedAt: null, updatedBy: '' },
        collaborators: [],
        here: [],
        video: null,
        stats: { words: 0, blocks: 0, shots: 0, shotsDone: 0, frames: 0, cover: '', mood: 0, moodCover: '' },
    };
    if (doc.planTime && !doc.planDate) throw timeNeedsDate();
    const n = await db.collection(PROJECTS).countDocuments({ owner: user });
    if (n >= LIMITS.projects) throw overLimit('projects', LIMITS.projects);
    const now = new Date();
    doc.createdAt = now;
    doc.updatedAt = now;
    const { insertedId } = await db.collection(PROJECTS).insertOne(doc);
    return projectOut({ ...doc, _id: insertedId }, 'owner');
}

async function getProject(db, id, user) {
    const { doc, role } = await access(db, id, user);
    return projectOut(doc, role);
}

async function patchProject(db, id, user, body) {
    const { doc, role } = await access(db, id, user, 'edit');
    const b = isObj(body) ? body : {};
    const set = {};
    if ('title' in b) set.title = title(b.title);
    if ('stage' in b) set.stage = oneOf(b.stage, STAGES, 'stage', 'idea');
    if ('kind' in b) set.kind = oneOf(b.kind, KINDS, 'kind', 'video');
    if ('color' in b) set.color = oneOf(b.color, COLORS, 'color', '');
    if ('planDate' in b) set.planDate = planDate(b.planDate);
    if ('planTime' in b) set.planTime = planTime(b.planTime);
    if ('planDate' in b || 'planTime' in b) {
        // Moving a project to another day keeps its time; taking it off the plan clears it.
        const date = 'planDate' in set ? set.planDate : doc.planDate || '';
        if (!date) {
            if (set.planTime) throw timeNeedsDate();
            set.planTime = '';
        }
    }
    if ('idea' in b) Object.assign(set, ideaPatch(b.idea));
    if ('video' in b) {
        const v = b.video;
        if (v === null) set.video = null;
        else if (isObj(v) && typeof v.author === 'string' && ACCOUNT_RE.test(v.author) && typeof v.permlink === 'string' && PERMLINK_RE.test(v.permlink)) {
            set.video = { author: v.author, permlink: v.permlink };
        } else throw invalid('video');
    }
    if (!Object.keys(set).length) return projectOut(doc, role);
    set.updatedAt = new Date();
    const next = await db.collection(PROJECTS).findOneAndUpdate(
        { _id: doc._id }, { $set: set, $inc: { metaRev: 1 } }, { returnDocument: 'after' },
    );
    if (!next) throw notFound();
    return projectOut(next, role);
}

async function snapshot(db, doc, user, label, { force = false } = {}) {
    const c = db.collection(VERSIONS);
    if (!force) {
        const newest = await c.find({ projectId: doc._id }, { projection: { at: 1 } }).sort({ at: -1 }).limit(1).next();
        if (newest && Date.now() - newest.at.getTime() < SNAPSHOT_EVERY_MS) return null;
    }
    const s = doc.script || {};
    const blocks = s.blocks || [];
    const v = {
        projectId: doc._id,
        owner: doc.owner,
        at: new Date(),
        by: user,
        label: label || '',
        words: blocks.reduce((n, x) => n + words(x.text), 0),
        script: { format: s.format || 'single', wpm: s.wpm || 150, blocks },
    };
    const { insertedId } = await c.insertOne(v);
    await prune(db, doc._id);
    return versionOut({ ...v, _id: insertedId });
}

async function prune(db, projectId) {
    const c = db.collection(VERSIONS);
    for (const [named, keep] of [[false, LIMITS.keepVersions], [true, LIMITS.keepNamedVersions]]) {
        const q = { projectId, label: named ? { $ne: '' } : '' };
        const old = await c.find(q, { projection: { _id: 1 } }).sort({ at: -1, _id: -1 }).skip(keep).toArray();
        if (old.length) await c.deleteMany({ _id: { $in: old.map((x) => x._id) } });
    }
}

async function savePart(db, id, user, part, body) {
    const { doc } = await access(db, id, user, 'edit');
    const b = isObj(body) ? body : {};
    if (!Number.isInteger(b.rev) || b.rev < 0) throw invalid('rev', 'rev must be the rev you loaded.');
    const { value, stats } = NORMALISE[part](b);
    const now = new Date();
    const stored = { ...value, rev: b.rev + 1, updatedAt: now, updatedBy: user };
    // A project made before a part existed has no field for it: rev 0 matches that too.
    const res = await db.collection(PROJECTS).updateOne(
        { _id: doc._id, [`${part}.rev`]: b.rev === 0 ? { $in: [0, null] } : b.rev },
        { $set: { [part]: stored, ...stats, updatedAt: now } },
    );
    if (!res.matchedCount) {
        const fresh = await db.collection(PROJECTS).findOne({ _id: doc._id });
        if (!fresh || !roleOf(fresh, user)) throw notFound();
        throw new ScriptError(409, 'stale', `${fresh[part] && fresh[part].updatedBy ? `@${fresh[part].updatedBy}` : 'Someone'} saved this in the meantime.`, { current: partOut(fresh, part) });
    }
    if (part === 'script') await snapshot(db, { ...doc, script: stored }, user, '');
    return { rev: stored.rev, updatedAt: iso(now), updatedBy: user };
}

async function deleteProject(db, id, user) {
    const { doc } = await access(db, id, user, 'owner');
    await db.collection(PROJECTS).deleteOne({ _id: doc._id });
    await db.collection(VERSIONS).deleteMany({ projectId: doc._id });
    await db.collection(COMMENTS).deleteMany({ projectId: doc._id });
    return { ok: true };
}

async function ping(db, id, user, part) {
    const p = part === undefined || part === null ? '' : part;
    if (!PING_PARTS.includes(p)) throw invalid('part');
    const { doc } = await access(db, id, user);
    const now = new Date();
    const cutoff = new Date(now.getTime() - HERE_MS);
    await db.collection(PROJECTS).updateOne({ _id: doc._id }, [{
        $set: {
            here: {
                $concatArrays: [
                    { $filter: { input: { $ifNull: ['$here', []] }, cond: { $and: [{ $ne: ['$$this.user', user] }, { $gte: ['$$this.at', cutoff] }] } } },
                    [{ user, part: p, at: now }],
                ],
            },
        },
    }]);
    const [comments, openComments] = await Promise.all([
        db.collection(COMMENTS).countDocuments({ projectId: doc._id }),
        db.collection(COMMENTS).countDocuments({ projectId: doc._id, resolved: false }),
    ]);
    return {
        metaRev: doc.metaRev || 0,
        script: (doc.script && doc.script.rev) || 0,
        shots: (doc.shots && doc.shots.rev) || 0,
        frames: (doc.frames && doc.frames.rev) || 0,
        mood: (doc.mood && doc.mood.rev) || 0,
        comments,
        openComments,
        here: (doc.here || []).filter((h) => h.user !== user && h.at >= cutoff).map((h) => ({ user: h.user, part: h.part, at: iso(h.at) })),
    };
}

async function listVersions(db, id, user) {
    const { doc } = await access(db, id, user);
    const rows = await db.collection(VERSIONS).find({ projectId: doc._id }, { projection: { script: 0 } }).sort({ at: -1, _id: -1 }).toArray();
    return rows.map(versionOut);
}

async function getVersion(db, id, user, vid) {
    const { doc } = await access(db, id, user);
    if (typeof vid !== 'string' || !HEX24_RE.test(vid)) throw new ScriptError(404, 'not_found', 'No such version.');
    const v = await db.collection(VERSIONS).findOne({ _id: new ObjectId(vid), projectId: doc._id });
    if (!v) throw new ScriptError(404, 'not_found', 'No such version.');
    return { ...versionOut(v), script: v.script };
}

async function saveVersion(db, id, user, body) {
    const { doc } = await access(db, id, user, 'edit');
    const label = text(isObj(body) ? body.label : '', LIMITS.versionLabel, 'label').trim();
    return snapshot(db, doc, user, label, { force: true });
}

async function setCollaborator(db, id, user, body) {
    const { doc } = await access(db, id, user, 'owner');
    const b = isObj(body) ? body : {};
    const name = normUser(b.user);
    if (!ACCOUNT_RE.test(name)) throw invalid('user', 'That is not a Hive account name.');
    if (name === doc.owner) throw invalid('user', 'The owner is always in.');
    const role = oneOf(b.role, ROLES, 'role', null);
    if (!role) throw invalid('role');
    const list = doc.collaborators || [];
    const has = list.some((c) => c.user === name);
    if (!has && list.length >= LIMITS.collaborators) throw overLimit('collaborators', LIMITS.collaborators);
    if (!has) {
        let exists = null;
        try { exists = await accountExists(name); } catch (_) { exists = null; }
        if (exists === false) throw invalid('user', 'No such Hive account.');
    }
    const now = new Date();
    const update = has
        ? { $set: { 'collaborators.$[c].role': role, updatedAt: now }, $inc: { metaRev: 1 } }
        : { $push: { collaborators: { user: name, role, addedAt: now } }, $set: { updatedAt: now }, $inc: { metaRev: 1 } };
    const opts = has ? { arrayFilters: [{ 'c.user': name }] } : {};
    await db.collection(PROJECTS).updateOne({ _id: doc._id }, update, opts);
    const fresh = await db.collection(PROJECTS).findOne({ _id: doc._id }, { projection: { collaborators: 1 } });
    return { collaborators: collaboratorsOut(fresh || {}) };
}

async function removeCollaborator(db, id, user, who) {
    const name = normUser(who);
    const { doc, role } = await access(db, id, user);
    if (role !== 'owner' && name !== user) throw forbidden();
    await db.collection(PROJECTS).updateOne(
        { _id: doc._id },
        { $pull: { collaborators: { user: name }, here: { user: name } }, $inc: { metaRev: 1 } },
    );
    const fresh = await db.collection(PROJECTS).findOne({ _id: doc._id }, { projection: { collaborators: 1 } });
    return { collaborators: collaboratorsOut(fresh || {}) };
}

async function listComments(db, id, user) {
    const { doc } = await access(db, id, user);
    const rows = await db.collection(COMMENTS).find({ projectId: doc._id }).sort({ createdAt: 1, _id: 1 }).limit(LIMITS.comments).toArray();
    return rows.map(commentOut);
}

async function addComment(db, id, user, body) {
    const { doc } = await access(db, id, user, 'comment');
    const b = isObj(body) ? body : {};
    const t = isObj(b.target) ? b.target : null;
    if (!t || !TARGET_KINDS.includes(t.kind)) throw invalid('target.kind');
    let targetId = '';
    if (t.kind !== 'project') {
        if (typeof t.id !== 'string' || !ID_RE.test(t.id)) throw invalid('target.id');
        targetId = t.id;
    }
    const msg = typeof b.text === 'string' ? b.text.trim() : '';
    if (!msg) throw invalid('text', 'Write something first.');
    if (msg.length > LIMITS.comment) throw invalid('text', `A comment is at most ${LIMITS.comment} characters.`);
    const n = await db.collection(COMMENTS).countDocuments({ projectId: doc._id });
    if (n >= LIMITS.comments) throw overLimit('comments', LIMITS.comments);
    const c = {
        projectId: doc._id, owner: doc.owner, target: { kind: t.kind, id: targetId }, author: user, text: msg,
        createdAt: new Date(), resolved: false, resolvedBy: '', resolvedAt: null,
    };
    const { insertedId } = await db.collection(COMMENTS).insertOne(c);
    return commentOut({ ...c, _id: insertedId });
}

async function findComment(db, doc, cid) {
    const c = typeof cid === 'string' && HEX24_RE.test(cid)
        ? await db.collection(COMMENTS).findOne({ _id: new ObjectId(cid), projectId: doc._id })
        : null;
    if (!c) throw new ScriptError(404, 'not_found', 'No such comment.');
    return c;
}

async function resolveComment(db, id, user, cid, body) {
    const { doc, role } = await access(db, id, user, 'comment');
    const c = await findComment(db, doc, cid);
    if (RANK[role] < RANK.edit && c.author !== user) throw forbidden();
    const resolved = isObj(body) ? body.resolved : undefined;
    if (typeof resolved !== 'boolean') throw invalid('resolved');
    const set = resolved ? { resolved: true, resolvedBy: user, resolvedAt: new Date() } : { resolved: false, resolvedBy: '', resolvedAt: null };
    await db.collection(COMMENTS).updateOne({ _id: c._id }, { $set: set });
    return commentOut({ ...c, ...set });
}

async function deleteComment(db, id, user, cid) {
    const { doc, role } = await access(db, id, user);
    const c = await findComment(db, doc, cid);
    if (role !== 'owner' && c.author !== user) throw forbidden();
    await db.collection(COMMENTS).deleteOne({ _id: c._id });
    return { ok: true };
}

// ── the content plan's rhythm ───────────────────────────────────────────

// Posts per period for every kind, the period per kind ('week', 0 to
// LIMITS.cadence, or 'month', 0 to LIMITS.cadenceMonth), and the day the week
// starts on the calendar: 1 Monday, 0 Sunday. An account that never saved one
// gets these; a rhythm saved before periods existed reads as every kind a week.
const PERIODS = ['week', 'month'];
const PLAN_DEFAULT = () => ({
    cadence: Object.fromEntries(KINDS.map((k) => [k, 0])),
    period: Object.fromEntries(KINDS.map((k) => [k, 'week'])),
    weekStart: 1,
    updatedAt: null,
});

function planOut(doc) {
    const out = PLAN_DEFAULT();
    if (!doc) return out;
    const c = isObj(doc.cadence) ? doc.cadence : {};
    const p = isObj(doc.period) ? doc.period : {};
    for (const k of KINDS) {
        if (Number.isInteger(c[k])) out.cadence[k] = c[k];
        if (PERIODS.includes(p[k])) out.period[k] = p[k];
    }
    out.weekStart = doc.weekStart === 0 ? 0 : 1;
    out.updatedAt = iso(doc.updatedAt);
    return out;
}

async function getPlan(db, user) {
    return { plan: planOut(await db.collection(PLANS).findOne({ _id: user })) };
}

/**
 * PUT: the whole rhythm. A kind left out is 0, and a week; a kind we do not
 * know is refused. `period` is optional (every kind a week without it).
 */
async function savePlan(db, user, body) {
    const b = isObj(body) ? body : {};
    if (!isObj(b.cadence)) throw invalid('cadence', 'cadence is the posts per week or month for each kind.');
    for (const k of Object.keys(b.cadence)) {
        if (!KINDS.includes(k)) throw invalid(`cadence.${k}`, `Posts are set for ${KINDS.join(', ')}.`);
    }
    if (b.period !== undefined && b.period !== null && !isObj(b.period)) throw invalid('period', 'period is week or month for each kind.');
    const p = isObj(b.period) ? b.period : {};
    const period = {};
    for (const k of Object.keys(p)) {
        if (!KINDS.includes(k)) throw invalid(`period.${k}`, `A period is set for ${KINDS.join(', ')}.`);
    }
    for (const k of KINDS) {
        const v = p[k];
        if (v === undefined || v === null) period[k] = 'week';
        else if (!PERIODS.includes(v)) throw invalid(`period.${k}`, 'The period is week or month.');
        else period[k] = v;
    }
    const cadence = {};
    for (const k of KINDS) {
        const v = b.cadence[k];
        const max = period[k] === 'month' ? LIMITS.cadenceMonth : LIMITS.cadence;
        if (v === undefined || v === null) cadence[k] = 0;
        else if (!Number.isInteger(v) || v < 0 || v > max) throw invalid(`cadence.${k}`, `Posts a ${period[k]} is 0 to ${max}.`);
        else cadence[k] = v;
    }
    if (b.weekStart !== 0 && b.weekStart !== 1) throw invalid('weekStart', 'The week starts on Monday (1) or Sunday (0).');
    const stored = { cadence, period, weekStart: b.weekStart, updatedAt: new Date() };
    await db.collection(PLANS).updateOne({ _id: user }, { $set: stored }, { upsert: true });
    return { plan: planOut(stored) };
}

module.exports = {
    PROJECTS, VERSIONS, COMMENTS, PLANS, PERIODS, STAGES, KINDS, COLORS, BLOCK_KINDS, SHOT_SIZES, SHOT_ANGLES, SHOT_MOVES, ROLES, PARTS, LIMITS, IMAGE_HOSTS,
    MOOD_KINDS, MOOD_PROVIDERS, MOOD_IMAGE_HOSTS, MOOD_PAGE_HOSTS,
    ScriptError,
    ensureIndexes, listProjects, createProject, getProject, patchProject, savePart, deleteProject, ping,
    listVersions, getVersion, saveVersion, setCollaborator, removeCollaborator,
    listComments, addComment, resolveComment, deleteComment,
    getPlan, savePlan,
    _test: {
        reset() { indexesEnsured = false; accountExists = defaultAccountExists; accountCache.clear(); },
        setAccountCheck(fn) { accountExists = fn || defaultAccountExists; },
        defaultAccountExists,
    },
};
