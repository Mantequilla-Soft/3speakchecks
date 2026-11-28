/**
 * Members-only Stories: a story whose post says `'3speak'.membersOnly: true` is
 * listed only for its creator and the active members of the creator's channel
 * (channel-memberships), in the stories row, the notifications and the creator's
 * shorts tab / story viewer. It never enters the mixed shorts feeds.
 *
 * Every test runs one day after the previous one, so the stories module caches
 * (active list 30s, streaks 5 min) are always cold.
 */
jest.mock('../../utils/hive', () => require('./_hiveMock').create());

const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const F = require('./_fixtures');
const hive = require('../../utils/hive');

const db = testDb.use();
const app = buildApp(['/', require('../../routes/stories')], ['/', require('../../routes/shorts')]);
const get = (path, query = {}) => request(app).get(path).query(query);
const embeds = () => db().collection('embed-video');

let day = 0;
beforeEach(async () => {
  day += 1;
  F.pinClock(new Date(F.NOW.getTime() + day * F.DAY));
  hive.__reset();
  await F.resetFeedCaches(db());
  await embeds().insertMany([
    F.storyVideo({ owner: 'meno', permlink: 'open1' }),
    F.storyVideo({ owner: 'meno', permlink: 'club1', story_members_only: true }),
  ]);
  await db().collection('channel-memberships').insertMany([
    { channel: 'meno', member: 'fan', active: true, since: F.daysAgo(40) },
    { channel: 'meno', member: 'exfan', active: false, since: F.daysAgo(40) },
    { channel: 'other', member: 'stranger', active: true, since: F.daysAgo(40) },
  ]);
});
afterEach(() => jest.useRealTimers());

const menoRow = async (currentuser) => {
  const res = await get('/stories', currentuser ? { currentuser } : {}).expect(200);
  return res.body.creators.find((c) => c.username === 'meno');
};

describe('the stories row', () => {
  test.each([
    ['a signed-out viewer', null, 1],
    ['a viewer who is no member', 'nobody', 1],
    ['a lapsed member', 'exfan', 1],
    ['a member of another channel', 'stranger', 1],
    ['an active member', 'fan', 2],
  ])('%s sees %i of meno\'s stories', async (_l, viewer, count) => {
    expect((await menoRow(viewer)).story_count).toBe(count);
  });

  test('a creator whose only live story is members-only is not in a non-member\'s row at all', async () => {
    await embeds().insertOne(F.storyVideo({ owner: 'solo', permlink: 'only1', story_members_only: true }));
    const names = (await get('/stories', { currentuser: 'nobody' }).expect(200)).body.creators.map((c) => c.username);
    expect(names).not.toContain('solo');
  });

  test('the creator still sees their own members-only story', async () => {
    expect((await get('/stories', { currentuser: 'meno' }).expect(200)).body.currentUserHasStory).toBe(true);
  });
});

describe('the notifications (/stories/following)', () => {
  test('a member is told about it, flagged membersOnly; a follower who is no member is not', async () => {
    hive.__state.following.set('fan', ['meno']);
    hive.__state.following.set('nobody', ['meno']);
    const fan = (await get('/stories/following', { currentuser: 'fan' }).expect(200)).body.stories;
    const nobody = (await get('/stories/following', { currentuser: 'nobody' }).expect(200)).body.stories;
    expect(fan.map((s) => [s.permlink, s.membersOnly === true])).toEqual(expect.arrayContaining([['open1', false], ['club1', true]]));
    expect(nobody.map((s) => s.permlink)).toEqual(['open1']);
  });
});

describe('the creator\'s shorts tab and story viewer (/shorts/:username)', () => {
  test.each([
    ['nobody', ['open1']],
    ['exfan', ['open1']],
    ['fan', ['club1', 'open1']],
    ['meno', ['club1', 'open1']],
  ])('%s gets %j', async (viewer, permlinks) => {
    const tab = await get('/shorts/meno', { currentuser: viewer }).expect(200);
    expect(tab.body.shorts.map((s) => s.permlink).sort()).toEqual(permlinks);
    expect(tab.body.total).toBe(permlinks.length);
    const viewerRes = await get('/shorts/meno', { currentuser: viewer, story: '1' }).expect(200);
    expect(viewerRes.body.shorts.map((s) => s.permlink).sort()).toEqual(permlinks);
  });

  test('a signed-out visitor gets the open story only, and a member sees the badge', async () => {
    expect((await get('/shorts/meno').expect(200)).body.shorts.map((s) => s.permlink)).toEqual(['open1']);
    const club = (await get('/shorts/meno', { currentuser: 'fan' }).expect(200)).body.shorts.find((s) => s.permlink === 'club1');
    expect(club.membersOnly).toBe(true);
  });
});

describe('the mixed shorts feeds', () => {
  test('a members-only story is in none of them, not even for a member', async () => {
    for (const path of ['/shorts', '/shortssorted']) {
      const res = await get(path, { currentuser: 'fan' }).expect(200);
      const list = res.body.shorts || res.body.data || [];
      const permlinks = list.map((s) => s.permlink);
      expect(permlinks).toContain('open1');
      expect(permlinks).not.toContain('club1');
    }
  });
});

describe('POST /stories/register mirrors the post\'s membersOnly flag', () => {
  const post = (meta3speak) => ({
    author: 'meno',
    permlink: 'my-story',
    created: new Date(Date.now() - F.HOUR).toISOString().slice(0, 19),
    body: 'Watch https://play.3speak.tv/watch?v=meno/clip',
    json_metadata: JSON.stringify({ '3speak': meta3speak, video: { info: { author: 'meno', permlink: 'clip' } } }),
  });
  const register = () => request(app).post('/stories/register').send({ author: 'meno', permlink: 'my-story' });

  test('on, and off again when the post changes', async () => {
    await embeds().insertOne(F.shortVideo({ owner: 'meno', permlink: 'clip' }));
    hive.__state.rpc.push([{ result: post({ story: true, membersOnly: true }) }]);
    const res = await register().expect(200);
    expect(res.body.story.membersOnly).toBe(true);
    expect(await embeds().findOne({ permlink: 'clip' })).toMatchObject({ story: true, story_members_only: true });

    hive.__state.rpc.push([{ result: post({ story: true }) }]);
    const again = await register().expect(200);
    expect(again.body.story).not.toHaveProperty('membersOnly');
    expect(await embeds().findOne({ permlink: 'clip' })).not.toHaveProperty('story_members_only');
  });
});
