/**
 * The viewer's "Hide AI-generated" setting, for feeds the browser cannot filter
 * itself because they answer with creators, not videos (the stories row above the
 * home feeds). The frontend sends ?hideai=1 when the setting is on.
 *
 * A video counts as AI only when the transcription pipeline set
 * `ai_generated_v2: true` on it (see fetchAiFlagsBatch), the same rule as the AI
 * badge and the frontend filter. Not-yet-checked videos stay in, like everywhere
 * else. A failed lookup keeps everything: an outage must not empty a feed.
 */
const { fetchAiFlagsBatch } = require('./transcriptionTags');

const wantsHideAi = (req) => {
    const v = String(req?.query?.hideai || '').toLowerCase();
    return v === '1' || v === 'true';
};

/**
 * Drop the embed-video docs flagged AI. Docs are keyed as subtitles-tags keys
 * them: owner + ASSET permlink. `keep(doc)` true = never dropped (the viewer's own).
 */
async function dropAiDocs(db, docs, { keep } = {}) {
    const keyOf = (d) => (d && d.owner && d.permlink ? `${String(d.owner).toLowerCase()}/${d.permlink}` : null);
    const asked = docs.filter((d) => keyOf(d) && !(keep && keep(d)));
    if (!asked.length) return docs;
    try {
        const flagged = new Set(await fetchAiFlagsBatch(db, asked.map((d) => ({ author: d.owner, permlink: d.permlink }))));
        if (!flagged.size) return docs;
        return docs.filter((d) => (keep && keep(d)) || !flagged.has(keyOf(d)));
    } catch (e) {
        console.warn('[aiFilter] AI flag lookup failed, list unfiltered:', e.message);
        return docs;
    }
}

module.exports = { wantsHideAi, dropAiDocs };
