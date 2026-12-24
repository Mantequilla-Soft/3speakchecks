/**
 * The turn a creator gave their video in the edit window: how many degrees
 * clockwise the players turn the picture. The file itself is never touched.
 *
 * Stored on the video's row as `rotation` plus `rotation_media`, the file it was
 * set for. Another file (Replace video) has its own picture, so the turn no longer
 * counts for it. Nothing has to clear it, whichever service swaps the file.
 *
 * 🚨 The player reads the same two fields: keep rotationOf() in lockstep with
 * snapievideoplayer's rotation.js.
 */
const ROTATIONS = [0, 90, 180, 270];

/** The file a row plays: the embed row's manifest CID, the legacy row's `video_v2`. */
const mediaOf = (doc) => (doc && (doc.manifest_cid || doc.video_v2)) || null;

/** What rotationOf() reads, for a projection. */
const ROTATION_FIELDS = { rotation: 1, rotation_media: 1, manifest_cid: 1, video_v2: 1 };

/** Degrees clockwise the picture of this row is turned: 0, 90, 180 or 270. */
function rotationOf(doc) {
  const media = mediaOf(doc);
  if (!media || doc.rotation_media !== media) return 0;
  return ROTATIONS.includes(doc.rotation) ? doc.rotation : 0;
}

module.exports = { ROTATIONS, ROTATION_FIELDS, mediaOf, rotationOf };
