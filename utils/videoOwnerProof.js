/**
 * The owner's proof for a change to one of their own videos (routes/videos.js:
 * thumbnail, nsfw, listing, rotation, reinstate, openpod).
 *
 * Those routes take the public app key, which ships in the website and so says
 * nothing about who is asking. The site asks its API for this proof right before
 * each change (3speak.tv POST /api/video-owner/signature), which signs it as
 * @threespeak only for an account the browser is verifiably signed in as, over
 *   video-owner|<action>|<owner>|<permlink>|<ms>
 * and sends it in the body as `ownerProof: { signature, timestamp }`. Good for 10
 * minutes. The routes match their video by that same owner and permlink, so a
 * proof for them is a proof for the video changed.
 *
 * VIDEO_OWNER_PROOF: 'log' (default) lets a change without a valid proof through
 * and logs it, 'enforce' refuses it (403), 'off' skips the check.
 *
 * 🚨 Keep videoOwnerMessage() in lockstep with the frontend's
 * server/video-owner-proof.cjs.
 */
const { verifyDelegateVouch } = require('./hiveAuth');
const { AD_SIGNING_DELEGATES } = require('./config');

const MAX_AGE_MS = 10 * 60 * 1000;
const MAX_FUTURE_MS = 60 * 1000;
const OWNER_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[A-Za-z0-9._-]{1,255}$/;

const videoOwnerMessage = ({ action, owner, permlink, timestamp }) => ['video-owner', action, owner, permlink, String(timestamp)].join('|');

const mode = () => {
  const m = String(process.env.VIDEO_OWNER_PROOF || 'log').trim().toLowerCase();
  return m === 'enforce' || m === 'off' ? m : 'log';
};

/** Is `proof` @threespeak's word that `owner` asked for this change? */
async function proveVideoOwner(proof, { action, owner, permlink }, now = Date.now()) {
  if (!proof || typeof proof !== 'object') return false;
  if (!OWNER_RE.test(owner) || !PERMLINK_RE.test(permlink)) return false;
  const signature = typeof proof.signature === 'string' ? proof.signature.slice(0, 200) : '';
  const timestamp = Number(proof.timestamp);
  if (!signature || !Number.isSafeInteger(timestamp)) return false;
  if (now - timestamp > MAX_AGE_MS || timestamp - now > MAX_FUTURE_MS) return false;
  try {
    const v = await verifyDelegateVouch({
      message: videoOwnerMessage({ action, owner, permlink, timestamp }), signature, delegates: AD_SIGNING_DELEGATES,
    });
    return !!v.ok;
  } catch (_) {
    return false;
  }
}

const text = (v) => (typeof v === 'string' ? v.trim() : '');

/** Route middleware for one action: reads owner and permlink from the body. */
function videoOwnerGate(action) {
  return async function videoOwnerProofGate(req, res, next) {
    const m = mode();
    if (m === 'off') return next();
    const owner = text(req.body?.owner);
    const permlink = text(req.body?.permlink);
    if (await proveVideoOwner(req.body?.ownerProof, { action, owner, permlink })) return next();
    const why = req.body?.ownerProof ? 'an invalid' : 'no';
    console.warn(`[video-owner] ${action} on @${owner.slice(0, 32)}/${permlink.slice(0, 64)} with ${why} owner proof (${m})`);
    if (m === 'enforce') {
      return res.status(403).json({ success: false, error: 'Owner proof required', code: 'owner_proof_required' });
    }
    return next();
  };
}

module.exports = { videoOwnerGate, proveVideoOwner, videoOwnerMessage };
