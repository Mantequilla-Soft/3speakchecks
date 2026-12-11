/**
 * utils/adVideoExists.js: is there a video behind an ad session's owner/permlink?
 */
jest.mock('../../utils/hive', () => ({ ...jest.requireActual('../../utils/hive'), hiveRpcBatch: jest.fn() }));

const testDb = require('../helpers/db');
const { hiveRpcBatch } = require('../../utils/hive');
const { videoExists, clearVideoExistsCache } = require('../../utils/adVideoExists');

const db = testDb.use();

const post = (author) => async (batch) => batch.map((r) => ({ id: r.id, result: { author: author ?? r.params[0], permlink: r.params[1] } }));
const noPost = async (batch) => batch.map((r) => ({ id: r.id, result: { author: '', permlink: '' } }));

beforeEach(() => {
  clearVideoExistsCache();
  hiveRpcBatch.mockReset();
  hiveRpcBatch.mockImplementation(noPost);
  delete process.env.AD_REQUIRE_KNOWN_VIDEO;
});

describe('a video of ours', () => {
  test('an embed upload, found without asking the chain', async () => {
    await db().collection('embed-video').insertOne({ owner: 'alice', permlink: 'abc12345' });
    expect(await videoExists('alice', 'abc12345')).toBe(true);
    expect(hiveRpcBatch).not.toHaveBeenCalled();
  });

  test('an embed upload by the coordinates of its Hive post', async () => {
    await db().collection('embed-video').insertOne({ owner: 'alice', permlink: 'abc12345', hive_author: 'alice', hive_permlink: 'my-post' });
    expect(await videoExists('alice', 'my-post')).toBe(true);
    expect(hiveRpcBatch).not.toHaveBeenCalled();
  });

  test('a legacy upload', async () => {
    await db().collection('videos').insertOne({ owner: 'bob', permlink: 'old-one' });
    expect(await videoExists('bob', 'old-one')).toBe(true);
    expect(hiveRpcBatch).not.toHaveBeenCalled();
  });

  test('the same permlink under another name is not it', async () => {
    await db().collection('embed-video').insertOne({ owner: 'alice', permlink: 'abc12345' });
    expect(await videoExists('mallory', 'abc12345')).toBe(false);
  });
});

describe('no row of ours: the chain decides', () => {
  test('a post on chain exists', async () => {
    hiveRpcBatch.mockImplementation(post());
    expect(await videoExists('carol', 'posted-elsewhere')).toBe(true);
    expect(hiveRpcBatch.mock.calls[0][0][0]).toMatchObject({ method: 'condenser_api.get_content', params: ['carol', 'posted-elsewhere'] });
  });

  test('no such post: false', async () => {
    expect(await videoExists('mallory', 'made-up')).toBe(false);
  });

  test("no such post, as today's nodes say it (an assertion error): false", async () => {
    hiveRpcBatch.mockImplementation(async (batch) => batch.map((r) => ({
      id: r.id, error: { code: -32602, message: `Assert Exception:Post ${r.params[0]}/${r.params[1]} does not exist` },
    })));
    expect(await videoExists('mallory', 'made-up')).toBe(false);
  });

  test.each([
    ['every endpoint failed', async () => []],
    ['an error answer', async (batch) => batch.map((r) => ({ id: r.id, error: { code: -32000, message: 'busy' } }))],
    ['a thrown error', async () => { throw new Error('boom'); }],
  ])('%s: unknown (null), and not remembered', async (_label, impl) => {
    hiveRpcBatch.mockImplementation(impl);
    expect(await videoExists('carol', 'x1')).toBeNull();
    hiveRpcBatch.mockImplementation(post());
    expect(await videoExists('carol', 'x1')).toBe(true);
  });

  test('answers are remembered: one chain lookup for many playbacks', async () => {
    hiveRpcBatch.mockImplementation(post());
    await videoExists('carol', 'busy-video');
    await videoExists('carol', 'busy-video');
    await videoExists('carol', 'busy-video');
    expect(hiveRpcBatch).toHaveBeenCalledTimes(1);
  });
});

test('no owner or permlink is never a video', async () => {
  expect(await videoExists('', 'abc')).toBe(false);
  expect(await videoExists('alice', '')).toBe(false);
});

test('AD_REQUIRE_KNOWN_VIDEO=false turns the check off', async () => {
  process.env.AD_REQUIRE_KNOWN_VIDEO = 'false';
  expect(await videoExists('mallory', 'made-up')).toBe(true);
  expect(hiveRpcBatch).not.toHaveBeenCalled();
});
