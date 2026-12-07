// Content filter helpers
const { nsfwCreatorListSync } = require('./nsfwCreators');

// Banned filter - always applied
const BANNED_FILTER = { banned: { $ne: true } };

// NSFW filter - controlled by ?nsfw=true query param (default: filtered)
function isNsfwAllowed(req) {
    return req.query.nsfw === 'true';
}

// Every video of an NSFW creator (contentcreators.nsfwCreator) counts as NSFW,
// whatever its own flags say. `$nor` (not `owner: { $nin }`) so it never
// overwrites a query's own owner condition; utils/userFilters.js appends to
// `$nor` instead of replacing it. Embed docs can have owner !== hive_author.
function nsfwCreatorMatch() {
    const list = nsfwCreatorListSync();
    if (!list.length) return {};
    return { $nor: [{ owner: { $in: list } }, { hive_author: { $in: list } }] };
}

function nsfwFilter(req) {
    if (isNsfwAllowed(req)) return { ...BANNED_FILTER };
    return { ...BANNED_FILTER, isNsfwContent: { $ne: true }, ...nsfwCreatorMatch() };
}

function nsfwFilterTags(req) {
    if (isNsfwAllowed(req)) return { ...BANNED_FILTER };
    return { ...BANNED_FILTER, tags_v2: { $nin: ['nsfw'] }, isNsfwContent: { $ne: true }, ...nsfwCreatorMatch() };
}

function nsfwFilterHiveTags(req) {
    if (isNsfwAllowed(req)) return { ...BANNED_FILTER };
    return { ...BANNED_FILTER, hive_tags: { $nin: ['nsfw', 'NSFW'] }, isNsfwContent: { $ne: true }, ...nsfwCreatorMatch() };
}

module.exports = { BANNED_FILTER, isNsfwAllowed, nsfwFilter, nsfwFilterTags, nsfwFilterHiveTags };
