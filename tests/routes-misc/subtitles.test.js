/**
 * Captions: an author correcting their own video's captions (routes/subtitleEdit.js)
 * and the same-origin SRT proxy (routes/subtitleProxy.js).
 *
 * The IPFS node next door is a local stub. The public gateways are never reached:
 * fetch is wrapped so a test decides what each gateway answers, and the proxy's
 * CID check is shown to stop it from fetching anything but a bare CID.
 */
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const testDb = require('../helpers/db');
const { buildApp } = require('../helpers/app');
const { hiveAccount, fakeHiveChain } = require('../helpers/hive');
const { pinClock, NOW, startStub } = require('./_fixtures');

const db = testDb.use();
const T = NOW.getTime();

const alice = hiveAccount('alice', { postingDelegates: ['threespeak', 'peakd.app'] });
const mallory = hiveAccount('mallory');
const threespeak = hiveAccount('threespeak');
const peakd = hiveAccount('peakd.app');
const busy = hiveAccount('busy-author');
// Its own account for the uploader tests: the 60-saves brake counts per author
const carol = hiveAccount('carol', { postingDelegates: ['threespeak'] });

// ── the IPFS node stub ───────────────────────────────────────────────────────
const ipfs = {
  added: [],          // { query, body } of every /api/v0/add
  nextHash: null,     // the CID the next add answers with
  addStatus: 200,
  onAdd: null,        // runs before the add answers (to simulate a concurrent edit)
  cat: {},            // cid -> text the node holds
  catStatus: 200,
};
let ipfsStub;
let app;
let E; // subtitleEdit._test

beforeAll(async () => {
  ipfsStub = await startStub((a) => {
    a.post('/api/v0/add', express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
      ipfs.added.push({ query: req.query, body: req.body.toString('utf8') });
      if (ipfs.onAdd) await ipfs.onAdd();
      if (ipfs.addStatus !== 200) return res.status(ipfs.addStatus).end();
      return res.json(ipfs.nextHash === undefined ? {} : { Hash: ipfs.nextHash || `QmNew${ipfs.added.length}` });
    });
    a.post('/api/v0/cat', (req, res) => {
      if (ipfs.catStatus !== 200) return res.status(ipfs.catStatus).end();
      const text = ipfs.cat[req.query.arg];
      return text === undefined ? res.status(404).end() : res.type('text/plain').send(text);
    });
  });
  process.env.IPFS_API_URL = `${ipfsStub.url}/`;
  app = buildApp(['/', require('../../routes/subtitleEdit')], ['/', require('../../routes/subtitleProxy')]);
  E = require('../../routes/subtitleEdit')._test;
});
afterAll(() => ipfsStub.close());

beforeEach(() => {
  Object.assign(ipfs, { added: [], nextHash: null, addStatus: 200, onAdd: null, cat: {}, catStatus: 200 });
  ipfsStub.seen.length = 0;
});

describe('SRT building (pure helpers)', () => {
  test.each([
    [0, '00:00:00,000'],
    [1.5, '00:00:01,500'],
    [3661.0456, '01:01:01,046'],
    [-3, '00:00:00,000'],
  ])('srtTime(%p) is %p', (s, out) => {
    expect(E.srtTime(s)).toBe(out);
  });

  test('cue text is plain: no tags, no control characters, two trimmed lines at most, 500 characters', () => {
    expect(E.cleanText('<b>Hi</b> <script>x</script>there')).toBe('Hi xthere');
    expect(E.cleanText('a\u0000b\u0007c')).toBe('abc');
    expect(E.cleanText('  one \n\n two \r\n three ')).toBe('one\ntwo');
    expect(E.cleanText('y'.repeat(900))).toHaveLength(500);
  });

  test('cuesToSrt numbers the blocks and ends every block with a blank line', () => {
    expect(E.cuesToSrt([{ start: 0, end: 1, text: 'A' }, { start: 1, end: 2.25, text: 'B' }]))
      .toBe('1\n00:00:00,000 --> 00:00:01,000\nA\n\n2\n00:00:01,000 --> 00:00:02,250\nB\n\n');
  });

  test.each([
    ['not a list', 'x'],
    ['an empty list', []],
    ['more than 6000 cues', Array.from({ length: 6001 }, () => ({ start: 0, end: 1, text: 'a' }))],
    ['a start that is not a number', [{ start: 'soon', end: 1, text: 'a' }]],
    ['a negative start', [{ start: -1, end: 1, text: 'a' }]],
    ['an end before the start', [{ start: 5, end: 4, text: 'a' }]],
    ['an end past 24 hours', [{ start: 0, end: 24 * 3600 + 1, text: 'a' }]],
    ['only emptied lines', [{ start: 0, end: 1, text: '  ' }, { start: 1, end: 2, text: '<i></i>' }]],
  ])('validCues refuses %s', (_label, cues) => {
    expect(E.validCues(cues)).toBeNull();
  });

  test('validCues drops emptied lines and keeps the rest', () => {
    expect(E.validCues([{ start: 0, end: 1, text: 'keep' }, { start: 1, end: 2, text: '' }, { start: 2, end: 3 }]))
      .toEqual([{ start: 0, end: 1, text: 'keep' }]);
  });
});

describe('POST /subtitles/edit', () => {
  const CUES = [{ start: 0, end: 2, text: 'Hello <b>world</b>' }, { start: 2, end: 4.5, text: 'Second line' }];
  const srtOf = (cues) => E.cuesToSrt(E.validCues(cues));
  const shaOf = (cues) => crypto.createHash('sha256').update(srtOf(cues), 'utf8').digest('hex');

  function editRequest({ signer = alice, author = 'alice', permlink = 'my-video', lang = 'en', cues = CUES, timestamp = T } = {}, signFor = {}) {
    const m = { author, permlink, lang, sha: shaOf(cues), timestamp, ...signFor };
    return { author, permlink, lang, cues, timestamp, signature: signer.sign(E.editMessage(m.author, m.permlink, m.lang, m.sha, m.timestamp)) };
  }
  const send = (body) => request(app).post('/subtitles/edit').send(body);
  const row = () => db().collection('subtitles').findOne({ author: 'alice', permlink: 'my-video' });

  beforeEach(async () => {
    pinClock(NOW);
    fakeHiveChain([alice, mallory, threespeak, peakd, busy, carol]);
    await db().collection('subtitles').insertOne({ author: 'alice', permlink: 'my-video', subtitles: { en: 'QmOldEn', es: 'QmOldEs' } });
  });
  afterEach(() => jest.useRealTimers());

  describe('input', () => {
    test.each([
      ['an invalid author', { author: 'Not Valid' }],
      ['a permlink with a dot', { permlink: 'a.b' }],
      ['a language that would be a nested key', { lang: 'en.x' }],
      ['a language that is an operator', { lang: '$set' }],
      ['no language', { lang: '' }],
    ])('400 for %s', async (_label, change) => {
      await send({ ...editRequest(), ...change }).expect(400, { success: false, error: 'invalid author, permlink or language' });
    });

    test('400 for captions that do not validate', async () => {
      await send({ ...editRequest(), cues: [{ start: 3, end: 1, text: 'x' }] }).expect(400, { success: false, error: 'invalid captions' });
      expect(ipfs.added).toHaveLength(0);
    });

    test('413 for captions over 1 MB once rebuilt', async () => {
      // Mounted without a global JSON parser so the route's own 2 MB body limit
      // applies (see the BUG test below for what server.js does instead).
      const bare = express().use('/', require('../../routes/subtitleEdit'));
      const big = Array.from({ length: 2500 }, (_, i) => ({ start: i, end: i + 1, text: 'z'.repeat(480) }));
      await request(bare).post('/subtitles/edit').send({ ...editRequest(), cues: big }).expect(413, { success: false, error: 'captions too large' });
      expect(ipfs.added).toHaveLength(0);
    });

    // BUG (server.js:83 with routes/subtitleEdit.js:122): server.js parses every JSON
    // body first with express.json() at its default 100 kB limit, so the route's own
    // express.json({ limit: '2mb' }) never runs. Captions of a long video (here
    // 1500 cues, about 200 kB) are refused with 413 before the route sees them.
    test('captions between 100 kB and 1 MB can be saved through the server.js middleware stack', async () => {
      const long = Array.from({ length: 1500 }, (_, i) => ({ start: i, end: i + 1, text: `line ${i} `.padEnd(90, 'x') }));
      await send(editRequest({ cues: long })).expect(200);
    });

    // SECURITY, denial of service (routes/subtitleEdit.js:85 and :124-126): input is
    // read outside any try/catch in an async handler. Express 4 does not catch a
    // rejected handler promise and server.js installs no unhandledRejection handler,
    // so on Node 22 the whole checker process exits. No signature is needed: a cue
    // of null, or an object with a non-callable toString where a string is expected,
    // is enough. Correct behaviour is a 400.
    test.each([
      ['a null cue', { author: 'alice', permlink: 'my-video', lang: 'en', cues: [null] }],
      ['an author object that cannot become a string', { author: { toString: 1 }, permlink: 'my-video', lang: 'en', cues: CUES }],
      ['a language object that cannot become a string', { author: 'alice', permlink: 'my-video', lang: { toString: 1 }, cues: CUES }],
    ])('%s is a 400, not an unhandled rejection that kills the process', async (_label, body) => {
      await send(body).timeout(2000).expect(400);
    });
  });

  describe('who may edit', () => {
    test('401 without a signature, with the message to sign (it carries the SRT hash)', async () => {
      const res = await send({ author: 'alice', permlink: 'my-video', lang: 'en', cues: CUES }).expect(401);
      expect(res.body.expected_message).toBe(`3speak-captions|edit|alice|my-video|en|${shaOf(CUES)}|<ms>`);
    });

    test('401 for an expired signature', async () => {
      await send(editRequest({ timestamp: T - 6 * 60 * 1000 })).expect(401, { success: false, error: 'timestamp out of tolerance' });
    });

    test('a viewer cannot replace the author captions', async () => {
      await send(editRequest({ signer: mallory })).expect(401, { success: false, error: 'Invalid signature' });
      expect(ipfs.added).toHaveLength(0);
      expect((await row()).subtitles.en).toBe('QmOldEn');
    });

    test('a valid signature for your own account cannot reach another author captions', async () => {
      // it lands on mallory's own (new) row, never on alice's
      await send(editRequest({ signer: mallory, author: 'mallory' })).expect(200);
      expect((await row()).subtitles.en).toBe('QmOldEn');
      expect((await db().collection('subtitles').findOne({ author: 'mallory' })).subtitles).toEqual({ en: 'QmNew1' });
    });

    test.each([
      ['other text', { sha: 'f'.repeat(64) }],
      ['another language', { lang: 'es' }],
      ['another video', { permlink: 'other-video' }],
      ['another time', { timestamp: T - 1 }],
    ])('a signature made for %s is refused', async (_label, signFor) => {
      await send(editRequest({}, signFor)).expect(401);
      expect(ipfs.added).toHaveLength(0);
    });

    test('a third-party delegate the author granted (peakd.app) is refused', async () => {
      await send(editRequest({ signer: peakd })).expect(401);
    });

    test('404 when the author is not a Hive account', async () => {
      await send(editRequest({ signer: mallory, author: 'ghost-user' })).expect(404, { success: false, error: 'Hive account not found' });
    });

    test('a garbage signature is a 401', async () => {
      await send({ ...editRequest(), signature: 'zzz' }).expect(401);
    });
  });

  describe('saving', () => {
    test('stores the rebuilt SRT pinned on IPFS and records who replaced what', async () => {
      const res = await send(editRequest()).expect(200);
      expect(res.body).toEqual({ success: true, cid: 'QmNew1' });

      expect(ipfs.added).toHaveLength(1);
      expect(ipfs.added[0].query).toEqual({ pin: 'true', 'cid-version': '0' });
      expect(ipfs.added[0].body).toContain(srtOf(CUES));
      expect(ipfs.added[0].body).not.toContain('<b>');

      const saved = await row();
      expect(saved.subtitles).toEqual({ en: 'QmNew1', es: 'QmOldEs' });
      expect(saved.subtitle_edits.en).toEqual({
        by: 'alice', signedBy: 'alice', at: NOW, lines: 2, history: [{ cid: 'QmOldEn', replacedAt: NOW }],
      });
    });

    test('@threespeak signing for the author is recorded as the signer', async () => {
      await send(editRequest({ signer: threespeak })).expect(200);
      expect((await row()).subtitle_edits.en).toMatchObject({ by: 'alice', signedBy: 'threespeak' });
    });

    test('each edit puts the replaced file first in a history capped at 20', async () => {
      const old = Array.from({ length: 20 }, (_, i) => ({ cid: `QmH${i}`, replacedAt: NOW }));
      await db().collection('subtitles').updateOne({ author: 'alice' }, { $set: { 'subtitle_edits.en': { history: old } } });
      await send(editRequest()).expect(200);
      const { history } = (await row()).subtitle_edits.en;
      expect(history).toHaveLength(20);
      expect(history[0].cid).toBe('QmOldEn');
      expect(history[19].cid).toBe('QmH18');
    });

    test('saving unchanged captions (same CID) changes nothing', async () => {
      ipfs.nextHash = 'QmOldEn';
      await send(editRequest()).expect(200, { success: true, cid: 'QmOldEn', unchanged: true });
      expect(await row()).not.toHaveProperty('subtitle_edits');
    });

    describe('the author adding a language (the shorts editor\'s captions)', () => {
      test('a new language on a video with captions: stored pinned, marked as the author\'s, others untouched', async () => {
        const res = await send(editRequest({ lang: 'de' })).expect(200);
        expect(res.body).toEqual({ success: true, cid: 'QmNew1', created: true });
        expect(ipfs.added).toHaveLength(1);
        const saved = await row();
        expect(saved.subtitles).toEqual({ en: 'QmOldEn', es: 'QmOldEs', de: 'QmNew1' });
        expect(saved.subtitle_edits.de).toEqual({ by: 'alice', signedBy: 'alice', at: NOW, lines: 2, created: true, history: [] });
      });

      test('a video without any captions gets its row, burnt-in captions are marked so', async () => {
        await send({ ...editRequest({ permlink: 'new-short' }), burnedIn: true }).expect(200);
        const saved = await db().collection('subtitles').findOne({ author: 'alice', permlink: 'new-short' });
        expect(saved.subtitles).toEqual({ en: 'QmNew1' });
        expect(saved.subtitle_edits.en).toMatchObject({ by: 'alice', created: true, burnedIn: true });
        expect(await db().collection('subtitles').countDocuments({ author: 'alice', permlink: 'new-short' })).toBe(1);
      });

      test('@threespeak signing for the author may add one too', async () => {
        await send(editRequest({ signer: threespeak, permlink: 'new-short' })).expect(200);
        const saved = await db().collection('subtitles').findOne({ author: 'alice', permlink: 'new-short' });
        expect(saved.subtitle_edits.en).toMatchObject({ by: 'alice', signedBy: 'threespeak', created: true });
        expect(saved.subtitle_edits.en).not.toHaveProperty('burnedIn');
      });

      test('nobody else can add a language to the author\'s video', async () => {
        await send(editRequest({ signer: mallory, permlink: 'new-short' })).expect(401);
        await send(editRequest({ signer: peakd, lang: 'de' })).expect(401);
        expect(ipfs.added).toHaveLength(0);
        expect(await db().collection('subtitles').countDocuments({ permlink: 'new-short' })).toBe(0);
        expect((await row()).subtitles).not.toHaveProperty('de');
      });

      test('burnedIn is only read when adding: an edit of an existing language keeps what it was', async () => {
        await send({ ...editRequest({ lang: 'es' }), burnedIn: true }).expect(200);
        expect((await row()).subtitle_edits.es).not.toHaveProperty('burnedIn');
        await db().collection('subtitles').updateOne({ author: 'alice' }, { $set: { 'subtitle_edits.en': { by: 'alice', created: true, burnedIn: true, history: [] } } });
        await send(editRequest({ cues: [{ start: 0, end: 1, text: 'Fixed' }] })).expect(200);
        expect((await row()).subtitle_edits.en).toMatchObject({ created: true, burnedIn: true, lines: 1, history: [{ cid: 'QmOldEn', replacedAt: NOW }] });
      });

      test('409 when the language appeared between reading and writing', async () => {
        ipfs.onAdd = () => db().collection('subtitles').updateOne({ author: 'alice' }, { $set: { 'subtitles.de': 'QmGenerator' } });
        await send(editRequest({ lang: 'de' })).expect(409);
        expect((await row()).subtitles.de).toBe('QmGenerator');
      });

      test('at most 30 languages per video', async () => {
        const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`l${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`, 'QmX']));
        await db().collection('subtitles').updateOne({ author: 'alice' }, { $set: { subtitles: many } });
        await send(editRequest({ lang: 'de' })).expect(409, { success: false, error: 'too many languages' });
        expect(ipfs.added).toHaveLength(0);
      });
    });

    describe('the author\'s own subtitles from the uploader: the source the generator translates from', () => {
      // The early upload's own permlink (the generator's row) and the Hive post's
      const UPLOAD = 'abcd1234';
      const POST = 'carol-video';
      const carolRow = (permlink) => db().collection('subtitles').findOne({ author: 'carol', permlink });
      const queue = () => db().collection('subtitles-priority').find({}, { projection: { _id: 0 } }).toArray();
      const asCarol = (over = {}, extra = {}) => ({
        ...editRequest({ signer: carol, author: 'carol', permlink: POST, ...over }),
        source: true,
        ...extra,
      });
      const upload = (doc = {}) => db().collection('embed-video').insertOne({ owner: 'carol', permlink: UPLOAD, ...doc });

      beforeEach(() => E.recentRequeues.clear());

      test('a new video: the track is stored as the source on the post and on the upload\'s own row', async () => {
        await upload();
        const res = await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        expect(res.body).toEqual({ success: true, cid: 'QmNew1', created: true });
        expect(ipfs.added).toHaveLength(1);

        const source = { lang: 'en', cid: 'QmNew1', at: NOW, by: 'carol' };
        const post = await carolRow(POST);
        expect(post.subtitles).toEqual({ en: 'QmNew1' });
        expect(post.subtitle_edits.en).toEqual({ by: 'carol', signedBy: 'carol', at: NOW, lines: 2, created: true, source: true, history: [] });
        expect(post.subtitle_source).toEqual(source);
        // marked as the upload's alias, as the generator's own mirror does
        expect(post).toMatchObject({ is_alias: true, embed_permlink: UPLOAD });

        const own = await carolRow(UPLOAD);
        expect(own.subtitles).toEqual({ en: 'QmNew1' });
        expect(own.subtitle_edits.en).toEqual(post.subtitle_edits.en);
        expect(own.subtitle_source).toEqual(source);
        expect(own).toMatchObject({ isEmbed: true, isAudio: false });
        expect(own).not.toHaveProperty('is_alias');
        // Not processed yet: its first pass finds the source, nothing is queued
        expect(await queue()).toEqual([]);
      });

      test('words burnt into the picture (a Short from the editor): marked on both rows, so CC stays off on each', async () => {
        await upload();
        await send(asCarol({}, { embedPermlink: UPLOAD, burnedIn: true })).expect(200);
        expect((await carolRow(POST)).subtitle_edits.en).toMatchObject({ burnedIn: true, source: true });
        expect((await carolRow(UPLOAD)).subtitle_edits.en).toMatchObject({ burnedIn: true, source: true });
      });

      test('a later edit keeps the burnt-in mark on the post, and brings it to an upload row that lacked the language', async () => {
        await upload({ hive_permlink: POST });
        await db().collection('subtitles').insertOne({
          author: 'carol', permlink: POST, subtitles: { en: 'QmOld' },
          subtitle_edits: { en: { by: 'carol', created: true, burnedIn: true, history: [] } },
        });
        // burnedIn is only read when a language is added: not sent again here
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        expect((await carolRow(POST)).subtitle_edits.en).toMatchObject({ burnedIn: true, created: true, source: true });
        expect((await carolRow(UPLOAD)).subtitle_edits.en).toMatchObject({ burnedIn: true, created: true, source: true });
      });

      test('an upload the generator already went through: its track is replaced, kept in the history, and the video is queued', async () => {
        await upload({ hive_permlink: POST });
        await db().collection('subtitles').insertOne({
          author: 'carol', permlink: UPLOAD, processing_seconds: 80, subtitles: { en: 'QmWhisperEn', fr: 'QmFr' },
        });
        const res = await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        expect(res.body).toEqual({ success: true, cid: 'QmNew1', created: true, translating: true });
        const own = await carolRow(UPLOAD);
        expect(own.subtitles).toEqual({ en: 'QmNew1', fr: 'QmFr' });
        expect(own.subtitle_edits.en.history).toEqual([{ cid: 'QmWhisperEn', replacedAt: NOW }]);
        expect(own.subtitle_edits.en).not.toHaveProperty('created');
        expect(await queue()).toEqual([{ author: 'carol', permlink: UPLOAD, requested_at: NOW, reason: 'author-subtitles' }]);
      });

      test('saved again before the generator picks it up: still one queue entry', async () => {
        await upload();
        await db().collection('subtitles').insertOne({ author: 'carol', permlink: UPLOAD, processing_seconds: 80 });
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        await send(asCarol({ cues: [{ start: 0, end: 1, text: 'Fixed' }] }, { embedPermlink: UPLOAD })).expect(200);
        expect(await queue()).toHaveLength(1);
      });

      test.each([
        ['someone else\'s upload', { owner: 'alice' }],
        ['an upload linked to another post', { hive_permlink: 'other-post' }],
      ])('404 for %s, and nothing is pinned', async (_label, doc) => {
        await upload(doc);
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(404, { success: false, error: 'upload not found' });
        expect(ipfs.added).toHaveLength(0);
        expect(await carolRow(POST)).toBeNull();
      });

      test('404 for an upload that does not exist', async () => {
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(404);
      });

      test('400 for an upload permlink that is not one', async () => {
        await send(asCarol({}, { embedPermlink: '../x' })).expect(400, { success: false, error: 'invalid upload' });
      });

      test('without source the upload permlink is ignored', async () => {
        await upload();
        const { source, ...plain } = asCarol({}, { embedPermlink: UPLOAD });
        expect(source).toBe(true);
        await send(plain).expect(200);
        expect(await carolRow(UPLOAD)).toBeNull();
        expect(await carolRow(POST)).not.toHaveProperty('subtitle_source');
      });

      test('no upload permlink (or the same as the post): only the post\'s row', async () => {
        await send(asCarol({}, { embedPermlink: POST })).expect(200);
        expect((await carolRow(POST)).subtitle_source).toMatchObject({ lang: 'en', cid: 'QmNew1' });
        expect(await db().collection('subtitles').countDocuments({ author: 'carol' })).toBe(1);
      });

      test('a later edit of the source language keeps the source current and asks for the translations again', async () => {
        await upload({ hive_permlink: POST });
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        await db().collection('subtitles').updateOne({ author: 'carol', permlink: UPLOAD }, { $set: { processing_seconds: 80 } });

        // the transcript editor on the watch page: the post's row, no source flag
        const { source: _s, ...edit } = asCarol({ cues: [{ start: 0, end: 1, text: 'Typo fixed' }] });
        const res = await send(edit).expect(200);
        expect(res.body).toEqual({ success: true, cid: 'QmNew2', translating: true });
        const post = await carolRow(POST);
        expect(post.subtitle_source).toEqual({ lang: 'en', cid: 'QmNew2', at: NOW, by: 'carol' });
        expect(post.subtitle_edits.en).toMatchObject({ created: true, source: true, lines: 1 });
        expect(await queue()).toEqual([expect.objectContaining({ author: 'carol', permlink: UPLOAD })]);
      });

      test('that edit reaches the upload\'s own row too (embedded players read it)', async () => {
        await upload({ hive_permlink: POST });
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        const { source: _s, ...edit } = asCarol({ cues: [{ start: 0, end: 1, text: 'Typo fixed' }] });
        await send(edit).expect(200);
        const own = await carolRow(UPLOAD);
        expect(own.subtitles.en).toBe('QmNew2');
        expect(own.subtitle_source).toMatchObject({ lang: 'en', cid: 'QmNew2' });
        expect(own.subtitle_edits.en).toMatchObject({ source: true, lines: 1, history: [{ cid: 'QmNew1', replacedAt: NOW }] });
      });

      test('an edit of another language leaves the source alone and queues nothing', async () => {
        await upload({ hive_permlink: POST });
        await send(asCarol({}, { embedPermlink: UPLOAD })).expect(200);
        await db().collection('subtitles').updateOne({ author: 'carol', permlink: UPLOAD }, { $set: { processing_seconds: 80 } });
        const { source: _s, ...edit } = asCarol({ lang: 'de' });
        const res = await send(edit).expect(200);
        expect(res.body).not.toHaveProperty('translating');
        const post = await carolRow(POST);
        expect(post.subtitle_source.lang).toBe('en');
        expect(post.subtitle_edits.de).not.toHaveProperty('source');
        expect(await queue()).toEqual([]);
      });

      test('the same text sent again as the source (a retry): unchanged, and still the source', async () => {
        await db().collection('subtitles').insertOne({ author: 'carol', permlink: POST, subtitles: { en: 'QmSame' } });
        ipfs.nextHash = 'QmSame';
        await send(asCarol()).expect(200, { success: true, cid: 'QmSame', unchanged: true });
        const post = await carolRow(POST);
        expect(post.subtitle_source).toMatchObject({ lang: 'en', cid: 'QmSame' });
        expect(post.subtitle_edits.en).toEqual({ source: true });
      });

      test('a new source language: the old one is an ordinary author track again', async () => {
        await send(asCarol()).expect(200);
        await send(asCarol({ lang: 'de' })).expect(200);
        const post = await carolRow(POST);
        expect(post.subtitle_source.lang).toBe('de');
        expect(post.subtitle_edits.de.source).toBe(true);
        expect(post.subtitle_edits.en).not.toHaveProperty('source');
        expect(post.subtitle_edits.en).toMatchObject({ by: 'carol', created: true });
      });

      test(`a video is queued for translation at most ${6} times a day`, async () => {
        await db().collection('subtitles').insertOne({ author: 'carol', permlink: POST, processing_seconds: 9, subtitles: { en: 'QmA' } });
        const answers = [];
        for (let i = 0; i < 7; i += 1) {
          const res = await send(asCarol({ cues: [{ start: 0, end: 1, text: `take ${i}` }] })).expect(200);
          answers.push(!!res.body.translating);
          await db().collection('subtitles-priority').deleteMany({}); // the generator picked it up
        }
        expect(answers).toEqual([true, true, true, true, true, true, false]);
      });

      test('the queue failing never fails the save', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await db().collection('subtitles').insertOne({ author: 'carol', permlink: POST, processing_seconds: 9 });
        await db().collection('subtitles-priority').createIndex({ author: 1 }, { unique: true });
        await db().collection('subtitles-priority').insertOne({ author: 'carol', permlink: 'something-else' });
        const res = await send(asCarol()).expect(200);
        expect(res.body).toEqual({ success: true, cid: 'QmNew1', created: true });
        await db().collection('subtitles-priority').dropIndex('author_1');
      });
    });

    test('409 when the captions were replaced between reading and writing', async () => {
      ipfs.onAdd = () => db().collection('subtitles').updateOne({ author: 'alice' }, { $set: { 'subtitles.en': 'QmSomeoneElse' } });
      await send(editRequest()).expect(409);
      expect((await row()).subtitles.en).toBe('QmSomeoneElse');
    });

    test.each([
      ['answers 500', { addStatus: 500 }],
      ['answers without a hash', { nextHash: undefined }],
    ])('502 when the IPFS node %s, and the row is untouched', async (_label, state) => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      Object.assign(ipfs, state);
      await send(editRequest()).expect(502, { success: false, error: 'could not save the captions' });
      expect((await row()).subtitles.en).toBe('QmOldEn');
    });

    test('an author is braked after 60 saves in an hour', async () => {
      await db().collection('subtitles').insertOne({ author: 'busy-author', permlink: 'v', subtitles: { en: 'QmX' } });
      const body = editRequest({ signer: busy, author: 'busy-author', permlink: 'v' });
      ipfs.nextHash = 'QmX'; // unchanged each time, so the row stays put
      for (let i = 0; i < 60; i += 1) await send(body).expect(200);
      await send(body).expect(429);
    });
  });
});

describe('GET /subtitle-proxy/:cid', () => {
  const CID = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
  const CDN = `https://hotipfs-3speak-1.b-cdn.net/ipfs/${CID}`;
  const PUBLIC = `https://ipfs.3speak.tv/ipfs/${CID}`;
  const realFetch = global.fetch;
  let gateway; // url -> Response factory, or an Error to throw
  let fetched;

  beforeEach(() => {
    gateway = {};
    fetched = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (url, opts) => {
      fetched.push(String(url));
      if (String(url).startsWith(ipfsStub.url)) return realFetch(url, opts);
      const answer = gateway[url];
      if (answer instanceof Error) throw answer;
      if (answer) return answer();
      throw new TypeError('fetch failed');
    });
  });

  test.each([
    ['too short', 'Qm123'],
    ['a path traversal', '..%2F..%2Fetc%2Fpasswd'],
    ['a full URL', encodeURIComponent('http://169.254.169.254/latest/meta-data')],
    ['a CID with a path', encodeURIComponent(`${CID}/../x`)],
    ['a CID with a query', encodeURIComponent(`${CID}?x=1`)],
    ['a CID with an IPFS API argument injected', encodeURIComponent(`${CID}&arg=other`)],
  ])('400 for %s, and nothing is fetched', async (_label, cid) => {
    await request(app).get(`/subtitle-proxy/${cid}`).expect(400, { success: false, error: 'invalid cid' });
    expect(fetched).toEqual([]);
  });

  test('the node next door answers first, as cacheable plain text', async () => {
    ipfs.cat[CID] = '1\n00:00:00,000 --> 00:00:01,000\nHi\n\n';
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(200);
    expect(res.text).toBe(ipfs.cat[CID]);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['cache-control']).toBe('public, max-age=3600');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(fetched).toEqual([`${ipfsStub.url}/api/v0/cat?arg=${CID}`]);
    expect(ipfsStub.seen.at(-1).method).toBe('POST');
  });

  test('when the node lacks the file the CDN gateway is next', async () => {
    gateway[CDN] = () => new Response('from cdn', { status: 200 });
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(200);
    expect(res.text).toBe('from cdn');
    expect(fetched.slice(1)).toEqual([CDN]);
  });

  test('when the CDN 500s the public gateway is tried last', async () => {
    ipfs.catStatus = 500;
    gateway[CDN] = () => new Response('x', { status: 500 });
    gateway[PUBLIC] = () => new Response('from public', { status: 200 });
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(200);
    expect(res.text).toBe('from public');
    expect(fetched.slice(1)).toEqual([CDN, PUBLIC]);
  });

  test('a file over the size cap is refused, not read into memory, and no other source is asked', async () => {
    // A stream that never ends: only the cap can stop reading it.
    const endless = () => new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); },
    }), { status: 200 });
    gateway[CDN] = endless;
    gateway[PUBLIC] = () => new Response('from public', { status: 200 });
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(502);
    expect(res.body.lastStatus).toBe(413);
    expect(fetched.slice(1)).toEqual([CDN]);
  });

  test('a declared Content-Length over the cap is refused before reading', async () => {
    gateway[CDN] = () => new Response('small', { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } });
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(502);
    expect(res.body.lastStatus).toBe(413);
  });

  test('502 with the last status when every source fails', async () => {
    gateway[CDN] = () => new Response('', { status: 500 });
    gateway[PUBLIC] = () => new Response('', { status: 404 });
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(502);
    expect(res.body).toEqual({ success: false, error: 'no gateway succeeded', lastStatus: 404 });
  });

  test('a timed-out source is reported as 504, an unreachable one as 502', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    gateway[CDN] = new TypeError('fetch failed');
    gateway[PUBLIC] = abort;
    const timedOut = await request(app).get(`/subtitle-proxy/${CID}`).expect(502);
    expect(timedOut.body.lastStatus).toBe(504);

    gateway[PUBLIC] = new TypeError('fetch failed');
    const unreachable = await request(app).get(`/subtitle-proxy/${CID}`).expect(502);
    expect(unreachable.body.lastStatus).toBe(502);
  });

  test('an unreachable local node falls through to the gateways', async () => {
    global.fetch.mockImplementation(async (url) => {
      fetched.push(String(url));
      if (String(url).startsWith(ipfsStub.url)) throw Object.assign(new Error('t'), { name: 'AbortError' });
      return new Response('gateway copy', { status: 200 });
    });
    const res = await request(app).get(`/subtitle-proxy/${CID}`).expect(200);
    expect(res.text).toBe('gateway copy');
  });
});
