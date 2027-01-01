// Execute the real network functions with a fake clock and scripted responses.
// No requests reach production; the returned audio and text are synthetic.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', 'readaloud.js'), 'utf8');
function section(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `Missing source section: ${from}`);
  return source.slice(start, end);
}
const primary = 'https://tts.read-aloud.com';
const backup = 'https://read-aloud-s4ov.onrender.com';
const voice = 'en-US-GuyNeural';
const text = 'A synthetic sentence for the selected voice.';
function harness(kind, inputText = text) {
  let now = 100000;
  const requests = [], events = [], timers = new Map(), replies = [];
  let timerId = 0;
  const ctx = vm.createContext({
    console: { log() {}, warn() {} }, Blob, Uint8Array, AbortController, atob,
    Date: { now: () => now },
    setTimeout(fn, delay) {
      // Resolve only retry backoffs; request deadlines remain pending until cleared.
      if (delay < 3000) { now += delay; queueMicrotask(fn); }
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    rateToApiFormat: rate => `+${(rate - 1) * 100}%`,
    timed: null, lastRead: null,
    readerDiagnostics: {
      headers: () => ({ 'X-Reading-ID': 'synthetic-reading' }),
      record: (...args) => events.push(args),
    },
    fetch: async (url, options) => {
      requests.push({ host: new URL(url).origin, body: JSON.parse(options.body), headers: options.headers });
      assert.ok(replies.length, 'Unexpected extra network request');
      const reply = replies.shift();
      if (reply === 'abort') {
        const error = new Error('Synthetic deadline'); error.name = 'AbortError'; throw error;
      }
      if (reply === 'network') throw new TypeError('Synthetic network failure');
      // { status, body } scripts an error response that carries a JSON body.
      const scripted = reply && typeof reply === 'object' && Number.isInteger(reply.status);
      const status = scripted ? reply.status : typeof reply === 'number' ? reply : 200;
      return {
        status, ok: status === 200,
        json: async () => {
          if (reply === 'bad-json') throw new SyntaxError('Synthetic malformed JSON');
          if (scripted) return reply.body;
          if (reply && typeof reply === 'object') return reply;
          return status === 200 ? {
          audio: Buffer.alloc(200, 1).toString('base64'),
          engine: reply === 'substitute' ? 'backup' : 'edge',
          spoken_chars: Array.from(inputText).length, words: [[0, 0]],
        } : { detail: 'Synthetic upstream failure' };
        },
        blob: async () => new Blob([Buffer.alloc(200, 1)]),
      };
    },
  });
  vm.runInContext(section('const TTS_ENDPOINTS', '// One reusable <audio>'), ctx);
  vm.runInContext(section('async function fetchTimedSegment(', '// Playback and exports'), ctx);
  vm.runInContext(section('function ensureTimedSegment(', '// Split `seg`'), ctx);
  vm.runInContext(section('async function fetchChunkWithRetry(', '// Legacy chunked player'), ctx);
  vm.runInContext(section('// Returns false when the segment', 'function segIndexForChar'), ctx);
  return {
    requests, events, replies, ctx,
    advance: ms => { now += ms; },
    order: () => Array.from(ctx.ttsUrlOrder()),
    run: async () => {
      const seg = { text: inputText, start: 80 };
      if (kind === 'timed') {
        await ctx.fetchTimedSegment(seg, voice, 'test');
        assert.equal(seg.engine, 'edge');
        assert.equal(seg.words[0][1], 80, 'Preserve absolute word positions');
        return seg.blob;
      }
      return ctx.fetchChunkWithRetry(inputText, voice, 0, 2, 80);
    },
    verifyRequests: () => {
      for (const request of requests) {
        assert.equal(request.body.voice, voice);
        assert.equal(request.body.text, inputText);
        // Only the final request may ask for the backup voice, and only on the primary.
        if (kind === 'timed') {
          const last = request === requests.at(-1);
          assert.ok(request.body.engine === 'edge' || (last && request.body.engine === 'backup' &&
            request.host === primary), `unexpected engine ${request.body.engine} on ${request.host}`);
        }
        else assert.equal(request.body.rate, '+100%');
      }
      assert.equal(replies.length, 0, 'Consume expected responses');
    },
  };
}

(async () => {
  // Real fetch path, synthetic clock and audio. No remote traffic.
  {
    const h = harness('timed'), c = h.ctx;
    vm.runInContext(section('function replenishSpeech(', '// Play one fetched segment'), c);
    const begin = (duration, speed = 1, hidden = false, id = voice) => {
      const segments = Array.from({length: 6}, (_, i) => ({text: 'x'.repeat(1200), start: i * 1200}));
      c.document = {hidden};
      c.currentAudio = {duration, currentTime: 0, playbackRate: speed};
      c.isSpeaking = true; c.isPaused = false;
      c.timed = {segments, i:0, curSeg:segments[0], queued:new WeakSet(), voiceId:id, seekChar:null};
      return c.timed;
    };
    const fill = () => c.replenishSpeech(c.timed, c.currentAudio);
    const actual = c.ensureTimedSegment;
    const calls = [];
    c.ensureTimedSegment = seg => { calls.push(seg); seg.fetching = true; };
    begin(80); fill(); fill();
    assert.equal(calls.length, 1, 'Only next section on a long foreground clip');
    c.currentAudio.playbackRate = 4; fill();
    assert.equal(calls.length, 2, 'More headroom at high speed');
    c.document.hidden = true; fill();
    assert.equal(calls.length, 4, 'Prepare for screen lock');
    calls.length = 0;
    begin(5, 4, true, 'premium:example'); fill();
    assert.equal(calls.length, 1, 'Never increase paid prefetch');
    calls.length = 0;
    begin(5, 4, true); c.isPaused = true; fill();
    c.isPaused = false; c.timed.seekChar = 3000; fill();
    assert.equal(calls.length, 0);
    c.noteTtsFailure(primary); c.noteTtsSuccess(backup);
    begin(100); fill();
    assert.equal(calls.length, 0, 'Defer speculative Render while plenty is buffered');
    h.advance(30000); c.currentAudio.currentTime = 30; fill();
    assert.equal(calls.length, 1); assert.equal(h.order()[0], primary);
    c.noteTtsFailure(primary); begin(100); c.document.hidden = true; fill();
    assert.equal(calls.length, 2, 'Screen lock bypasses deferral');
    c.noteTtsSuccess(primary);
    c.ensureTimedSegment = actual;
    const first = begin(80);
    h.replies.push(503); fill();
    const pending = first.segments[1].fetching;
    c.timed = null;
    await assert.rejects(pending, /Obsolete prefetch/);
    assert.equal(h.requests.length, 1, 'No backup after Stop');
    c.noteTtsSuccess(primary);
    const second = begin(80);
    second.segments[1].text = text;
    h.replies.push(503,200); fill();
    const needed = actual(second.segments[1], voice, 'export');
    c.timed = null;
    await needed;
    assert.equal(h.requests.at(-1).host, backup, 'Export retains failover after Stop');
    assert.ok(second.segments[1].blob);
    console.log('PASS adaptive buffer, speed, screen lock, pause, seek, paid cap, cooldown, Stop and shared export');
  }
  for (const kind of ['timed', 'mp3']) {
    for (const failure of [504, 502, 503, 530, 429, 'abort']) {
      const h = harness(kind);
      h.replies.push(failure, 200, 200, 200, 200);
      await h.run();
      assert.deepEqual(h.requests.map(r => r.host), [primary, backup]);
      assert.equal(h.events[0][1], failure === 'abort' ? 'timeout' : `http-${failure}`);
      h.advance(29999);
      await h.run();
      assert.equal(h.requests.at(-1).host, backup, 'Briefly retain working backup');
      h.advance(1);
      await h.run();
      assert.equal(h.requests.at(-1).host, primary, 'Retry primary after 30 seconds');
      await h.run();
      assert.equal(h.requests.at(-1).host, primary, 'Stay on recovered primary');
      h.verifyRequests();
    }
    // A primary 500 (Edge throttling the mini PC returns these) goes straight
    // to Render: a same-server retry failed the same way on 10/29.
    let h = harness(kind);
    h.replies.push(500, 200);
    await h.run();
    assert.deepEqual(h.requests.map(r => r.host), [primary, backup]);
    assert.equal(h.events[0][1], 'http-500');
    h.verifyRequests();

    // If the backup fails during cooldown, the primary is still attempted.
    h = harness(kind);
    h.replies.push(504, 200, 503, 200);
    await h.run(); await h.run();
    assert.deepEqual(h.requests.map(r => r.host), [primary, backup, backup, primary]);
    assert.equal(h.order()[0], primary);
    h.verifyRequests();

    // Both hosts down: bounded attempts, reject, and let the player save position.
    // The timed player also asks the primary's backup voice once (503 here:
    // no backup for this voice) and still reports the Edge failure.
    h = harness(kind);
    h.replies.push(504, 504);
    if (kind === 'timed') h.replies.push(503);
    await assert.rejects(h.run(), error => error.status === 504);
    assert.deepEqual(h.requests.map(r => r.host),
      kind === 'timed' ? [primary, backup, primary] : [primary, backup]);
    h.verifyRequests();
    console.log(`PASS ${kind}: immediate primary failover, 30-second recovery, bounded retry, exact voice and HTTP diagnostics`);
  }
  let h = harness('timed');
  h.replies.push('substitute', 'substitute', 200);
  await h.run();
  assert.deepEqual(h.requests.map(r => r.host), [primary, backup, backup]);
  h.verifyRequests();
  h = harness('timed');
  h.replies.push('substitute', 'substitute', 'substitute', 503);
  await assert.rejects(h.run(), /substituted a different voice/);
  h.verifyRequests();
  h = harness('timed');
  h.replies.push(404, 404);
  await assert.rejects(h.run(), error => error.legacy === true);
  h.verifyRequests();
  console.log('PASS: substituted voices rejected and legacy endpoint detection retained');

  // Execute the real decoder against old and new server contracts. Neither may
  // silently skip text, misalign highlights, or poison the segment cache.
  const unicode = '🚀 Hello 𠮷 world';
  const audio = Buffer.alloc(200, 1).toString('base64');
  for (const modern of [false, true]) {
    h = harness('timed', unicode);
    const payload = { audio, engine: 'edge', spoken_chars: modern ? unicode.length : Array.from(unicode).length,
      words: modern ? [[100, 3], [900, 12]] : [[100, 2], [900, 10]] };
    if (modern) payload.text_units = 'utf16';
    h.replies.push(payload);
    const seg = { text: unicode, start: 80 };
    await h.ctx.fetchTimedSegment(seg, voice, 'unicode');
    assert.deepEqual(JSON.parse(JSON.stringify(seg.words)), [[0.1, 83], [0.9, 92]]);
    assert.equal(seg.blob.size, 200);
    assert.equal(h.requests.length, 1, 'Unicode must not require retries');
    assert.equal(h.events.length, 0, 'Successful primary requests do not flood diagnostics');
    h.verifyRequests();
  }
  const valid = { audio, engine: 'edge', text_units: 'utf16', spoken_chars: text.length, words: [[0, 0]] };
  for (const [reply, code, stage] of [
    [{ ...valid, spoken_chars: text.length - 1 }, 'incomplete-audio', 'validation'],
    [{ ...valid, audio: '%%%invalid' }, 'invalid-audio', 'decode'],
    [{ ...valid, audio: 'YQ==' }, 'audio-too-small', 'decode'],
    [{ ...valid, words: [[0, text.length]] }, 'invalid-response', 'validation'],
    [{ ...valid, text_units: 'unknown' }, 'invalid-response', 'validation'],
    ['bad-json', 'invalid-response', 'response'],
    ['network', 'network', 'network'],
  ]) {
    // Primary once, Render twice, then the primary's backup voice once — unless
    // the primary never answered, in which case its backup is not reachable either.
    const attempts = reply === 'network' ? 3 : 4;
    h = harness('timed');
    for (let i = 0; i < attempts; i++) h.replies.push(reply);
    const seg = { text, start: 12043 };
    await assert.rejects(h.ctx.fetchTimedSegment(seg, voice, 'bad'), error => h.ctx.ttsFailureCode(error) === code);
    assert.equal(seg.blob, undefined, 'A failed response cannot leave cached audio');
    assert.equal(h.events.length, attempts);
    h.events.forEach((event, i) => {
      assert.equal(event[1], code);
      assert.equal(event[3].request_id, 1);
      assert.equal(event[3].attempt, i + 1);
      assert.equal(event[3].request_start, 12043, 'Track fetched position, not currently playing position');
      assert.equal(event[3].stage, stage);
      assert.equal(event[3].endpoint, ['primary', 'render', 'render', 'primary-backup'][i]);
      assert.equal(h.requests[i].headers['X-TTS-Request-ID'], '1');
      assert.equal(h.requests[i].headers['X-TTS-Attempt'], String(i + 1));
    });
    h.verifyRequests();
  }
  h = harness('timed');
  h.replies.push(504, 200);
  await h.run();
  const recovery = h.events.find(event => event[0] === 'fetch_recovered');
  assert.ok(recovery);
  assert.equal(recovery[3].endpoint, 'render');
  assert.equal(recovery[3].attempt, 2);
  assert.equal(recovery[3].http_status, 200);
  assert.equal(recovery[3].stage, 'complete');
  console.log('PASS: Unicode compatibility, accurate anchors, strict validation, uncached failures and correlated recovery diagnostics');

  // Backup voice as the last resort: Edge failed on both hosts (10/29 throttling).
  const backupReply = spoken => ({ audio, engine: 'backup', text_units: 'utf16',
    spoken_chars: spoken, words: [[0, 0], [400, 2]] });
  h = harness('timed');
  h.replies.push(500, 504, backupReply(text.length));
  let seg = { text, start: 80 };
  await h.ctx.fetchTimedSegment(seg, voice, 'backup-full');
  assert.equal(seg.engine, 'backup');
  assert.deepEqual(h.requests.map(r => [r.host, r.body.engine]),
    [[primary, 'edge'], [backup, 'edge'], [primary, 'backup']]);
  assert.ok(vm.runInContext('primaryFailedAt', h.ctx) > 0, 'A backup render does not mark the primary Edge healthy');
  const rec = h.events.find(event => event[0] === 'fetch_recovered');
  assert.equal(rec[3].endpoint, 'primary-backup');
  h.verifyRequests();

  // A partial backup render splits the segment; the rest is queued right after it.
  const long = 'First sentence here. Second sentence follows. Third one ends it.';
  const cut = 'First sentence here. '.length;
  h = harness('timed', long);
  h.replies.push(500, 500, 500, backupReply(cut));
  seg = { text: long, start: 1000, end: 1000 + long.length };
  const following = { text: 'Next.', start: 1000 + long.length + 1, end: 1000 + long.length + 6 };
  h.ctx.timed = { segments: [seg, following] };
  await h.ctx.fetchTimedSegment(seg, voice, 'backup-partial');
  const segs = h.ctx.timed.segments;
  assert.equal(segs.length, 3);
  assert.equal(segs[0], seg);
  assert.equal(seg.text, 'First sentence here.');
  assert.equal(seg.end, 1000 + seg.text.length);
  assert.equal(segs[1].text, 'Second sentence follows. Third one ends it.');
  assert.equal(segs[1].start, 1000 + cut);
  assert.equal(segs[1].end, 1000 + long.length);
  assert.equal(segs[1].blob, undefined, 'The remainder is fetched separately');
  assert.equal(segs[2], following);
  assert.deepEqual(JSON.parse(JSON.stringify(seg.words)), [[0, 1000], [0.4, 1002]]);
  h.verifyRequests();

  // Partial audio for a segment outside any live reading is rejected, never skipped.
  h = harness('timed', long);
  h.replies.push(500, 500, 500, backupReply(cut));
  seg = { text: long, start: 0 };
  await assert.rejects(h.ctx.fetchTimedSegment(seg, voice, 'orphan'), error => error.status === 500,
    'The Edge failure stays the reported cause');
  assert.equal(h.events.at(-1)[1], 'incomplete-audio');
  assert.equal(h.events.at(-1)[3].endpoint, 'primary-backup');
  assert.equal(seg.blob, undefined);
  h.verifyRequests();

  // Edge audio must still be complete even though backup audio may be partial.
  h = harness('timed', long);
  h.replies.push({ ...backupReply(cut), engine: 'edge' }, 503, 503);
  h.ctx.timed = { segments: [{ text: long, start: 0 }] };
  await assert.rejects(h.ctx.fetchTimedSegment(h.ctx.timed.segments[0], voice, 'edge-partial'),
    error => h.ctx.ttsFailureCode(error) === 'incomplete-audio' || error.status === 503);
  assert.equal(h.ctx.timed.segments.length, 1, 'Partial Edge audio never splits a segment');
  h.verifyRequests();

  // Primary unreachable: its backup voice is unreachable too, so do not wait on it.
  h = harness('timed');
  h.replies.push('network', 504);
  await assert.rejects(h.run(), error => error.status === 504);
  assert.deepEqual(h.requests.map(r => r.host), [primary, backup]);
  h.verifyRequests();
  console.log('PASS: backup voice only after Edge fails everywhere, partial renders split in place, unreachable primary skipped');

  // Text in a language the voice cannot read (12/27: an English voice was given
  // Arabic). The voice skips it in silence; the server now says how much.
  h = harness('timed');
  h.replies.push({ ...valid, skipped_letters: 220 });
  seg = { text, start: 0 };
  await h.ctx.fetchTimedSegment(seg, voice, 'skipped');
  assert.equal(seg.skippedLetters, 220, 'The page learns how much of the segment was passed over');
  assert.equal(seg.blob.size, 200, 'The audio for the readable part still plays');
  h.verifyRequests();
  for (const older of [valid, { ...valid, skipped_letters: 0 }, { ...valid, skipped_letters: 'many' }, { ...valid, skipped_letters: -5 }]) {
    h = harness('timed');
    h.replies.push(older);
    seg = { text, start: 0 };
    await h.ctx.fetchTimedSegment(seg, voice, 'not-skipped');
    assert.equal(seg.skippedLetters, 0, 'Servers that do not report it, or report nonsense, mean nothing skipped');
  }

  // Nothing in the segment the voice can read: the server answers 422 with a
  // code. Every host would say the same and Edge is healthy, so ask once, do
  // not fail over, and do not mark the primary as failed.
  const unreadable = { status: 422, body: { code: 'unreadable_text', detail: 'The selected voice cannot read this text.' } };
  h = harness('timed');
  h.replies.push(unreadable);
  seg = { text, start: 80 };
  await assert.rejects(h.ctx.fetchTimedSegment(seg, voice, 'unreadable'), error => error.code === 'unreadable_text');
  assert.deepEqual(h.requests.map(r => [r.host, r.body.engine]), [[primary, 'edge']], 'One request, no failover, no backup voice');
  assert.equal(seg.unreadable, true);
  assert.equal(seg.blob, undefined);
  assert.equal(vm.runInContext('primaryFailedAt', h.ctx), 0, 'An unreadable text is not a host failure');
  assert.equal(h.order()[0], primary);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0][0], 'fetch_error');
  assert.equal(h.events[0][1], 'http-422', 'Counted in diagnostics under a code the server already accepts');
  // Asking again (the player reaching a prefetched segment, an export) sends nothing.
  await assert.rejects(h.ctx.ensureTimedSegment(seg, voice, 'again'), error => error.code === 'unreadable_text');
  assert.equal(h.requests.length, 1, 'A known-unreadable segment is never requested twice');
  h.verifyRequests();

  // The same verdict from Render (primary was down) is just as final.
  h = harness('timed');
  h.replies.push(504, unreadable);
  seg = { text, start: 0 };
  await assert.rejects(h.ctx.fetchTimedSegment(seg, voice, 'unreadable-render'), error => error.code === 'unreadable_text');
  assert.deepEqual(h.requests.map(r => r.host), [primary, backup]);
  assert.equal(seg.unreadable, true);
  h.verifyRequests();

  // A plain 422 (a request the server rejected as malformed) is an ordinary failure.
  h = harness('timed');
  const malformed = { status: 422, body: { detail: [{ msg: 'String should have at most 5000 characters' }] } };
  h.replies.push(malformed, malformed, malformed, 503);
  seg = { text, start: 0 };
  await assert.rejects(h.ctx.fetchTimedSegment(seg, voice, 'malformed'), error => error.status === 422 && !error.code);
  assert.equal(seg.unreadable, undefined);
  assert.equal(h.requests.length, 4);
  h.verifyRequests();
  console.log('PASS: skipped text reported, unreadable text asked once and never failed over');
})().catch(error => { console.error(error); process.exitCode = 1; });
