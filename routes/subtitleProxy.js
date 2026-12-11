/**
 * Same-origin proxy for subtitle (SRT) content pinned on our own IPFS gateways.
 *
 * The player fetches subtitle CIDs client-side from hotipfs-3speak-1.b-cdn.net,
 * falling back to ipfs.3speak.tv when the CDN 500s ("block was not found
 * locally" — content not yet propagated to that specific hot node). That
 * fallback is itself defeated in every real browser: ipfs.3speak.tv sends
 * `access-control-allow-origin` TWICE on every response (confirmed via curl -D
 * and a live browser fetch — curl doesn't enforce CORS so it doesn't surface
 * this, but Chrome/Firefox reject a response with more than one ACAO value
 * outright, "Failed to fetch"). That's a gateway-side bug outside this repo.
 *
 * Routing the fallback through our OWN backend sidesteps it entirely: this
 * server fetches the CID (no CORS involved server-to-server) and re-serves it
 * with a single, correct ACAO header via the app's normal cors() middleware.
 */
const express = require('express');
const router = express.Router();

// Bare CIDv0 (Qm...) or CIDv1 (b...) — no path segments, no traversal surface.
const CID_RE = /^[a-zA-Z0-9]{40,80}$/;

const GATEWAYS = [
  'https://hotipfs-3speak-1.b-cdn.net/ipfs',
  'https://ipfs.3speak.tv/ipfs',
];
const FETCH_TIMEOUT_MS = 4000;

// Last resort: the IPFS node this service runs beside. Subtitles are written by
// our own pipeline, so the ingest node holds them even when the hot CDN hasn't
// pinned them yet and the public gateway is unreachable — which as of
// 2026-08-20 is EVERY subtitle file, taking captions down with it. `cat` on the
// local API needs no CORS and no propagation.
const LOCAL_IPFS_API = (process.env.IPFS_API_URL || 'http://127.0.0.1:5001').replace(/\/$/, '');

// A subtitle or transcript file is a few hundred KB at most. Anyone can name any
// CID here, so a video's CID must not be read into memory whole.
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

/**
 * GET (or POST) `url` and read its body as text, within FETCH_TIMEOUT_MS for the
 * whole exchange and MAX_TEXT_BYTES. { text } on success, { status } otherwise;
 * throws (AbortError on the deadline) when the request itself fails.
 */
async function fetchTextCapped(url, method = 'GET') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, signal: controller.signal });
    if (!res.ok) {
      controller.abort();
      return { status: res.status };
    }
    if (Number(res.headers.get('content-length')) > MAX_TEXT_BYTES) {
      controller.abort();
      return { status: 413 };
    }
    if (!res.body || typeof res.body.getReader !== 'function') return { text: await res.text() };
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TEXT_BYTES) {
        controller.abort();
        return { status: 413 };
      }
      chunks.push(Buffer.from(value));
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The text of the subtitle file at `cid`: { text } or { status } (the last
 * upstream status) when no source had it. Also used by the podcast feeds'
 * transcript files (routes/rss.js).
 */
async function fetchSubtitleText(cid) {
  let lastStatus = null;
  // The node next door FIRST. Subtitles are written by our own pipeline, so the
  // ingest node this service runs beside already holds them: it answers in
  // single-digit milliseconds, needs no CORS and needs no propagation. The
  // gateways are the fallback, not the other way round: trying them first cost
  // 8s per request, because the hot CDN 500s for un-pinned content and
  // ipfs.3speak.tv then hangs to the timeout before the local node ever gets
  // asked. That latency is what kept the transcript out of the prerendered page
  // for crawlers, which give up long before 8s.
  try {
    const local = await fetchTextCapped(`${LOCAL_IPFS_API}/api/v0/cat?arg=${encodeURIComponent(cid)}`, 'POST');
    if (local.text != null) return local;
    // Too big here is too big everywhere: the gateways would serve the same bytes.
    if (local.status === 413) return local;
    lastStatus = local.status;
  } catch (err) {
    lastStatus = err.name === 'AbortError' ? 504 : 502;
  }

  for (const base of GATEWAYS) {
    try {
      const upstream = await fetchTextCapped(`${base}/${cid}`);
      if (upstream.text != null) return upstream;
      if (upstream.status === 413) return upstream;
      lastStatus = upstream.status;
    } catch (err) {
      lastStatus = err.name === 'AbortError' ? 504 : 502;
    }
  }
  return { status: lastStatus };
}

// GET /subtitle-proxy/:cid: text/plain passthrough of the SRT file at that CID.
router.get('/subtitle-proxy/:cid', async (req, res) => {
  const { cid } = req.params;
  if (!CID_RE.test(cid)) {
    return res.status(400).json({ success: false, error: 'invalid cid' });
  }
  const got = await fetchSubtitleText(cid);
  if (got.text != null) {
    res.set('Cache-Control', 'public, max-age=3600'); // subtitle content is immutable per CID
    return res.type('text/plain; charset=utf-8').send(got.text);
  }
  return res.status(502).json({ success: false, error: 'no gateway succeeded', lastStatus: got.status });
});

module.exports = router;
module.exports.fetchSubtitleText = fetchSubtitleText;
module.exports.CID_RE = CID_RE;
