/**
 * Speaky AI (was Ask 3Speak), the chat bot (services/askBot.js does the talking to Claude).
 *
 * GET  /ask-bot/status  { enabled, maxChars, dailyLimit, proDailyLimit }: the
 *                       frontend shows the bot button only when enabled.
 * POST /ask-bot/chat    { user, signature, timestamp, messages: [{ role, text }] }
 *                       with the session vouch (utils/progressVouch.js): signed-in
 *                       accounts only. Answers as server-sent events, one JSON per
 *                       `data:` line:
 *                         { tool: 'search_videos' }  a tool is being called
 *                         { text: '...' }            the next piece of the answer
 *                         { offTopic: true }         not about 3Speak, Hive or Magi
 *                         { cut: true }              the answer hit the length cap
 *                         { error: 'failed' }        Claude or the MCP server failed
 *                         { done: true, left: 17 }   the end, questions left today (null: no limit)
 *
 * Limits: a question of at most ASK_BOT_MAX_CHARS (longer is refused, not cut), the
 * last ASK_BOT_HISTORY messages as context, ASK_BOT_DAILY_PER_USER questions per
 * account (ASK_BOT_DAILY_PRO for 3Speak Pro members, a Pro perk; none for the
 * ASK_BOT_UNLIMITED_USERS, who still count towards the total) and
 * ASK_BOT_DAILY_TOTAL for everyone per UTC day (the cost ceiling), and
 * ASK_BOT_PER_MINUTE a minute per IP. Only the daily counters are stored, never the questions.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../utils/db');
const { clientIp } = require('../utils/clientIp');
const { proveProgressUser } = require('../utils/progressVouch');
const { isPro } = require('../utils/publishQuota');
const bot = require('../services/askBot');
const config = require('../utils/config');

const { ipKeyGenerator } = rateLimit;
const router = express.Router();
const USAGE_TTL_DAYS = 2;
const TOTAL_KEY = '*';

const enabled = () => config.ASK_BOT_ENABLED && !!process.env.ANTHROPIC_API_KEY;

const limiter = rateLimit({
  windowMs: 60 * 1000, max: () => config.ASK_BOT_PER_MINUTE, standardHeaders: false, legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(clientIp(req) || ''), validate: { xForwardedForHeader: false, ip: false },
  message: { success: false, error: 'rate_limited' },
});

const usage = () => getDb().collection(config.ASK_BOT_USAGE_COLLECTION);
let indexesEnsured = false;
async function ensureIndexes() {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    await usage().createIndex({ user: 1 });
    await usage().createIndex({ at: 1 }, { expireAfterSeconds: USAGE_TTL_DAYS * 86400 });
  } catch (err) {
    indexesEnsured = false;
    console.error('[askBot] index setup failed:', err && err.message);
  }
}

const today = () => new Date().toISOString().slice(0, 10);

/** Count one question for `key` today; the count after it. */
async function bump(key, day) {
  const doc = await usage().findOneAndUpdate(
    { _id: `${day}|${key}` },
    { $inc: { n: 1 }, $setOnInsert: { user: key, day, at: new Date() } },
    { upsert: true, returnDocument: 'after' },
  );
  return doc.n;
}
const unbump = (key, day) => usage().updateOne({ _id: `${day}|${key}` }, { $inc: { n: -1 } });

/**
 * Plain-text turns, oldest first, alternating and ending with the question.
 * Null when the last message is not a usable question.
 */
function cleanMessages(raw) {
  if (!Array.isArray(raw) || !raw.length) return { error: 'empty' };
  const items = raw.slice(-40).map((m) => ({
    role: m && m.role === 'assistant' ? 'assistant' : 'user',
    text: typeof (m && m.text) === 'string' ? m.text.trim() : '',
  }));
  const last = items[items.length - 1];
  if (last.role !== 'user' || !last.text) return { error: 'empty' };
  if (last.text.length > config.ASK_BOT_MAX_CHARS) return { error: 'too_long' };

  const history = [];
  for (const m of items.slice(0, -1).slice(-config.ASK_BOT_HISTORY)) {
    if (!m.text) continue;
    const limit = m.role === 'user' ? config.ASK_BOT_MAX_CHARS : config.ASK_BOT_MAX_ANSWER_CHARS;
    const text = m.text.slice(0, limit);
    // Two in a row from the same side (a failed answer, a retried question): keep the later one.
    if (history.length && history[history.length - 1].role === m.role) history.pop();
    history.push({ role: m.role, text });
  }
  while (history.length && history[0].role !== 'user') history.shift();
  if (history.length && history[history.length - 1].role === 'user') history.pop();

  let previous = null;
  if (history.length >= 2) {
    previous = { question: history[history.length - 2].text, answer: history[history.length - 1].text };
  }
  const messages = [...history, { role: 'user', text: last.text }]
    .map((m) => ({ role: m.role, content: m.text }));
  return { question: last.text, messages, previous };
}

router.get('/ask-bot/status', (_req, res) => {
  res.json({
    success: true,
    enabled: enabled(),
    maxChars: config.ASK_BOT_MAX_CHARS,
    dailyLimit: config.ASK_BOT_DAILY_PER_USER,
    proDailyLimit: config.ASK_BOT_DAILY_PRO,
  });
});

router.post('/ask-bot/chat', limiter, express.json({ limit: '32kb' }), async (req, res) => {
  if (!enabled()) return res.status(404).json({ success: false, error: 'off' });
  const user = await proveProgressUser(req.body);
  if (!user) return res.status(401).json({ success: false, error: 'sign_in' });
  const input = cleanMessages(req.body.messages);
  if (input.error) return res.status(400).json({ success: false, error: input.error });

  await ensureIndexes();
  // ASK_BOT_UNLIMITED_USERS have no daily limit of their own; 3Speak Pro members
  // get more questions a day. A database error counts as free.
  const unlimited = config.ASK_BOT_UNLIMITED_USERS.includes(user);
  const pro = unlimited ? false : await isPro(getDb(), user).catch(() => false);
  const limit = pro ? config.ASK_BOT_DAILY_PRO : config.ASK_BOT_DAILY_PER_USER;
  const day = today();
  const mine = await bump(user, day);
  if (!unlimited && mine > limit) {
    await unbump(user, day);
    return res.status(429).json({
      success: false, error: 'daily_limit', limit, pro, proLimit: config.ASK_BOT_DAILY_PRO,
    });
  }
  const total = await bump(TOTAL_KEY, day);
  if (total > config.ASK_BOT_DAILY_TOTAL) {
    await Promise.all([unbump(user, day), unbump(TOTAL_KEY, day)]);
    return res.status(503).json({ success: false, error: 'busy' });
  }
  const left = unlimited ? null : limit - mine;

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const send = (obj) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`); };

  const abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });

  try {
    const inScope = await bot.topicGate(input.question, input.previous);
    if (!inScope) {
      send({ offTopic: true });
    } else {
      let shown = 0;
      let cut = false;
      try {
        const out = await bot.answer({
          messages: input.messages,
          signal: abort.signal,
          onTool: (name) => send({ tool: name }),
          onText: (delta) => {
            if (cut) return;
            const room = config.ASK_BOT_MAX_ANSWER_CHARS - shown;
            if (delta.length > room) {
              send({ text: delta.slice(0, Math.max(room, 0)) });
              cut = true;
              abort.abort();
              return;
            }
            shown += delta.length;
            send({ text: delta });
          },
        });
        if (out.stopReason === 'refusal') send({ offTopic: true });
        else if (out.stopReason === 'max_tokens') cut = true;
      } catch (err) {
        if (!cut) throw err;
      }
      if (cut) send({ cut: true });
    }
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error('[askBot] answer failed:', err && err.message);
      send({ error: 'failed' });
    }
  }
  send({ done: true, left });
  return res.end();
});

module.exports = router;
module.exports.cleanMessages = cleanMessages;
