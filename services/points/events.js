/**
 * Double points: inside a window every EARNING pays x2 (watching, streaming,
 * chat, raids, battles, boosts and every award of services/points/awards.js,
 * quests too). Never refunds, prediction payouts, spends or expiries, and
 * nothing outside the points earnings (the token's grant and airdrop).
 *
 *   POINTS_DOUBLE_WEEKENDS  'true': every Saturday 00:00 to Sunday 24:00 UTC
 *   POINTS_DOUBLE_WINDOWS   a comma list of `<ISO start>/<ISO end>`
 *
 * Applied where earnings are paid (services/points/points.js earn and
 * applyPointsNow), so a sender never decides it. Ported 1:1 from the hangouts
 * server (lib/pointsEvents.ts). Both variables are read on every call, so a
 * change needs no restart of this module (and tests can set them).
 */

const DOUBLE_FACTOR = 2;

/** Moves that are not earnings: never doubled. */
const NOT_EARNINGS = new Set(['spend', 'refund', 'prediction', 'expire', 'transfer', 'payout']);

const DAY_MS = 24 * 60 * 60 * 1000;

let parsedFrom = null;
let parsed = [];

/** POINTS_DOUBLE_WINDOWS as [start, end] spans; a window that does not parse is skipped. */
function configuredWindows() {
    const raw = process.env.POINTS_DOUBLE_WINDOWS || '';
    if (raw === parsedFrom) return parsed;
    parsed = raw.split(',').map((w) => w.trim()).filter(Boolean).flatMap((w) => {
        const [a, b] = w.split('/');
        const start = Date.parse(a || '');
        const end = Date.parse(b || '');
        return Number.isFinite(start) && Number.isFinite(end) && end > start ? [[start, end]] : [];
    });
    parsedFrom = raw;
    return parsed;
}

const weekendsOn = () => String(process.env.POINTS_DOUBLE_WEEKENDS || '').trim().toLowerCase() === 'true';

/** The weekends from the one before `now` to a few weeks on. */
function weekends(now) {
    const d = new Date(now);
    const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    // This weekend's Saturday (getUTCDay: 0 Sunday ... 6 Saturday): on a
    // Sunday that was yesterday.
    const day = d.getUTCDay();
    const saturday = midnight + (day === 0 ? -1 : 6 - day) * DAY_MS;
    const out = [];
    for (let w = -1; w <= 4; w += 1) {
        const start = saturday + w * 7 * DAY_MS;
        out.push([start, start + 2 * DAY_MS]);
    }
    return out;
}

/** Every double-points span around `now`, merged and in order. */
function spans(now) {
    const all = [...configuredWindows(), ...(weekendsOn() ? weekends(now) : [])].sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [s, e] of all) {
        const last = out[out.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else out.push([s, e]);
    }
    return out;
}

function doubleActive(at = Date.now()) {
    return spans(at).some(([s, e]) => at >= s && at < e);
}

/** What an earning of `kind` at `at` is multiplied by. */
function pointsMultiplier(kind, at = Date.now()) {
    return !NOT_EARNINGS.has(kind) && doubleActive(at) ? DOUBLE_FACTOR : 1;
}

/** For GET /points/events: { active, until?, next? } (ISO times). */
function doubleState(now = Date.now()) {
    const all = spans(now);
    const cur = all.find(([s, e]) => now >= s && now < e);
    const next = all.find(([s]) => s > now);
    return {
        active: !!cur,
        ...(cur ? { until: new Date(cur[1]).toISOString() } : {}),
        ...(next ? { next: new Date(next[0]).toISOString() } : {}),
    };
}

module.exports = { DOUBLE_FACTOR, NOT_EARNINGS, doubleActive, pointsMultiplier, doubleState };
