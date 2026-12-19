/**
 * Helper score: the pure part (no Mongo, no Hive), shared by the background job
 * (services/helperScore.js), the feeds (utils/helperBoost.js) and the route.
 *
 * A creator who helps OTHER creators gets a small lift on their own videos. Four
 * kinds of help count, each one point per DISTINCT creator helped in the window:
 *
 *   comments  a long comment written on 3Speak under someone's video, Short or audio
 *   remixes   a remix, reaction, clip or other post made from someone's post
 *   boosts    a boost or tip sent to someone, or a promotion paid for their post
 *   tags      a viewer tag put on someone's video
 *
 * Distinct creators, not actions: fifty comments on one friend's videos count as
 * one, so a pair of friends can't pump each other. Each kind is log-damped and the
 * whole lift saturates at HELPER_MAX_LIFT, so helping a lot never beats a great
 * video, it only nudges.
 *
 *   raw  = Σ W·ln(1 + distinct creators)
 *   lift = MAX · (1 − e^(−raw / SCALE))
 */
const {
  HELPER_MAX_LIFT, HELPER_SCALE, HELPER_W_REMIX, HELPER_W_BOOST, HELPER_W_COMMENT,
  HELPER_W_TAG, HELPER_LONG_COMMENT_CHARS, HELPER_EXCLUDE,
} = require('./config');

const EXCLUDED = new Set(HELPER_EXCLUDE);

const KINDS = ['comments', 'remixes', 'boosts', 'tags'];
const WEIGHTS = {
  comments: HELPER_W_COMMENT, remixes: HELPER_W_REMIX, boosts: HELPER_W_BOOST, tags: HELPER_W_TAG,
};

const norm = (u) => String(u || '').trim().toLowerCase().replace(/^@/, '');

/** The words of a comment: no images, links, mentions, hashtags, HTML or markup. */
function commentText(body) {
  return String(body || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')          // markdown images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')        // markdown links keep their text
    .replace(/<[^>]*>/g, ' ')                        // HTML tags
    .replace(/https?:\/\/\S+/gi, ' ')                // bare links
    .replace(/(^|\s)@[a-z0-9.-]+/gi, ' ')            // @mentions
    .replace(/(^|\s)#[\p{L}\p{N}_-]+/gu, ' ')        // #hashtags
    .replace(/[*_~`>|#=-]+/g, ' ')                   // markdown symbols
    .replace(/\s+/g, ' ')
    .trim();
}

// Chinese, Japanese and Korean say in one character what English says in ~3.
const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯]/g;

/** Length of a comment's real text, CJK characters counted 3. */
function textLength(text) {
  const s = String(text || '');
  const cjk = (s.match(CJK) || []).length;
  return s.length + 2 * cjk;
}

/** True when a comment body is long enough to count as help. */
function isLongComment(body, min = HELPER_LONG_COMMENT_CHARS) {
  return textLength(commentText(body)) >= min;
}

/**
 * What makes two comments "the same text": their first 8 words, lowercased, numbers
 * dropped. A helper pasting one text under many posts counts once, and so does a
 * template that only swaps names and numbers ("Congratulations @x! You have completed
 * the following achievement..."), which is how badge and contest bots write.
 */
function textKey(body) {
  return commentText(body).toLowerCase()
    .replace(/\p{N}+/gu, ' ')
    .split(/[^\p{L}]+/u).filter(Boolean).slice(0, 8).join(' ');
}

/** Score for distinct-creator counts { comments, remixes, boosts, tags }. */
function scoreOf(counts = {}, opts = {}) {
  const max = opts.max ?? HELPER_MAX_LIFT;
  const scale = opts.scale ?? HELPER_SCALE;
  const w = { ...WEIGHTS, ...(opts.weights || {}) };
  let raw = 0;
  for (const k of KINDS) raw += (w[k] || 0) * Math.log1p(Math.max(0, Number(counts[k]) || 0));
  const lift = raw > 0 && scale > 0 && max > 0 ? max * (1 - Math.exp(-raw / scale)) : 0;
  return {
    raw: Math.round(raw * 1000) / 1000,
    lift: Math.round(lift * 10000) / 10000,
    percent: Math.round(lift * 100),
  };
}

/**
 * Collects who helped whom. add(kind, helper, creator) ignores self-help and
 * blanks; comments also pass the body so a repeated text counts once per helper.
 */
function createCollector({ exclude = null } = {}) {
  const byHelper = new Map();   // helper → { comments:Set, remixes:Set, boosts:Set, tags:Set }
  const texts = new Map();      // helper → Set of comment text keys already counted
  const entry = (h) => {
    let e = byHelper.get(h);
    if (!e) { e = { comments: new Set(), remixes: new Set(), boosts: new Set(), tags: new Set() }; byHelper.set(h, e); }
    return e;
  };
  return {
    add(kind, helper, creator, body) {
      const h = norm(helper);
      const c = norm(creator);
      if (!h || !c || h === c || !KINDS.includes(kind)) return false;
      if (EXCLUDED.has(h) || (exclude && exclude.has(h))) return false;
      if (kind === 'comments') {
        if (!isLongComment(body)) return false;
        const key = textKey(body);
        let seen = texts.get(h);
        if (!seen) { seen = new Set(); texts.set(h, seen); }
        if (seen.has(key)) return false;
        seen.add(key);
      }
      entry(h)[kind].add(c);
      return true;
    },
    /** One row per helper: distinct counts, the union of creators helped, the score. */
    rows() {
      const out = [];
      for (const [helper, e] of byHelper) {
        const counts = {};
        const all = new Set();
        for (const k of KINDS) { counts[k] = e[k].size; e[k].forEach((c) => all.add(c)); }
        out.push({ helper, ...counts, helped: all.size, ...scoreOf(counts) });
      }
      return out.sort((a, b) => b.lift - a.lift || b.helped - a.helped);
    },
  };
}

module.exports = {
  KINDS, commentText, textLength, isLongComment, textKey, scoreOf, createCollector, norm,
};
