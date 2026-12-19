/**
 * A channel's own lists in another order than newest first: the Content tab of
 * a profile (/api/my-videos, /shorts/:username) takes `?sort=`.
 *
 *   newest    date, newest first (the default, and anything unknown)
 *   oldest    date, oldest first
 *   views     most viewed first (the `views` the docs carry)
 *   votes     most votes first      } from the video-stats cache; posts it never
 *   rewards   highest payout first  } held are read from Hive right then
 *   comments  most comments first   } (services/videoStats.statsForKeys)
 *   title     A to Z, case and accents ignored, numbers in number order
 *
 * Ties, and entries with no title, keep newest first.
 */
const { statsForKeys } = require('../services/videoStats');

const CHANNEL_SORTS = ['newest', 'oldest', 'views', 'votes', 'rewards', 'comments', 'title'];
const STAT_FIELD = { votes: 'votes', rewards: 'reward', comments: 'comments' };

/** The sort a `?sort=` value names; newest for none or an unknown one. */
function parseChannelSort(value) {
  const s = (typeof value === 'string' ? value : '').trim().toLowerCase();
  return CHANNEL_SORTS.includes(s) ? s : 'newest';
}

const isStatSort = (sort) => Object.prototype.hasOwnProperty.call(STAT_FIELD, sort);

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/**
 * Sort `items` (in place, and returned) the way `sort` asks.
 *
 * @param items  the whole list, before paging
 * @param sort   a parseChannelSort value
 * @param get    how to read an item: { key, date, title, views }, each item => value.
 *               `key` is the Hive "author/permlink" (stat sorts only), `date` a
 *               number (ms).
 * @returns { items, stats }: `stats` is key -> { reward, votes, comments } for a
 *          stat sort (so the page can carry the very numbers it was sorted by),
 *          otherwise null.
 */
async function sortChannelList(items, sort, get) {
  const byDate = (a, b) => (get.date(b) || 0) - (get.date(a) || 0);
  let stats = null;

  if (sort === 'oldest') {
    items.sort((a, b) => -byDate(a, b));
  } else if (sort === 'views') {
    items.sort((a, b) => (Number(get.views(b)) || 0) - (Number(get.views(a)) || 0) || byDate(a, b));
  } else if (sort === 'title') {
    items.sort((a, b) => {
      const ta = String(get.title(a) || '').trim();
      const tb = String(get.title(b) || '').trim();
      if (!ta !== !tb) return ta ? -1 : 1;           // no title: last
      return collator.compare(ta, tb) || byDate(a, b);
    });
  } else if (isStatSort(sort)) {
    stats = await statsForKeys(items.map(get.key));
    const field = STAT_FIELD[sort];
    const val = (it) => stats.get(get.key(it))?.[field] || 0;
    items.sort((a, b) => val(b) - val(a) || byDate(a, b));
  } else {
    items.sort(byDate);
  }
  return { items, stats };
}

/**
 * The stats a stat sort used, stamped on a page of items the way the feeds
 * carry them (services/videoStats.attachVideoStats), so a card shows the
 * numbers the list was sorted by and the browser needs no Hive call for them.
 */
function stampStats(items, stats, keyOf) {
  if (!stats) return;
  for (const it of items) {
    const s = stats.get(keyOf(it));
    if (!s) continue;
    it.stats = {
      ...(it.stats || {}),
      total_hive_reward: s.reward || 0,
      num_votes: s.votes || 0,
      num_comments: s.comments || 0,
      has_stats: true,
    };
  }
}

module.exports = { CHANNEL_SORTS, parseChannelSort, isStatSort, sortChannelList, stampStats };
