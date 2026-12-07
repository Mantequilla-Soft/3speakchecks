/**
 * Ask 3Speak chat bot: routes/askBot.js over services/askBot.js, against the real
 * test MongoDB (daily counters). Claude is a stand-in client; the vouch check too.
 */
jest.mock('../utils/hiveAuth', () => ({
  verifyHiveAuthority: jest.fn(async () => ({ ok: false })),
  verifyDelegateVouch: jest.fn(async ({ signature }) => ({ ok: signature === 'good' })),
}));
const request = require('supertest');
const testDb = require('./helpers/db');
const { buildApp } = require('./helpers/app');
const config = require('../utils/config');
const bot = require('../services/askBot');
const { cleanMessages } = require('../routes/askBot');

const db = testDb.use();
const app = buildApp(['/', require('../routes/askBot')]);

const DEFAULTS = {
  ASK_BOT_ENABLED: config.ASK_BOT_ENABLED,
  ASK_BOT_DAILY_PER_USER: config.ASK_BOT_DAILY_PER_USER,
  ASK_BOT_DAILY_PRO: config.ASK_BOT_DAILY_PRO,
  ASK_BOT_UNLIMITED_USERS: config.ASK_BOT_UNLIMITED_USERS,
  ASK_BOT_DAILY_TOTAL: config.ASK_BOT_DAILY_TOTAL,
  ASK_BOT_MAX_ANSWER_CHARS: config.ASK_BOT_MAX_ANSWER_CHARS,
  ASK_BOT_PER_MINUTE: config.ASK_BOT_PER_MINUTE,
};

/** A stand-in Anthropic client: the gate answers `gate`, each stream call takes the next round. */
function fakeClient({ gate = { in_scope: true }, gateStop = 'end_turn', rounds = [] } = {}) {
  const calls = { create: [], stream: [] };
  const queue = [...rounds];
  return {
    calls,
    messages: {
      create: jest.fn(async (params) => {
        calls.create.push(params);
        const text = typeof gate === 'string' ? gate : JSON.stringify(gate);
        return { stop_reason: gateStop, content: [{ type: 'text', text }] };
      }),
    },
    beta: {
      messages: {
        stream: jest.fn((params, opts) => {
          calls.stream.push(params);
          const round = queue.shift() || { events: [], stop: 'end_turn' };
          return {
            async* [Symbol.asyncIterator]() {
              if (round.throw) throw new Error(round.throw);
              for (const ev of round.events) {
                if (opts && opts.signal && opts.signal.aborted) throw new Error('Request was aborted.');
                yield ev;
              }
            },
            finalMessage: async () => ({ stop_reason: round.stop, content: [{ type: 'text', text: 'x' }] }),
          };
        }),
      },
    },
  };
}
const textEv = (text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
const toolEv = (name) => ({ type: 'content_block_start', index: 0, content_block: { type: 'mcp_tool_use', name, server_name: '3speak', input: {} } });

const body = (messages, user = 'badadib') => ({ user, signature: 'good', timestamp: Date.now(), messages });
const ask = (text, extra = {}) => body([{ role: 'user', text }], extra.user);

/** The server-sent events of a response, as objects. */
const events = (res) => res.text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));

beforeEach(() => {
  Object.assign(config, DEFAULTS, { ASK_BOT_ENABLED: true, ASK_BOT_PER_MINUTE: 10000 });
  process.env.ANTHROPIC_API_KEY = 'test-key';
  // Never a real Hive node: a fixed price line.
  bot.setPriceSource(async () => 'Witness price feed (median of the last 3.5 days): 1 HIVE = $0.2500');
});
afterEach(() => {
  Object.assign(config, DEFAULTS);
  delete process.env.ANTHROPIC_API_KEY;
  bot.setClient(null);
  bot.setPriceSource(null);
});

describe('status and gates', () => {
  test('status says whether the bot is on, with the limits', async () => {
    let res = await request(app).get('/ask-bot/status').expect(200);
    expect(res.body).toEqual({
      success: true, enabled: true, maxChars: config.ASK_BOT_MAX_CHARS, dailyLimit: 10, proDailyLimit: 50,
    });
    delete process.env.ANTHROPIC_API_KEY;
    res = await request(app).get('/ask-bot/status').expect(200);
    expect(res.body.enabled).toBe(false);
    process.env.ANTHROPIC_API_KEY = 'k';
    config.ASK_BOT_ENABLED = false;
    res = await request(app).get('/ask-bot/status').expect(200);
    expect(res.body.enabled).toBe(false);
  });

  test('off is a 404, no vouch a 401, an empty or too long question a 400; nothing is counted', async () => {
    bot.setClient(fakeClient());
    config.ASK_BOT_ENABLED = false;
    await request(app).post('/ask-bot/chat').send(ask('hi')).expect(404);
    config.ASK_BOT_ENABLED = true;
    await request(app).post('/ask-bot/chat').send({ ...ask('hi'), signature: 'bad' }).expect(401);
    let res = await request(app).post('/ask-bot/chat').send(ask('x'.repeat(config.ASK_BOT_MAX_CHARS + 1))).expect(400);
    expect(res.body.error).toBe('too_long');
    res = await request(app).post('/ask-bot/chat').send(ask('   ')).expect(400);
    expect(res.body.error).toBe('empty');
    await request(app).post('/ask-bot/chat').send(body([])).expect(400);
    await request(app).post('/ask-bot/chat').send(body('nope')).expect(400);
    await request(app).post('/ask-bot/chat').send(body([{ role: 'assistant', text: 'hi' }])).expect(400);
    expect(await db().collection('ask_bot_usage').countDocuments()).toBe(0);
  });
});

describe('answers', () => {
  test('an off-topic question gets the fixed answer and never reaches the answering model', async () => {
    const c = fakeClient({ gate: { in_scope: false } });
    bot.setClient(c);
    const res = await request(app).post('/ask-bot/chat').send(ask('Write my history homework')).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(events(res)).toEqual([{ offTopic: true }, { done: true, left: config.ASK_BOT_DAILY_PER_USER - 1 }]);
    expect(c.calls.stream).toHaveLength(0);
    // The gate is a small structured call with the question as data.
    const gate = c.calls.create[0];
    expect(gate.model).toBe('claude-haiku-5-5');
    expect(gate.output_config.format.type).toBe('json_schema');
    expect(gate.messages[0].content).toBe('<latest_message>Write my history homework</latest_message>');
  });

  test('an on-topic question streams tool calls and text, through the public MCP tools only', async () => {
    const c = fakeClient({ rounds: [{ events: [toolEv('search_videos'), textEv('Here are '), textEv('two videos.')], stop: 'end_turn' }] });
    bot.setClient(c);
    const res = await request(app).post('/ask-bot/chat').send(body([
      { role: 'assistant', text: 'Hi! Ask me about 3Speak.' }, // the intro line is dropped
      { role: 'user', text: 'What is HBD?' },
      { role: 'assistant', text: 'Hive Backed Dollars.' },
      { role: 'user', text: 'Find videos about it' },
    ])).expect(200);
    expect(events(res)).toEqual([
      { tool: 'search_videos' }, { text: 'Here are ' }, { text: 'two videos.' }, { done: true, left: config.ASK_BOT_DAILY_PER_USER - 1 },
    ]);
    const p = c.calls.stream[0];
    expect(p.messages).toEqual([
      { role: 'user', content: 'What is HBD?' },
      { role: 'assistant', content: 'Hive Backed Dollars.' },
      { role: 'user', content: 'Find videos about it' },
    ]);
    expect(p.betas).toEqual([bot.MCP_BETA]);
    expect(p.mcp_servers).toEqual([{ type: 'url', url: 'https://mcp.3speak.tv/mcp', name: '3speak' }]);
    const toolset = p.tools[0];
    expect(toolset.default_config).toEqual({ enabled: false });
    expect(Object.keys(toolset.configs)).toEqual(bot.PUBLIC_TOOLS);
    expect(toolset.configs.help_3speak).toEqual({ enabled: true });
    expect(toolset.configs.whats_new).toEqual({ enabled: true });
    // How-to and what's-new questions go to 3Speak's own help and changelog.
    expect(p.system[0].text).toMatch(/call help_3speak first/);
    expect(p.system[0].text).toMatch(/call whats_new/);
    for (const name of ['prepare_transfer', 'prepare_vote', 'prepare_comment', 'prepare_follow', 'my_feed', 'my_videos', 'whoami', 'logout']) {
      expect(toolset.configs[name]).toBeUndefined();
    }
    expect(p.system[0].cache_control).toEqual({ type: 'ephemeral' });
    // The gate saw the last exchange, so a follow-up counts.
    expect(c.calls.create[0].messages[0].content).toMatch(/<previous_question>What is HBD\?<\/previous_question>/);
  });

  test('a long answer is cut at the cap and the stream stopped', async () => {
    config.ASK_BOT_MAX_ANSWER_CHARS = 10;
    bot.setClient(fakeClient({ rounds: [{ events: [textEv('12345'), textEv('67890abc'), textEv('never sent')], stop: 'end_turn' }] }));
    const res = await request(app).post('/ask-bot/chat').send(ask('Tell me everything about Hive')).expect(200);
    const ev = events(res);
    expect(ev.filter((e) => e.text).map((e) => e.text).join('')).toBe('1234567890');
    expect(ev).toContainEqual({ cut: true });
    expect(ev[ev.length - 1].done).toBe(true);
  });

  test('max_tokens is shown as cut, a refusal as off-topic, a failure as an error', async () => {
    bot.setClient(fakeClient({ rounds: [{ events: [textEv('Hive is')], stop: 'max_tokens' }] }));
    let ev = events(await request(app).post('/ask-bot/chat').send(ask('What is Hive?')));
    expect(ev).toContainEqual({ cut: true });

    bot.setClient(fakeClient({ rounds: [{ events: [], stop: 'refusal' }] }));
    ev = events(await request(app).post('/ask-bot/chat').send(ask('What is Hive?')));
    expect(ev[0]).toEqual({ offTopic: true });

    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    bot.setClient(fakeClient({ rounds: [{ throw: 'MCP server down' }] }));
    ev = events(await request(app).post('/ask-bot/chat').send(ask('What is Hive?')));
    expect(ev[0]).toEqual({ error: 'failed' });
    expect(err).toHaveBeenCalled();
  });

  test('a paused turn is resumed with the paused content', async () => {
    const c = fakeClient({ rounds: [
      { events: [toolEv('witnesses')], stop: 'pause_turn' },
      { events: [textEv('Top witness: x.')], stop: 'end_turn' },
    ] });
    bot.setClient(c);
    const ev = events(await request(app).post('/ask-bot/chat').send(ask('Who are the top witnesses?')));
    expect(ev.map((e) => e.text).filter(Boolean)).toEqual(['Top witness: x.']);
    expect(c.calls.stream).toHaveLength(2);
    expect(c.calls.stream[1].messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'x' }] });
  });
});

describe('daily limits', () => {
  test('each account has its own daily limit; a refused question is not counted', async () => {
    config.ASK_BOT_DAILY_PER_USER = 2;
    bot.setClient(fakeClient({ gate: { in_scope: false } }));
    expect(events(await request(app).post('/ask-bot/chat').send(ask('hi'))).pop()).toEqual({ done: true, left: 1 });
    expect(events(await request(app).post('/ask-bot/chat').send(ask('hi'))).pop()).toEqual({ done: true, left: 0 });
    const res = await request(app).post('/ask-bot/chat').send(ask('hi')).expect(429);
    expect(res.body).toEqual({ success: false, error: 'daily_limit', limit: 2, pro: false, proLimit: config.ASK_BOT_DAILY_PRO });
    await request(app).post('/ask-bot/chat').send(ask('hi', { user: 'meno' })).expect(200);
    const day = new Date().toISOString().slice(0, 10);
    const row = await db().collection('ask_bot_usage').findOne({ _id: `${day}|badadib` });
    expect(row).toMatchObject({ user: 'badadib', day, n: 2 });
    expect(row).not.toHaveProperty('question');
  });

  test('3Speak Pro members get ASK_BOT_DAILY_PRO a day; a lapsed day pass is free again', async () => {
    config.ASK_BOT_DAILY_PER_USER = 1;
    config.ASK_BOT_DAILY_PRO = 3;
    bot.setClient(fakeClient({ gate: { in_scope: false } }));
    await db().collection('embed-users').insertMany([
      { username: 'badadib', premium: true },
      { username: 'meno', premium: true, premium_source: 'points', premium_expires_at: new Date(Date.now() - 60 * 1000) },
    ]);
    expect(events(await request(app).post('/ask-bot/chat').send(ask('hi'))).pop()).toEqual({ done: true, left: 2 });
    await request(app).post('/ask-bot/chat').send(ask('hi')).expect(200);
    await request(app).post('/ask-bot/chat').send(ask('hi')).expect(200);
    const res = await request(app).post('/ask-bot/chat').send(ask('hi')).expect(429);
    expect(res.body).toEqual({ success: false, error: 'daily_limit', limit: 3, pro: true, proLimit: 3 });

    expect(events(await request(app).post('/ask-bot/chat').send(ask('hi', { user: 'meno' }))).pop()).toEqual({ done: true, left: 0 });
    expect((await request(app).post('/ask-bot/chat').send(ask('hi', { user: 'meno' })).expect(429)).body.pro).toBe(false);
  });

  test('ASK_BOT_UNLIMITED_USERS (tibfox by default) have no daily limit, but the total still counts them', async () => {
    expect(config.ASK_BOT_UNLIMITED_USERS).toEqual(['tibfox']);
    config.ASK_BOT_DAILY_PER_USER = 1;
    config.ASK_BOT_DAILY_PRO = 1;
    bot.setClient(fakeClient({ gate: { in_scope: false } }));
    for (let i = 0; i < 3; i += 1) {
      expect(events(await request(app).post('/ask-bot/chat').send(ask('hi', { user: 'tibfox' }))).pop()).toEqual({ done: true, left: null });
    }
    const day = new Date().toISOString().slice(0, 10);
    expect((await db().collection('ask_bot_usage').findOne({ _id: `${day}|*` })).n).toBe(3);
    config.ASK_BOT_DAILY_TOTAL = 3;
    expect((await request(app).post('/ask-bot/chat').send(ask('hi', { user: 'tibfox' })).expect(503)).body.error).toBe('busy');
    // Everyone else keeps the limit.
    config.ASK_BOT_DAILY_TOTAL = 100;
    await request(app).post('/ask-bot/chat').send(ask('hi')).expect(200);
    await request(app).post('/ask-bot/chat').send(ask('hi')).expect(429);
  });

  test('past the total for everyone the bot is busy, and neither counter moves', async () => {
    config.ASK_BOT_DAILY_TOTAL = 1;
    bot.setClient(fakeClient({ gate: { in_scope: false } }));
    await request(app).post('/ask-bot/chat').send(ask('hi')).expect(200);
    const res = await request(app).post('/ask-bot/chat').send(ask('hi', { user: 'meno' })).expect(503);
    expect(res.body.error).toBe('busy');
    const day = new Date().toISOString().slice(0, 10);
    expect((await db().collection('ask_bot_usage').findOne({ _id: `${day}|meno` })).n).toBe(0);
    expect((await db().collection('ask_bot_usage').findOne({ _id: `${day}|*` })).n).toBe(1);
  });
});

describe('per IP', () => {
  test('more than ASK_BOT_PER_MINUTE questions a minute from one address are refused', async () => {
    config.ASK_BOT_PER_MINUTE = 1;
    bot.setClient(fakeClient({ gate: { in_scope: false } }));
    const from = (ip) => request(app).post('/ask-bot/chat').set('X-Forwarded-For', ip);
    await from('203.0.113.7').send(ask('hi')).expect(200);
    const res = await from('203.0.113.7').send(ask('hi')).expect(429);
    await from('203.0.113.8').send(ask('hi')).expect(200);
    expect(res.body.error).toBe('rate_limited');
  });
});

describe('the topic gate', () => {
  test('fails closed on a refusal or an unreadable answer', async () => {
    bot.setClient(fakeClient({ gate: { in_scope: true }, gateStop: 'refusal' }));
    expect(await bot.topicGate('What is Hive?')).toBe(false);
    bot.setClient(fakeClient({ gate: 'not json' }));
    expect(await bot.topicGate('What is Hive?')).toBe(false);
    bot.setClient(fakeClient({ gate: { in_scope: true } }));
    expect(await bot.topicGate('What is Hive?', { question: 'q'.repeat(400), answer: 'a' })).toBe(true);
  });

  test('without a client set, one SDK client is made from the environment and kept', () => {
    bot.setClient(null);
    const c = bot.getClient();
    expect(typeof c.messages.create).toBe('function');
    expect(bot.getClient()).toBe(c);
  });
});

describe('the HIVE price', () => {
  test('every answer gets the price block after the cached prompt; none from the nodes says so', async () => {
    const fake = fakeClient();
    bot.setClient(fake);
    bot.setPriceSource(async () => 'Witness price feed (median of the last 3.5 days): 1 HIVE = $0.2500');
    await bot.answer({ messages: [{ role: 'user', content: 'HIVE price?' }] });
    const [cached, prices] = fake.calls.stream[0].system;
    expect(cached.cache_control).toEqual({ type: 'ephemeral' });
    expect(prices.cache_control).toBeUndefined();
    expect(prices.text).toMatch(/^Price data\. As of \d{4}-\d\d-\d\d \d\d:\d\d UTC:\n.*1 HIVE = \$0\.2500/);

    bot.setPriceSource(async () => null);
    await bot.answer({ messages: [{ role: 'user', content: 'HIVE price?' }] });
    expect(fake.calls.stream[1].system[1].text).toMatch(/Not available right now/);
    bot.setPriceSource(async () => { throw new Error('nodes down'); });
    await bot.answer({ messages: [{ role: 'user', content: 'HIVE price?' }] });
    expect(fake.calls.stream[2].system[1].text).toMatch(/Not available right now/);
  });

  test('the price is fetched once per 2 minutes', async () => {
    const source = jest.fn(async () => 'line');
    bot.setPriceSource(source);
    const t0 = Date.UTC(2026, 11, 7, 12, 0);
    expect(await bot.hivePrices(t0)).toBe('As of 2026-12-07 12:00 UTC:\nline');
    await bot.hivePrices(t0 + 119000);
    expect(source).toHaveBeenCalledTimes(1);
    await bot.hivePrices(t0 + 121000);
    expect(source).toHaveBeenCalledTimes(2);
  });

  test('reads the witness feed and the internal market from the nodes', async () => {
    const hive = require('../utils/hive');
    const spy = jest.spyOn(hive, 'hiveRpcBatch').mockResolvedValueOnce([
      { result: { base: '0.250 HBD', quote: '1.000 HIVE' } },
      { result: { latest: '0.2612', percent_change: '-4.53', hive_volume: '304338.974 HIVE' } },
    ]).mockResolvedValueOnce([{ result: { base: '0.000 HBD', quote: '1.000 HIVE' } }, { result: { latest: '0.31', percent_change: '2' } }])
      .mockResolvedValueOnce([]);
    expect(await bot.fetchHivePrices()).toBe('Witness price feed (median of the last 3.5 days): 1 HIVE = $0.2500\n'
      + 'Hive internal market, last trade: 1 HIVE = 0.2612 HBD, -4.5% in 24 hours, 24 hour volume 304,339 HIVE');
    expect(await bot.fetchHivePrices()).toBe('Hive internal market, last trade: 1 HIVE = 0.3100 HBD, +2.0% in 24 hours');
    expect(await bot.fetchHivePrices()).toBeNull();
    spy.mockRestore();
  });

  test('the prompts let HIVE and HBD price questions in, but no advice or predictions', () => {
    expect(bot.GATE_SYSTEM).toMatch(/current price of HIVE or HBD .* in scope/);
    expect(bot.GATE_SYSTEM).toMatch(/investment advice, price predictions/);
    expect(bot.SYSTEM).toMatch(/No financial or investment advice, no price predictions/);
  });
});

describe('cleanMessages', () => {
  test('keeps plain alternating turns, the newest of a repeated side, within the history size', () => {
    const out = cleanMessages([
      { role: 'user', text: 'a' }, { role: 'user', text: 'a again' }, { role: 'assistant', text: 'b' },
      { role: 'system', text: 'counts as user' }, { role: 'assistant', text: '' }, { role: 'user', text: 'q' },
    ]);
    expect(out.messages).toEqual([
      { role: 'user', content: 'a again' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'q' },
    ]);
    expect(out.previous).toEqual({ question: 'a again', answer: 'b' });
    expect(cleanMessages([{ role: 'user', text: 'only' }])).toEqual({ question: 'only', messages: [{ role: 'user', content: 'only' }], previous: null });
    expect(cleanMessages([null, { role: 'user', text: 'q' }]).messages).toEqual([{ role: 'user', content: 'q' }]);
  });
});
