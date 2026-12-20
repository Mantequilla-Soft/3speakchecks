/**
 * 3Speak Pro perks on the points side, in one place: who is Pro and what each
 * perk is worth. Every variable is read on every call (like events.js), so a
 * change needs no restart of this module and tests can set them.
 *
 *   POINTS_PRO_BONUS              what a Pro member's earnings are multiplied by
 *                                 (default 1.25). 1, anything below or above 5,
 *                                 or not a number: off. Stacks with double
 *                                 points (2 x 1.25).
 *   POINTS_PRO_SHOP_DISCOUNT_PCT  percent off badges and frames in the points
 *                                 shop for Pro buyers (default 20; 0 = off,
 *                                 at most 90).
 *   POINTS_PRO_FREE_PROMOTE_DAYS  one free 24 h "Promote with points" per this
 *                                 many days, rolling from the last free one
 *                                 (default 7; 0 = off).
 *
 * Who is Pro: `premium: true` on embed-users (services/premiumSubsSync.js keeps
 * it), read through the cached set of utils/premiumBoost.js for the earnings,
 * which happen in batches all day. A buy or a free promotion reads the row
 * itself (services/points/users.js): that decision should not be a few
 * minutes behind.
 */
const { NOT_EARNINGS } = require('./events');

const DEFAULT_BONUS = 1.25;
const BONUS_MAX = 5;
const DEFAULT_SHOP_PCT = 20;
const SHOP_PCT_MAX = 90;
const DEFAULT_FREE_PROMOTE_DAYS = 7;

/** Not earnings, so never a bonus: those of events.js, and 3SP that moved on Magi outside 3Speak. */
const NO_BONUS = new Set([...NOT_EARNINGS, 'magi']);

const envNumber = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
};

/** What a Pro member's earning is multiplied by (1 = off). */
function proBonusFactor() {
    const f = envNumber('POINTS_PRO_BONUS', DEFAULT_BONUS);
    return Number.isFinite(f) && f > 1 && f <= BONUS_MAX ? f : 1;
}

/** The Pro factor for a move of `kind`: 1 for anything that is not an earning. */
function proBonusFor(kind) {
    return NO_BONUS.has(kind) ? 1 : proBonusFactor();
}

/**
 * Points with the Pro bonus on top, a whole number: `points` already holds
 * any double-points factor. Rounded DOWN (owner 2026-12-20: a 10-point minute
 * pays 12, not 13), so the bonus never pays more than +25%.
 */
function withProBonus(points, factor) {
    return factor > 1 ? Math.floor(points * factor) : points;
}

/**
 * The base of a paid amount: `paid` divided by everything that was applied.
 * withProBonus rounds down, so base * factor lies in [paid, paid + 1): the
 * base is the one whole number in [paid / factor, (paid + 1) / factor), which
 * is paid / factor rounded UP (the small epsilon keeps an exact quotient such
 * as 10 / 2.5 from becoming 4.0000000001 and rounding up to 5).
 */
function baseOf(paid, factor) {
    return factor === 1 ? paid : Math.ceil(paid / factor - 1e-9);
}

/** Percent off badges and frames for Pro (0 = off). */
function proShopDiscountPct() {
    const pct = Math.floor(envNumber('POINTS_PRO_SHOP_DISCOUNT_PCT', DEFAULT_SHOP_PCT));
    return Number.isFinite(pct) && pct > 0 ? Math.min(SHOP_PCT_MAX, pct) : 0;
}

/** What a Pro member pays for a badge or frame of `price` (never below 1). */
function proPrice(price, pct = proShopDiscountPct()) {
    const p = Math.floor(price);
    return pct > 0 ? Math.max(1, Math.round(p * (1 - pct / 100))) : p;
}

/** Days between two free promotions (0 = off). */
function proFreePromoteDays() {
    const d = envNumber('POINTS_PRO_FREE_PROMOTE_DAYS', DEFAULT_FREE_PROMOTE_DAYS);
    return Number.isFinite(d) && d > 0 ? d : 0;
}

// ── who is Pro ────────────────────────────────────────────────────────────

let proCheck = null;
/** Tests (or a caller) say who is Pro: fn(users) -> Set (or a promise of one); null: embed-users. */
function setPointsProCheck(fn) { proCheck = fn || null; }

/**
 * Which of `users` are Pro now. Never throws: a set that cannot be read pays
 * the earning without the bonus rather than not at all.
 */
async function proAccounts(users) {
    if (!users.length) return new Set();
    try {
        if (proCheck) return new Set(await proCheck(users));
        // Loaded here: the points modules load without the feed utilities in tests.
        const { getDb } = require('../../utils/db');
        const { proMembersNow } = require('../../utils/premiumBoost');
        const all = await proMembersNow(getDb());
        return all ? new Set(users.filter((u) => all.has(u))) : new Set();
    } catch (_) {
        return new Set();
    }
}

module.exports = {
    proBonusFactor, proBonusFor, withProBonus, baseOf, proShopDiscountPct, proPrice, proFreePromoteDays,
    setPointsProCheck, proAccounts,
};
