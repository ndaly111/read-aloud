/* ========== CONFIG ========== */
const CHUNK_SIZE = 900; // Character slice size
const LANGS = { en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', vi: 'Vietnamese', hi: 'Hindi', mr: 'Marathi' };
const $ = (id) => document.getElementById(id);

// Edge TTS API endpoints, in priority order.
// Primary: self-hosted via Cloudflare Tunnel from the mini PC.
// Backup: Render (auto-deploys the same code on every push, so it stays current).
// Keep the selected voice on both servers. After failover, briefly prefer the
// working server, then give the primary another chance on a real speech request.
const TTS_ENDPOINTS = [
  'https://tts.read-aloud.com',
  'https://read-aloud-s4ov.onrender.com',
];
let activeTtsUrl = TTS_ENDPOINTS[0];
const PAID_PREFIX = 'premium:';   // what the voice server calls a paid voice
const isPaidVoiceId = (voiceId) => typeof voiceId === 'string' && voiceId.startsWith(PAID_PREFIX);
const READER_BUILD = '20270101a';
let ttsRequestSequence = 0;

// Do not let one hung connection turn failover into a multi-minute wait. The
// always-on primary gets a tight ceiling; Render gets longer because its
// standby instance may need to wake. A timeout moves to the next endpoint.
const PRIMARY_REQUEST_TIMEOUT_MS = 30000;
const BACKUP_REQUEST_TIMEOUT_MS = 60000;
function ttsRequestTimeout(url) {
  return url === TTS_ENDPOINTS[0] ? PRIMARY_REQUEST_TIMEOUT_MS : BACKUP_REQUEST_TIMEOUT_MS;
}

// Render bandwidth is metered. A single failed section should not route the
// rest of a short reading through Render. Avoid a separate health probe: its
// success does not establish that speech synthesis works.
let primaryFailedAt = 0;
const PRIMARY_RETRY_MS = 30 * 1000;
function ttsUrlOrder() {
  const primary = TTS_ENDPOINTS[0];
  const preferred = (activeTtsUrl !== primary && Date.now() - primaryFailedAt >= PRIMARY_RETRY_MS)
    ? primary : activeTtsUrl;
  return [preferred, ...TTS_ENDPOINTS.filter(u => u !== preferred)];
}
function noteTtsFailure(url) {
  if (url === TTS_ENDPOINTS[0]) primaryFailedAt = Date.now();
}

function noteTtsSuccess(url) {
  if (url === TTS_ENDPOINTS[0]) primaryFailedAt = 0;
  if (activeTtsUrl !== url) console.log(`Switched active TTS endpoint to ${url}`);
  activeTtsUrl = url;
}

function ttsHttpError(status, detail) {
  const error = new Error(detail || `API error ${status}`);
  error.status = status;
  return error;
}

// A voice passes over text in a language it cannot read, in silence (12/27: an
// English voice was given a second language and the reader heard 40% of the
// text). The server reports how much was skipped, and answers 422 with this
// code when a whole segment has nothing the voice can say. That answer is
// final: every host gives it, and nothing is wrong with the host.
function unreadableTextError(detail) {
  const error = ttsHttpError(422, typeof detail === 'string' && detail ? detail : 'The selected voice cannot read this text.');
  error.code = 'unreadable_text';
  return error;
}
const HAS_LETTERS = /\p{L}/u;
const SKIPPED_TEXT_NOTICE = "Part of your text is in a language this voice can't read, so that part was skipped. If the Language menu has that language, choose it to hear that part.";
const UNREADABLE_TEXT_NOTICE = "This voice can't read the language your text is written in. If the Language menu has that language, choose it and press Start.";
const NOTHING_TO_READ_NOTICE = 'There are no words in this text for the voice to read.';

function ttsFailureCode(error) {
  if (error.name === 'AbortError') return 'timeout';
  if (error.diagnosticCode) return error.diagnosticCode;
  if (error.name === 'SyntaxError') return 'invalid-response';
  if (error.name === 'TypeError' && error.ttsDiagnostic?.stage === 'network') return 'network';
  return error.status ? `http-${error.status}` : 'unknown';
}

function ttsValidationError(code, message) {
  const error = new Error(message);
  error.diagnosticCode = code;
  return error;
}

function recordTtsRequest(event, error, readingId, details) {
  // Diagnostics remain optional, including when older scripts are cached.
  try {
    if (readingId) globalThis.readerDiagnostics?.record(event,
      error ? ttsFailureCode(error) : '', readingId, details);
  } catch (_) {}
}

function decodeTimedResponse(seg, data, details, allowBackup = false, paid = false) {
  if (!data || typeof data !== 'object' ||
      (data.text_units != null && data.text_units !== 'utf16')) {
    throw ttsValidationError('invalid-response', 'Invalid timed response');
  }
  // A paid voice must come back as itself, complete, like an Edge voice.
  if (paid && data.engine !== 'premium') {
    throw ttsValidationError('wrong-engine', 'voice server substituted a different voice');
  }
  const backup = !paid && !!data.engine && data.engine !== 'edge';
  if (backup && !allowBackup) {
    throw ttsValidationError('wrong-engine', 'voice server substituted a different voice');
  }
  // Older servers count Python code points. Translate both counts and anchors
  // to the browser's UTF-16 units without weakening the completeness check.
  const positions = [0];
  for (const char of seg.text) positions.push(positions[positions.length - 1] + char.length);
  const utf16 = data.text_units === 'utf16';
  const expected = utf16 ? seg.text.length : positions.length - 1;
  details.expected_chars = expected;
  details.returned_chars = Number.isInteger(data.spoken_chars) ? data.spoken_chars : -1;
  // The backup engine speaks a sentence-bounded prefix of a long segment and
  // reports how much it covered; the caller splits off the rest. Edge audio
  // must always cover the complete segment.
  let spoken = expected;
  if (backup && Number.isInteger(data.spoken_chars) &&
      data.spoken_chars > 0 && data.spoken_chars < expected) {
    spoken = data.spoken_chars;
  } else if (data.spoken_chars != null && data.spoken_chars !== expected) {
    throw ttsValidationError('incomplete-audio', 'voice server returned incomplete audio');
  }
  details.stage = 'decode';
  let bin;
  try { bin = atob(data.audio || ''); }
  catch (_) { throw ttsValidationError('invalid-audio', 'Invalid audio encoding'); }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  details.audio_bytes = bytes.length;
  if (bytes.length < 100) throw ttsValidationError('audio-too-small', 'audio too small');
  details.stage = 'validation';
  if (!Array.isArray(data.words || [])) {
    throw ttsValidationError('invalid-response', 'Invalid word anchors');
  }
  const words = (data.words || []).map(w => {
    if (!Array.isArray(w) || !Number.isFinite(w[0]) || w[0] < 0 ||
        !Number.isInteger(w[1]) || w[1] < 0 || w[1] >= spoken) {
      throw ttsValidationError('invalid-response', 'Invalid word anchor');
    }
    return [w[0] / 1000, (utf16 ? w[1] : positions[w[1]]) + seg.start];
  });
  // Do not leave a reusable blob behind if any validation failed.
  return { blob: new Blob([bytes], { type: 'audio/mpeg' }), engine: data.engine || 'edge', words,
    skippedLetters: Number.isInteger(data.skipped_letters) && data.skipped_letters > 0 ? data.skipped_letters : 0,
    spokenUnits: utf16 ? spoken : positions[spoken] };
}

function switchTtsEndpoint(error, url) {
  // Any primary failure goes straight to the other host: when Microsoft
  // throttles the mini PC's address, a same-server retry fails the same way
  // and only adds wait (10/29: 51 seconds of silence before Render answered).
  if (url === TTS_ENDPOINTS[0]) return true;
  // A 504 already spent the server's synthesis deadline. Do not spend it twice
  // before trying the other host. Likewise skip retries on unavailable hosts
  // and rate limits; retain one retry for fast, transient synthesis failures.
  return error.name === 'AbortError' || error.status === 429 || error.status >= 502;
}

// One reusable <audio> element for ALL neural chunks. A fresh element per
// chunk breaks hands-free listening: once the screen locks, iOS/Android only
// allow play() on an element the user's tap originally unlocked. Reusing the
// unlocked element (plus Media Session below) keeps multi-chunk reads going
// with the phone in a pocket.
let sharedAudio = null;
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

function initSharedAudio() {
  if (sharedAudio) return;
  sharedAudio = new Audio();
  sharedAudio.preload = 'auto';
  // Unlock inside the user's gesture so later chunks may start screen-off.
  sharedAudio.src = SILENT_WAV;
  sharedAudio.play().catch(() => {});
}

// Strip every per-chunk event handler off the shared element before it's reused
// for the next chunk. Without this, a finished chunk's closures stay bound and
// fire against the next chunk's media — a stale `timeupdate` rewinds the meter,
// a stale stall-retry restarts playback — which is the skip/rewind/loop bug that
// appeared once all chunks moved onto one reused <audio> element.
function detachChunkHandlers(a) {
  if (!a) return;
  a.ontimeupdate = null;
  a.onended = null;
  a.onerror = null;
  a.onstalled = null;
  a.onwaiting = null;
  a.onplaying = null;
  a.onpause = null;
  a.oncanplaythrough = null;
}

// Lock-screen / notification media controls. Without this the OS treats the
// page as a silent tab and suspends it between chunks.
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    const firstWords = txt.value.trim().split(/\s+/).slice(0, 8).join(' ');
    navigator.mediaSession.metadata = new MediaMetadata({
      title: firstWords || 'Read-Aloud',
      artist: 'Read-Aloud',
    });
    navigator.mediaSession.setActionHandler('play', resumeSpeak);
    navigator.mediaSession.setActionHandler('pause', pauseSpeak);
    navigator.mediaSession.setActionHandler('stop', stopAll);
  } catch (e) { /* MediaMetadata unsupported — fine */ }
}

function setMediaPlaybackState(state) {
  if (!('mediaSession' in navigator)) return;
  try { navigator.mediaSession.playbackState = state; } catch (e) {}
}

// Premium Neural Voices - simplified list (best voices only)
// Ids and names must be the voice Microsoft really speaks: it retires voices
// and silently answers the old id in a new voice (12/16: Sonia was Hollie).
// Check with: python api/selftest_voices.py --live
const NEURAL_VOICES = {
  en: [
    { id: 'en-US-AriaNeural', name: 'Aria (US)', gender: 'Female' },
    { id: 'en-US-GuyNeural', name: 'Guy (US)', gender: 'Male' },
    { id: 'en-GB-HollieNeural', name: 'Hollie (UK)', gender: 'Female' },
  ],
  es: [
    { id: 'es-MX-DaliaNeural', name: 'Dalia', gender: 'Female' },
    { id: 'es-ES-AlvaroNeural', name: 'Alvaro', gender: 'Male' },
  ],
  fr: [
    { id: 'fr-FR-YvetteNeural', name: 'Yvette', gender: 'Female' },
    { id: 'fr-FR-YvesNeural', name: 'Yves', gender: 'Male' },
  ],
  de: [
    { id: 'de-DE-TanjaNeural', name: 'Tanja', gender: 'Female' },
    { id: 'de-DE-ChristophNeural', name: 'Christoph', gender: 'Male' },
  ],
  it: [
    { id: 'it-IT-IsabellaNeural', name: 'Isabella', gender: 'Female' },
    { id: 'it-IT-DiegoNeural', name: 'Diego', gender: 'Male' },
  ],
  pt: [
    { id: 'pt-BR-FranciscaNeural', name: 'Francisca', gender: 'Female' },
    { id: 'pt-BR-AntonioNeural', name: 'Antonio', gender: 'Male' },
  ],
  zh: [
    { id: 'zh-CN-XiaoxiaoNeural', name: 'Xiaoxiao', gender: 'Female' },
    { id: 'zh-CN-YunxiNeural', name: 'Yunxi', gender: 'Male' },
  ],
  ja: [
    { id: 'ja-JP-NanamiNeural', name: 'Nanami', gender: 'Female' },
    { id: 'ja-JP-KeitaNeural', name: 'Keita', gender: 'Male' },
  ],
  ko: [
    { id: 'ko-KR-SunHiNeural', name: 'SunHi', gender: 'Female' },
    { id: 'ko-KR-InJoonNeural', name: 'InJoon', gender: 'Male' },
  ],
  vi: [
    { id: 'vi-VN-HoaiMyNeural', name: 'HoaiMy', gender: 'Female' },
    { id: 'vi-VN-NamMinhNeural', name: 'NamMinh', gender: 'Male' },
  ],
  hi: [
    { id: 'hi-IN-SwaraNeural', name: 'Swara', gender: 'Female' },
    { id: 'hi-IN-MadhurNeural', name: 'Madhur', gender: 'Male' },
  ],
  mr: [
    { id: 'mr-IN-AarohiNeural', name: 'Aarohi', gender: 'Female' },
    { id: 'mr-IN-ManoharNeural', name: 'Manohar', gender: 'Male' },
  ],
};

/* ========== DOM ELEMENTS ========== */
const txt = $('txt');
const langSel = $('lang');
const voiceSel = $('voice');
const rateSlider = $('rate');
const rateValue = $('rv');
const volSlider = $('vol');
const volValue = $('vv');
const progressBar = $('bar');
const elapsedLabel = $('ela');
const remainingLabel = $('rem');
const meterPercent = $('meter').firstElementChild;
const startBtn = $('start');
const pauseBtn = $('pause');
const resumeBtn = $('resume');
const stopBtn = $('stop');
const restartBtn = $('restart');
const disp = $('disp');
const statusEl = $('status');
const errorEl = $('error');
const wordCountNum = $('wordcount-num');
const wordCountLabel = $('wordcount-label');

function updateWordCount() {
  if (!wordCountNum || !txt) return;
  const trimmed = txt.value.trim();
  const n = trimmed ? trimmed.split(/\s+/).length : 0;
  wordCountNum.textContent = n.toLocaleString();
  if (wordCountLabel) wordCountLabel.textContent = n === 1 ? 'word' : 'words';
  const clearBtn = $('clearBtn');
  if (clearBtn) clearBtn.hidden = !txt.value;
}

/* ========== NO-SPEECH-SYNTHESIS BROWSERS ========== */
// Android WebViews / in-app browsers ship without window.speechSynthesis. Every
// bare reference then throws a ReferenceError — init died before voice setup,
// and stopAll() threw before resetting state, so editing the text never cleared
// the old reading (11/14 feedback: "it kept bringing up the first document").
// A silent stand-in keeps premium voices working; device voices just list none.
// Some iOS in-app browsers expose a partial object (getVoices not a function,
// 11/14 diagnostics) — treat that the same as missing.
const synthBroken = (() => {
  try {
    const s = globalThis.speechSynthesis;
    return !s || typeof s.getVoices !== 'function' || typeof s.cancel !== 'function' || typeof s.speak !== 'function';
  } catch (e) { return true; }
})();
if (synthBroken) {
  const stub = {
    speaking: false, pending: false, paused: false, onvoiceschanged: null,
    getVoices: () => [], cancel() {}, pause() {}, resume() {},
    addEventListener() {}, removeEventListener() {},
    speak(u) { setTimeout(() => u && u.onerror && u.onerror({ error: 'synthesis-unavailable' }), 0); },
  };
  // An own property shadows a read-only prototype getter; plain assignment wouldn't.
  try {
    Object.defineProperty(globalThis, 'speechSynthesis', { value: stub, configurable: true, writable: true });
  } catch (e) {
    try { globalThis.speechSynthesis = stub; } catch (_) {}
  }
}
if (typeof globalThis.SpeechSynthesisUtterance === 'undefined') {
  globalThis.SpeechSynthesisUtterance = function SpeechSynthesisUtterance(text) { this.text = text; };
}

/* ========== GLOBALS ========== */
let browserVoices = [];
let currentAudio = null;
let queue = [];
let loopOn = false; // Loop toggle: replay from the top when a reading finishes
let loopGapSec = 0;       // seconds of silence before each replay (0 = none)
let loopGapActive = false; // true while loopGapWait() is counting down
let utter = null;
let progChar = 0;
let totalChars = 0;
let playbackElapsedMs = 0;
let playbackStartedAt = null;
let estimateStartChar = 0;
let estimateStartSeconds = 0;
let chunkStartSeconds = 0;
let isSpeaking = false;
let linkLoad = null; // the article fetch in flight, if any (see loadFromUrl)
let boundarySeen = false;
let isPaused = false;
let useNeuralTTS = true; // Prefer neural voices
// Premium voices are the optimistic default. The background health check can
// remove them if every endpoint is actually unreachable, but a slow browser
// voice-discovery event must never make the page fall back to its placeholder.
let apiAvailable = true;
let downloadBlobs = []; // Collect MP3 chunks for download
let keepAliveTimer = null; // Chrome speech synthesis keep-alive
let currentVoiceIndex = '-1'; // Saved so keep-alive can restart stalled browser TTS
let currentChunk = ''; // Current browser TTS chunk, saved so stall recovery can re-speak it
let currentChunkStart = 0; // Absolute char offset where current browser TTS chunk began
let chunkSpokenAt = 0;     // when the current utterance was handed to speechSynthesis
let lastBoundaryAt = 0;    // last onboundary event for the current utterance (0 = none yet)
let neuralChunkStart = 0;  // absolute char offset of the neural chunk now playing
let neuralChunkLen = 0;    // its length — progressLoop maps audio time onto these
let audioResolve = null; // Exposed resolve for playAudioBlob — lets stopAll() unblock it
let volChangeTimer = null; // Debounce for live volume changes that re-trigger browser TTS
let rateChangeTimer = null; // Debounce for live rate changes that re-trigger browser TTS
let timed = null;        // active timed-neural session (see useTimedNeuralSpeech)
let paidFallback = null; // {voiceId, free, reason} once a paid reading switched to a free voice
let timedCache = null;   // {key, segments} — fetched audio survives Stop for instant restart
let lastPosSaveAt = 0;   // throttle for saving the reading position
let lastRead = null;     // {key, segments, voiceId} of the last timed read — for MP3 export
let preparedDownload = null; // {key, blobs} — cached rate-baked MP3 so re-clicks are instant
let mp3Export = null;
let subtitleExport = null;
// A health probe may temporarily change the displayed choice; it must not
// overwrite the reader's preference (including an explicit offline choice).
const preferredVoices = new Map();
// The reader's chosen language and voice per language, kept in this browser (ra_voice_pref).
const VOICE_PREF_KEY = 'ra_voice_pref';
function saveVoicePrefs() {
  try {
    localStorage.setItem(VOICE_PREF_KEY, JSON.stringify({ lang: langSel.value, voices: Object.fromEntries(preferredVoices) }));
  } catch (e) {}
}
let browserSession = 0;

// Only numeric/media state goes to diagnostics. Never pass the document,
// voice labels, audio URLs, error messages, or localStorage keys.
function playbackDiagnosticState() {
  const audio = currentAudio;
  return {
    position: progChar, total_chars: txt.value.length, segment: timed ? timed.i : -1,
    media_time_ms: audio ? audio.currentTime * 1000 : 0,
    media_duration_ms: audio ? audio.duration * 1000 : 0,
    media_paused: audio ? audio.paused : false, media_muted: audio ? audio.muted : false,
    speaking: isSpeaking, paused: isPaused,
    speech_speaking: speechSynthesis.speaking, speech_pending: speechSynthesis.pending,
    speech_paused: speechSynthesis.paused, rate: +rateSlider.value, volume: +volSlider.value,
    phase: isPaused ? 'paused' : loopGapActive ? 'loop-gap' : mp3Export || subtitleExport ? 'exporting' :
      !isSpeaking ? (totalChars > 0 && progChar >= totalChars ? 'ended' : 'idle') :
      audio || speechSynthesis.speaking ? 'playing' : 'loading',
    loop_on: loopOn, loop_gap_sec: loopGapSec, loop_gap_active: loopGapActive,
    selected_voice: voiceSel.value.startsWith('neural:') ? voiceSel.value.slice(7)
      : voiceSel.value.startsWith('paid:') ? PAID_PREFIX + voiceSel.value.slice(5) : 'device',
    selected_language: langSel.value,
    loop_remaining_ms: diagnosticLoopRemainingMs,
    segment_count: timed ? timed.segments.length : lastRead ? lastRead.segments.length : 0,
    ready_state: audio ? audio.readyState : 0, network_state: audio ? audio.networkState : 0,
  };
}
let diagnosticLoopRemainingMs = 0;

/* ========== ACTIVE PLAYBACK CLOCK ========== */
// Start only when audio/speech actually plays, not when synthesis is requested.
// Keep the accumulated time across chunks, but exclude pauses and buffering.
function playbackSeconds() {
  return (playbackElapsedMs + (playbackStartedAt === null ? 0 :
    Math.max(0, Date.now() - playbackStartedAt))) / 1000;
}

function startPlaybackClock() {
  if (isSpeaking && !isPaused && playbackStartedAt === null) playbackStartedAt = Date.now();
}

function pausePlaybackClock() {
  playbackElapsedMs = playbackSeconds() * 1000;
  playbackStartedAt = null;
}

function resetTimeEstimate(chars = progChar) {
  estimateStartChar = chars;
  estimateStartSeconds = playbackSeconds();
}

function resetPlaybackClock(chars = 0) {
  playbackElapsedMs = 0;
  playbackStartedAt = null;
  chunkStartSeconds = 0;
  resetTimeEstimate(chars);
}

function usesDeviceVolumeButtons(nav = navigator) {
  const ua = nav.userAgent || '';
  const platform = nav.platform || '';
  // iPadOS may request the desktop site and identify itself as MacIntel.
  return /iPad|iPhone|iPod/.test(ua) ||
    (platform === 'MacIntel' && Number(nav.maxTouchPoints || 0) > 1);
}

/* ========== INIT ========== */
(async function init() {
  // Populate language dropdown
  Object.entries(LANGS).forEach(([code, name]) => langSel.add(new Option(name, code)));
  langSel.value = (navigator.language || 'en').slice(0, 2);
  // Returning visitors get their last language and voice back (premium voices too, once listed).
  try {
    const saved = JSON.parse(localStorage.getItem(VOICE_PREF_KEY) || 'null');
    if (saved && saved.voices && typeof saved.voices === 'object') {
      for (const [lang, value] of Object.entries(saved.voices)) {
        if (LANGS[lang] && typeof value === 'string') preferredVoices.set(lang, value);
      }
    }
    if (saved && LANGS[saved.lang]) langSel.value = saved.lang;
  } catch (e) {}

  // Event listeners
  langSel.onchange = () => { populateVoiceSel(); saveVoicePrefs(); globalThis.readerDiagnostics?.record('language_change'); };
  rateSlider.oninput = () => {
    rateValue.textContent = rateSlider.value;
    globalThis.readerDiagnostics?.record('rate_change');
    resetTimeEstimate();
    refreshPaidLine();
    // Timed neural playback: tempo is a live playbackRate change (pitch is
    // preserved by the browser) — takes effect mid-word, no re-synthesis.
    if (timed && currentAudio) currentAudio.playbackRate = +rateSlider.value;
    // Browser TTS: utterance.rate is locked once speak() runs — restart the
    // remainder, same as the volume slider does. Debounced against dragging.
    if (isSpeaking && !isPaused && !currentAudio && !timed &&
        (speechSynthesis.speaking || speechSynthesis.pending)) {
      clearTimeout(rateChangeTimer);
      rateChangeTimer = setTimeout(restartBrowserSpeech, 250);
    }
  };
  volSlider.oninput = () => {
    volValue.textContent = Math.round(+volSlider.value * 100);
    globalThis.readerDiagnostics?.record('volume_change');
    // Neural TTS: HTMLAudioElement.volume is live-mutable.
    if (currentAudio) currentAudio.volume = +volSlider.value;
    // Browser TTS: utterance.volume is locked once speak() is called, so the only
    // way to apply a new volume mid-playback is to cancel and re-speak the
    // remainder. Debounce so dragging the slider doesn't churn restarts.
    if (isSpeaking && !isPaused && !currentAudio &&
        (speechSynthesis.speaking || speechSynthesis.pending)) {
      clearTimeout(volChangeTimer);
      volChangeTimer = setTimeout(restartBrowserSpeech, 150);
    }
  };
  // iOS/iPadOS ignore HTMLMediaElement.volume in actual playback even though
  // assigning and reading the property appears to work. Detect the platform
  // directly and swap the dead control for an honest hardware-button note.
  (function configureVolumeControl() {
    if (usesDeviceVolumeButtons()) {
      const ctl = $('volControl');
      const note = $('volNote');
      if (ctl) ctl.hidden = true;
      if (note) note.hidden = false;
    }
  })();

  startBtn.onclick = startSpeak;
  pauseBtn.onclick = pauseSpeak;
  resumeBtn.onclick = resumeSpeak;
  stopBtn.onclick = stopAll;
  restartBtn.onclick = restartFromTop;
  $('download').onclick = downloadMp3;
  const loopBtn = $('loop');
  try { loopOn = localStorage.getItem('ra_loop') === '1'; } catch (e) {}
  const applyLoop = () => {
    loopBtn.setAttribute('aria-pressed', loopOn ? 'true' : 'false');
    loopBtn.classList.toggle('is-on', loopOn);
    loopBtn.textContent = loopOn ? 'Loop: on' : 'Loop';
    $('loopGapWrap').hidden = !loopOn;
  };
  const loopGapInput = $('loopGap');
  const clampGap = v => Math.max(0, Math.min(600, Math.round(+v || 0)));
  try { loopGapSec = clampGap(localStorage.getItem('ra_loop_gap')); } catch (e) {}
  loopGapInput.value = loopGapSec;
  loopGapInput.oninput = () => {
    loopGapSec = clampGap(loopGapInput.value);
    globalThis.readerDiagnostics?.record('loop_change');
    try { localStorage.setItem('ra_loop_gap', String(loopGapSec)); } catch (e) {}
  };
  applyLoop();
  loopBtn.onclick = () => {
    loopOn = !loopOn;
    globalThis.readerDiagnostics?.record('loop_change');
    try { localStorage.setItem('ra_loop', loopOn ? '1' : '0'); } catch (e) {}
    applyLoop();
  };
  $('subtitles').onclick = downloadSubtitles;

  // File upload (.txt / .md / .pdf / .docx) — button, picker, and drag-drop.
  const fileInput = $('fileInput');
  const fileBtn = $('fileBtn');
  const clearBtn = $('clearBtn');
  if (clearBtn) {
    clearBtn.onclick = () => {
      txt.value = '';
      const nameEl = $('fileName');
      if (nameEl) nameEl.textContent = '';
      // Same path as typing: stops any reading and resets the display and count.
      txt.dispatchEvent(new Event('input'));
      autoSize();
      txt.focus();
    };
  }
  // A pasted link on its own (into an empty box) becomes the article it points to.
  txt.addEventListener('paste', (e) => {
    const link = linkFromText(e.clipboardData && e.clipboardData.getData('text'));
    const replacingAll = txt.selectionStart === 0 && txt.selectionEnd === txt.value.length;
    if (link && (txt.value.trim() === '' || replacingAll)) {
      e.preventDefault();
      loadFromUrl(link);
      return;
    }
    // Pasted Markdown loses its symbols; words split across lines (PDFs,
    // e-books) are re-joined. Anything else pastes natively.
    const pasted = e.clipboardData && e.clipboardData.getData('text');
    if (!pasted) return;
    const isMd = looksLikeMarkdown(pasted);
    const cleaned = fixSplitWords(isMd ? stripMarkdown(pasted) : pasted);
    if (cleaned === pasted) return;
    e.preventDefault();
    const s0 = txt.selectionStart, e0 = txt.selectionEnd;
    const original = txt.value.slice(0, s0) + pasted + txt.value.slice(e0);
    txt.setRangeText(cleaned, s0, e0, 'end');
    txt.dispatchEvent(new Event('input'));
    autoSize();
    if (isMd) offerMarkdownUndo(original, txt.value);
  });
  const mdUndoBtn = $('mdUndoBtn');
  if (mdUndoBtn) {
    mdUndoBtn.onclick = () => {
      if (!mdUndo || txt.value !== mdUndo.after) { clearMarkdownUndo(); return; }
      txt.value = mdUndo.before;
      clearMarkdownUndo();
      txt.dispatchEvent(new Event('input'));
      autoSize();
      setStatus('Ready');
    };
  }
  // Any edit after the cleanup makes the undo stale.
  txt.addEventListener('input', () => {
    if (mdUndo && txt.value !== mdUndo.after) clearMarkdownUndo();
  });
  // /?voice=paid:<id> (the buying page's "Start listening" button) picks that voice once it is listed.
  let requestedVoice = null;
  try {
    const vm = location.search.match(/[?&]voice=([^&#]+)/);
    if (vm) {
      requestedVoice = decodeURIComponent(vm[1]);
      const rest = location.search.replace(/[?&]voice=[^&#]+/, '').replace(/^&/, '?');
      history.replaceState(null, '', location.pathname + (rest === '?' ? '' : rest) + location.hash);
    }
  } catch (e) {}
  // Shared from another app (e.g. an iPhone Shortcut): read-aloud.com/?url=<link>
  // Everything after "url=" is the link, so a Shortcut can append it unencoded
  // (its own ?a=1&b=2 stays intact); an encoded link works too.
  try {
    const m = location.search.match(/[?&]url=(.*)$/);
    let raw = m ? m[1] + location.hash : null;
    if (raw && /^https?%3A/i.test(raw)) raw = decodeURIComponent(raw);
    const shared = linkFromText(raw);
    if (shared) {
      const qs = location.search.slice(0, m.index).replace(/^\?/, '');
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
      loadFromUrl(shared);
    }
  } catch (e) {}
  if (fileBtn && fileInput) {
    fileBtn.onclick = () => fileInput.click();
    fileInput.addEventListener('change', () => {
      loadFile(fileInput.files && fileInput.files[0]);
      fileInput.value = ''; // so picking the same file again re-triggers change
    });
  }
  const hasFile = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
  ['dragenter', 'dragover'].forEach((ev) => txt.addEventListener(ev, (e) => {
    if (!hasFile(e)) return;
    e.preventDefault();
    txt.classList.add('drop-target');
  }));
  txt.addEventListener('dragleave', () => txt.classList.remove('drop-target'));
  txt.addEventListener('drop', (e) => {
    txt.classList.remove('drop-target');
    if (!hasFile(e)) return;
    e.preventDefault();
    loadFile(e.dataTransfer.files[0]);
  });

  // Manual scrolling in the reading pane pauses highlight auto-follow briefly.
  ['wheel', 'touchmove'].forEach((ev) =>
    disp.addEventListener(ev, () => { userScrolledAt = Date.now(); }, { passive: true }));

  // Click any word to jump the reading there (timed neural playback only —
  // word timestamps make the seek exact).
  disp.addEventListener('click', (e) => {
    const span = e.target && e.target.closest ? e.target.closest('#disp > span') : null;
    if (!span || span.dataset.off == null) return;
    seekToChar(+span.dataset.off);
  });

  // The progress bar is a scrubber during timed playback.
  progressBar.addEventListener('click', (e) => {
    if (!totalChars) return;
    const r = progressBar.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    seekToChar(Math.floor(frac * totalChars));
  });

  txt.addEventListener('input', () => {
    // Editing the text mid-read desyncs every offset the player relies on —
    // stop cleanly instead of highlighting the wrong words.
    if (isSpeaking) stopAll();
    invalidateSavedReading();
    clearError();
    buildDisplay();
    updateWordCount();
    refreshPaidLine();
    setStatus('Ready');
  });
  updateWordCount();
  window.addEventListener('resize', autoSize);
  window.addEventListener('keydown', handleShortcuts);

  // Show the premium default immediately. Browser voice discovery is flaky on
  // iOS and must be supplemental rather than a gate in front of the reader.
  setStatus('Loading voices...');
  populateVoiceSel();

  // Add any device voices that arrive promptly, preserving the premium pick.
  await loadBrowserVoices();
  populateVoiceSel();

  buildDisplay();
  autoSize();
  updateControls();
  setStatus('Ready');

  // Paid voices join the menu once the primary server lists them.
  globalThis.paidVoices?.ready.then(shown => {
    if (!shown) return;
    const info = requestedVoice && requestedVoice.startsWith('paid:') && globalThis.paidVoices.info(requestedVoice.slice(5));
    if (info && LANGS[info.locale.slice(0, 2)]) {
      langSel.value = info.locale.slice(0, 2);
      preferredVoices.set(langSel.value, requestedVoice);
      saveVoicePrefs();
    }
    populateVoiceSel();
  });

  // Background check — hide premium voices only if API is confirmed down
  checkApiAvailability().then(available => {
    if (!available) {
      apiAvailable = false;
      populateVoiceSel();
    }
  });
})();

/* ========== API CHECK ========== */
// Probes endpoints in priority order; sets activeTtsUrl to the first reachable one.
async function checkApiAvailability() {
  for (const url of TTS_ENDPOINTS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000 * attempt);
        const response = await fetch(`${url}/`, {
          method: 'GET',
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (response.ok) {
          if (activeTtsUrl !== url) {
            console.log(`Active TTS endpoint: ${url}`);
          }
          activeTtsUrl = url;
          console.log('Premium neural voices available');
          return true;
        }
      } catch (e) {
        console.warn(`API check ${url} attempt ${attempt} failed:`, e.message);
        if (attempt < 2) await new Promise(r => setTimeout(r, 500));
      }
    }
  }
  console.warn('All TTS endpoints unreachable - using browser voices only');
  return false;
}

// Re-check API availability every 5 minutes to catch outages and recoveries
setInterval(async () => {
  const available = await checkApiAvailability();
  if (available !== apiAvailable) {
    apiAvailable = available;
    populateVoiceSel();
    console.log(available ? 'Premium voices now available!' : 'Premium voices went offline.');
  }
}, 5 * 60 * 1000);

/* ========== VOICE LOADING ========== */
async function loadBrowserVoices() {
  browserVoices = speechSynthesis.getVoices();
  if (browserVoices.length) return;

  // Do not "kick" iOS with a silent utterance here. Mobile Safari can leave
  // that utterance pending until a user gesture; the real reading then queues
  // behind it and appears frozen, while init never replaces the HTML fallback
  // option. Wait briefly for voiceschanged without putting speech in the queue.
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (speechSynthesis.removeEventListener) {
        speechSynthesis.removeEventListener('voiceschanged', onVoicesChanged);
      } else if (speechSynthesis.onvoiceschanged === onVoicesChanged) {
        speechSynthesis.onvoiceschanged = null;
      }
      resolve();
    };
    const onVoicesChanged = () => {
      browserVoices = speechSynthesis.getVoices();
      if (browserVoices.length) finish();
    };
    const timeout = setTimeout(finish, 1000);
    if (speechSynthesis.addEventListener) {
      speechSynthesis.addEventListener('voiceschanged', onVoicesChanged);
    } else {
      speechSynthesis.onvoiceschanged = onVoicesChanged;
    }
  });

  browserVoices = speechSynthesis.getVoices();
}

function populateVoiceSel() {
  const lang = langSel.value;
  const preferred = preferredVoices.get(lang);
  voiceSel.innerHTML = '';

  const neuralVoices = NEURAL_VOICES[lang] || NEURAL_VOICES['en'];

  if (apiAvailable && neuralVoices.length) {
    const neuralGroup = document.createElement('optgroup');
    neuralGroup.label = 'Standard voices (free)';

    neuralVoices.forEach(v => {
      const opt = document.createElement('option');
      opt.value = `neural:${v.id}`;
      opt.textContent = `${v.name} - ${v.gender}`;
      neuralGroup.appendChild(opt);
    });

    voiceSel.appendChild(neuralGroup);
  }

  // Paid voices (listening time bought on premium-voices.html). They need the
  // free voices too, as the fallback when a paid reading can't continue.
  const paid = apiAvailable && globalThis.paidVoices?.shown() ? globalThis.paidVoices.voicesFor(lang) : [];
  [['standard', 'Premium voices'], ['hd', 'Advanced Premium voices']].forEach(([tier, label]) => {
    const list = paid.filter(v => v.tier === tier);
    if (!list.length) return;
    const paidGroup = document.createElement('optgroup');
    paidGroup.label = label;
    list.forEach(v => paidGroup.appendChild(new Option(v.label, v.value)));
    voiceSel.appendChild(paidGroup);
  });

  // Add browser voices - always available as fallback (limit to 5)
  const browserGroup = document.createElement('optgroup');
  browserGroup.label = 'Basic voices (this device, works offline)';

  const defaultOpt = document.createElement('option');
  defaultOpt.value = 'browser:-1';
  defaultOpt.textContent = 'Default Voice';
  browserGroup.appendChild(defaultOpt);

  // Filter browser voices by language and limit to 5
  const langVoices = browserVoices.filter(v => v.lang.startsWith(lang)).slice(0, 5);

  langVoices.forEach((v) => {
    const opt = document.createElement('option');
    const realIndex = browserVoices.indexOf(v);
    opt.value = `browser:${realIndex}`;
    opt.textContent = v.name.replace(/Microsoft |Google /, '');  // Shorten names
    browserGroup.appendChild(opt);
  });

  voiceSel.appendChild(browserGroup);

  // Keep the user's explicit pick when this rebuild was a background refresh
  // (5-min health probe) — those used to yank the
  // selection back to the default mid-session.
  if (preferred && [...voiceSel.options].some(o => o.value === preferred)) {
    voiceSel.value = preferred;
    updateVoiceStatus();
    return;
  }

  // Default selection: premium Edge first, then browser.
  if (apiAvailable && neuralVoices.length) {
    voiceSel.value = `neural:${neuralVoices[0].id}`;
  } else {
    voiceSel.value = 'browser:-1';
  }

  // Update status to show voice type
  updateVoiceStatus();
}

// Voice menu values are "<type>:<id>"; paid HD ids contain a colon of their own.
function splitVoiceValue(value) {
  const i = value.indexOf(':');
  return i === -1 ? [value, ''] : [value.slice(0, i), value.slice(i + 1)];
}

function refreshPaidLine() {
  globalThis.paidVoices?.render({ value: voiceSel.value, text: txt.value, speed: +rateSlider.value });
}

function updateVoiceStatus() {
  const [voiceType] = splitVoiceValue(voiceSel.value);
  refreshPaidLine();
  const indicator = document.getElementById('voice-type-indicator');
  if (indicator) {
    if (voiceType === 'neural' || voiceType === 'paid') {
      indicator.textContent = voiceType !== 'paid' ? 'Standard'
        : globalThis.paidVoices?.info(splitVoiceValue(voiceSel.value)[1])?.tier === 'hd' ? 'Advanced Premium' : 'Premium';
      indicator.className = 'voice-indicator voice-indicator--premium';
    } else {
      indicator.textContent = 'Basic';
      indicator.className = 'voice-indicator voice-indicator--browser';
    }
  }
}

// Update indicator when voice changes.
if (voiceSel) voiceSel.addEventListener('change', () => {
  preferredVoices.set(langSel.value, voiceSel.value);
  saveVoicePrefs();
  updateVoiceStatus();
  globalThis.readerDiagnostics?.record('voice_change');
});

/* ========== START SPEAK ========== */
function startSpeak() {
  if (isSpeaking) return;
  // A link on its own is never read out letter by letter: get the article it
  // points to first. This covers a link the paste handler never saw (typed,
  // dropped, autofilled), a Start tap while the article is still loading, and
  // a link left in the box after a failed fetch.
  const link = linkLoad ? null : linkFromText(txt.value);
  if (linkLoad || link) {
    initSharedAudio(); // unlock audio inside this tap; the reading starts after the fetch
    (linkLoad || loadFromUrl(link)).then((loaded) => {
      if (!loaded || isSpeaking || linkFromText(txt.value)) return;
      // Browser voices must start inside a tap, which the fetch has outlived.
      if (['neural', 'paid'].includes(splitVoiceValue(voiceSel.value)[0]) && apiAvailable) startSpeak();
      else setStatus('Article loaded. Press Start to listen.');
    });
    return;
  }
  if (!txt.value.trim()) {
    showError('Please type or paste some text first.');
    setStatus('Ready');
    return;
  }
  const [voiceType, rawVoiceId] = splitVoiceValue(voiceSel.value);
  if (voiceType === 'paid') {
    // Nothing to spend: say so up front instead of starting in a different voice.
    const pv = globalThis.paidVoices;
    const problem = !pv?.code() ? `${pv?.name(rawVoiceId) || 'This voice'} is a premium voice. Buy listening time (link under the voice menu), or pick a free Standard voice.`
      : pv.noTimeLeft() && !pv.canReplay() ? 'You have no listening time left. Buy more (link under the voice menu), or pick a free Standard voice.'
      : null;
    if (problem) {
      showError(problem);
      setStatus('Ready');
      refreshPaidLine();
      return;
    }
  }
  clearError();
  globalThis.paidVoices?.stopSample();
  initSharedAudio(); // unlock the shared element while we're in the tap's call stack
  isSpeaking = true;
  startBtn.disabled = true;

  // A new reading gives the paid voice a fresh chance after an earlier fallback.
  paidFallback = null;
  const voiceId = voiceType === 'paid' ? PAID_PREFIX + rawVoiceId : rawVoiceId;
  const timedVoice = (voiceType === 'neural' || voiceType === 'paid') && apiAvailable;

  globalThis.readerDiagnostics?.begin(timedVoice ? 'premium' : 'browser',
    voiceId, langSel.value, playbackDiagnosticState, READER_BUILD);

  if (timedVoice) {
    useTimedNeuralSpeech(voiceId);
  } else {
    useBrowserSpeech(voiceId);
  }
}

/* ========== TIMED NEURAL TTS (word-accurate playback) ========== */
// The /api/tts/timed endpoint returns, per segment, the MP3 audio plus a
// [time, char_offset] anchor for every spoken word. Those anchors drive the
// highlight (exact, not estimated), make every word clickable (seek), and
// let the tempo slider work live via playbackRate — audio is always
// synthesized at natural speed, so one cached synthesis serves every speed.

const SEGMENT_CHARS = 1200;         // ~75-90s of audio for fast-generating voices
const SHORT_SEGMENT_CHARS = 400;
// These voices can keep streaming valid audio beyond the server's 20-second
// synthesis ceiling. Shorter sections avoid timing out a healthy connection
// and sending the rest of the reading to the metered Render backup.
const SLOW_GENERATING_VOICES = new Set(['en-GB-HollieNeural', 'vi-VN-HoaiMyNeural']);
function segmentCharsForVoice(voiceId) {
  return SLOW_GENERATING_VOICES.has(voiceId) ? SHORT_SEGMENT_CHARS : SEGMENT_CHARS;
}
const POSITION_LS_PREFIX = 'ra_pos_';

function hashText(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + '_' + s.length;
}

// Split into sentence-grouped segments PRESERVING absolute char offsets.
// Unlike the legacy chunkText(), nothing is trimmed away invisibly: each
// segment records exactly which [start, end) slice of the textarea it speaks,
// so a server word anchor (relative) + seg.start = exact display position.
function segmentTextWithOffsets(text, maxLen) {
  const out = [];
  const re = /[^.!?।॥]+[.!?।॥]+[\s]*|[^.!?।॥]+$/g; // ।/॥ = Devanagari danda
  let segStart = -1, segEnd = -1;
  let m;

  const push = (s, e) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) out.push({ text: text.slice(s, e), start: s, end: e,
                          words: null, blob: null, fetching: null });
  };
  const addPiece = (ps, pe) => {
    if (segStart === -1) { segStart = ps; segEnd = pe; return; }
    if (pe - segStart > maxLen) { push(segStart, segEnd); segStart = ps; }
    segEnd = pe;
  };

  while ((m = re.exec(text)) !== null) {
    const ps = m.index, pe = m.index + m[0].length;
    if (pe - ps <= maxLen) { addPiece(ps, pe); continue; }
    // Oversized sentence: split at whitespace, or hard-cut when there is
    // none (CJK, long URLs) — offsets stay exact either way.
    let cur = ps;
    while (pe - cur > maxLen) {
      let cut = text.lastIndexOf(' ', cur + maxLen);
      if (cut <= cur) cut = cur + maxLen;
      // Never send half an emoji/non-BMP character at a hard section boundary.
      if (/[\uD800-\uDBFF]/.test(text[cut - 1]) && /[\uDC00-\uDFFF]/.test(text[cut])) cut--;
      addPiece(cur, cut);
      cur = cut;
    }
    if (cur < pe) addPiece(cur, pe);
  }
  if (segStart !== -1) push(segStart, segEnd);
  return out;
}

// Fetch one complete timed segment: audio (base64 MP3) + word anchors.
async function fetchTimedSegment(seg, voiceId, label, work) {
  return isPaidVoiceId(voiceId) ? fetchPaidOrFree(seg, voiceId, label) : fetchFreeSegment(seg, voiceId, label, work);
}

/* ---------- Paid voices ---------- */
// Paid voices exist only on the primary server. Each request charges the
// reader's code for that segment (the same text again within 24 hours is
// free). When a paid segment can't be had - out of time, code gone, server
// down or switched off - the rest of the reading continues in a free voice of
// the same language with a notice, as promised on the buying page.
const PAID_REQUEST_TIMEOUT_MS = 45000; // the server gives Azure 30s, then answers 504

class PaidVoiceError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

function freeVoiceFor(paidId) {
  const info = globalThis.paidVoices?.info(paidId.slice(PAID_PREFIX.length)) || {};
  const locale = info.locale || 'en-US';
  const list = NEURAL_VOICES[locale.slice(0, 2)] || NEURAL_VOICES.en;
  return (list.find(v => v.id.startsWith(locale) && v.gender === info.gender) ||
    list.find(v => v.gender === info.gender) || list[0]).id;
}

async function fetchPaidSegment(seg, voiceId, label) {
  const url = TTS_ENDPOINTS[0];
  const diagnosticHeaders = globalThis.readerDiagnostics?.headers() || {};
  const readingId = diagnosticHeaders['X-Reading-ID'];
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) await new Promise(r => setTimeout(r, 1500));
    const started = Date.now();
    const details = { endpoint: 'primary-paid', attempt, request_start: seg.start,
      request_chars: seg.text.length, http_status: 0, stage: 'network' };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PAID_REQUEST_TIMEOUT_MS);
    try {
      const r = await fetch(`${url}/api/tts/timed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...diagnosticHeaders },
        body: JSON.stringify({ text: seg.text, voice: voiceId, credit_code: globalThis.paidVoices?.code() || '' }),
        signal: controller.signal,
      });
      details.http_status = r.status;
      details.stage = 'response';
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw Object.assign(new PaidVoiceError(r.status, body.error || `http-${r.status}`),
          { remaining: body.remaining, canReplay: !!body.can_replay });
      }
      const remaining = r.headers.get('X-Credits-Remaining');
      if (remaining) globalThis.paidVoices?.noteRemaining(Number(remaining));
      const d = await r.json();
      details.stage = 'validation';
      const { spokenUnits, ...decoded } = decodeTimedResponse(seg, d, details, false, true);
      Object.assign(seg, decoded, { paidFellBack: false });
      details.stage = 'complete';
      details.request_ms = Date.now() - started;
      if (lastErr) recordTtsRequest('fetch_recovered', null, readingId, details);
      console.log(`Paid segment ${label}: ${seg.blob.size} bytes, ${seg.words.length} word anchors`);
      return seg;
    } catch (e) {
      lastErr = e instanceof PaidVoiceError ? e
        : new PaidVoiceError(0, e.name === 'AbortError' ? 'timeout' : (e.diagnosticCode || 'network'), e.message);
      details.request_ms = Date.now() - started;
      recordTtsRequest('fetch_error', e, readingId, details);
      console.warn(`Paid segment ${label} attempt ${attempt} failed:`, lastErr.code);
      // Slow (504: the audio lands in the server's cache and the retry is free)
      // and rate limits are worth one more try; everything else is final.
      if (![504, 429].includes(lastErr.status)) break;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastErr;
}

function paidFallbackNotice(voiceId, free, error) {
  const pv = globalThis.paidVoices;
  const paidName = pv?.name(voiceId.slice(PAID_PREFIX.length)) || 'The paid voice';
  const freeName = (Object.values(NEURAL_VOICES).flat().find(v => v.id === free)?.name || 'a free voice').replace(/ \(.*\)$/, '');
  if (error.code === 'not_enough' || error.code === 'no_code') {
    if (error.code === 'not_enough') pv?.noteRemaining(Number(error.remaining) || 0, !!error.canReplay);
    return `Your listening time ran out, so ${freeName} (free Standard voice) is reading the rest. Buy more time to keep ${paidName}.`;
  }
  if (error.code === 'unknown_code') {
    pv?.noteUnknownCode();
    return `The code saved in this browser no longer works, so ${freeName} (free Standard voice) is reading the rest.`;
  }
  return `${paidName} isn't available right now, so ${freeName} (free Standard voice) is reading the rest. Your place and your listening time are safe.`;
}

async function fetchPaidOrFree(seg, voiceId, label) {
  if (!(paidFallback && paidFallback.voiceId === voiceId)) {
    try {
      return await fetchPaidSegment(seg, voiceId, label);
    } catch (e) {
      // At zero the ledger can still authorize a 24-hour replay. Don't start
      // a different voice if the very first section isn't eligible.
      if (e.code === 'not_enough' && seg.checkReplay) throw e;
      // Another segment may have switched over while this one was in flight.
      if (!(paidFallback && paidFallback.voiceId === voiceId)) {
        const free = freeVoiceFor(voiceId);
        paidFallback = { voiceId, free, reason: e.code };
        // The cached parts of this reading now mix voices; a new Start asks for
        // the paid voice again (already-paid parts are free for 24 hours).
        timedCache = null;
        preparedDownload = null;
        showError(paidFallbackNotice(voiceId, free, e));
      }
    }
  }
  await fetchFreeSegment(seg, paidFallback.free, label);
  seg.paidFellBack = true;
  return seg;
}

async function fetchFreeSegment(seg, voiceId, label, work) {
  // Try the last-known-good endpoint first, then any other configured endpoint —
  // so a mini-PC outage fails over to Render instead of dropping to a browser voice
  // (which can't be downloaded). Missing endpoints fail cleanly as well.
  const urlOrder = ttsUrlOrder();
  const diagnosticHeaders = globalThis.readerDiagnostics?.headers() || {};
  const requestId = ttsRequestSequence = (ttsRequestSequence % 1000000) + 1;
  let requestAttempt = 0;
  let lastErr;
  let all404 = true;
  let primaryAnswered = false;
  let edgeErr = null;
  // The selected Edge voice on every host first. Only if all of them fail does
  // the primary's local backup voice speak this segment, so a throttled or
  // broken Edge never leaves the reader stopped (10/29 throttling incident).
  const plan = [...urlOrder.map(url => [url, 'edge']), [TTS_ENDPOINTS[0], 'backup']];
  for (const [url, engine] of plan) {
    if (engine === 'backup' && (all404 || !primaryAnswered)) break;
    for (let attempt = 1; attempt <= (engine === 'backup' ? 1 : 2); attempt++) {
      if (attempt > 1) await new Promise(r => setTimeout(r, 800 * attempt));
      // Don't initiate a metered retry after Stop or a seek away. An export
      // or playback waiting on this same promise always takes precedence.
      if (work?.session && (timed !== work.session || !isSpeaking ||
          !timed.segments.slice(timed.i, timed.i + 5).includes(seg) ||
          (timed.seekChar != null && segIndexForChar(timed.seekChar) !== timed.i))) {
        work.session.queued.delete(seg);
        throw new Error('Obsolete prefetch');
      }
      let timeout;
      const started = Date.now();
      const details = { endpoint: engine === 'backup' ? 'primary-backup'
          : url === TTS_ENDPOINTS[0] ? 'primary' : 'render',
        request_id: requestId, attempt: ++requestAttempt, request_start: seg.start,
        request_chars: seg.text.length, http_status: 0, stage: 'network' };
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(),
          engine === 'backup' ? BACKUP_REQUEST_TIMEOUT_MS : ttsRequestTimeout(url));
        const r = await fetch(`${url}/api/tts/timed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...diagnosticHeaders,
            'X-TTS-Request-ID': String(requestId), 'X-TTS-Attempt': String(requestAttempt) },
          // Ask explicitly for Edge so each host tries the selected voice
          // itself; the backup voice is requested only as the last resort.
          body: JSON.stringify({ text: seg.text, voice: voiceId, engine }),
          signal: controller.signal
        });
        details.http_status = r.status;
        if (url === TTS_ENDPOINTS[0] && r.status !== 404) primaryAnswered = true;
        details.stage = 'response';
        if (r.status === 404) {
          lastErr = ttsHttpError(404, 'timed endpoint unavailable');
          details.request_ms = Date.now() - started;
          lastErr.ttsDiagnostic = details;
          recordTtsRequest('fetch_error', lastErr, diagnosticHeaders['X-Reading-ID'], details);
          noteTtsFailure(url); // don't re-probe a knowingly-stale primary every segment
          break; // this server lacks the endpoint — try the next one, not more attempts
        }
        all404 = false;
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          if (r.status === 422 && err && err.code === 'unreadable_text') throw unreadableTextError(err.detail);
          throw ttsHttpError(r.status, err.detail);
        }
        const d = await r.json();
        details.stage = 'validation';
        const { spokenUnits, ...decoded } = decodeTimedResponse(seg, d, details, engine === 'backup');
        if (spokenUnits < seg.text.length && !splitSegmentAt(seg, spokenUnits)) {
          throw ttsValidationError('incomplete-audio', 'voice server returned incomplete audio');
        }
        Object.assign(seg, decoded);
        seg.audioSeconds = Number.isFinite(d.duration_ms) && d.duration_ms > 0
          ? d.duration_ms / 1000 : seg.blob.size / 6000; // 48 kbps Edge MP3
        seg.fetchSeconds = (Date.now() - started) / 1000;
        details.stage = 'complete';
        details.request_ms = Date.now() - started;
        if (lastErr || activeTtsUrl !== url) {
          recordTtsRequest('fetch_recovered', null, diagnosticHeaders['X-Reading-ID'], details);
        }
        // A backup render says nothing about whether this host's Edge works.
        if (engine === 'edge') noteTtsSuccess(url);
        console.log(`Timed segment ${label}: ${seg.blob.size} bytes, ${seg.words.length} word anchors`);
        return seg;
      } catch (e) {
        all404 = false;
        lastErr = e;
        details.request_ms = Date.now() - started;
        e.ttsDiagnostic = details;
        if (e.code === 'unreadable_text') {
          // Final, and no fault of this host: no failover, no backup voice.
          seg.unreadable = true;
          recordTtsRequest('fetch_error', e, diagnosticHeaders['X-Reading-ID'], details);
          throw e;
        }
        if (engine === 'edge') noteTtsFailure(url);
        console.warn(`Timed segment ${label} via ${url} (${engine}) attempt ${attempt} failed:`, e.message);
        recordTtsRequest('fetch_error', e, diagnosticHeaders['X-Reading-ID'], details);
        // Keep the Edge failure as the reported cause; the backup voice was
        // only a last resort (and may not exist for this language).
        if (engine === 'backup') lastErr = edgeErr || e;
        else edgeErr = e;
        // Retrying the same connection after a hard timeout recreated the exact
        // multi-minute wait that failover is supposed to prevent.
        if (switchTtsEndpoint(e, url)) break;
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  // Retain the error classification for diagnostics; the player stops cleanly.
  if (all404) {
    const e = lastErr || new Error('timed endpoint unavailable');
    e.legacy = true;
    throw e;
  }
  throw lastErr || new Error('segment fetch failed');
}

// Playback and exports can share the same in-flight segment. A completed old
// request only updates its own segment, never a newer document's session.
function ensureTimedSegment(seg, voiceId, label, session = null) {
  if (seg.blob) return Promise.resolve(seg);
  if (seg.unreadable) {
    // Already answered: the voice has nothing to say here. Do not ask again.
    const known = Promise.reject(unreadableTextError());
    known.catch(() => {});
    return known;
  }
  if (seg.fetching) {
    if (!session && seg.work) seg.work.session = null;
    return seg.fetching;
  }
  const work = seg.work = { session };
  const request = fetchTimedSegment(seg, voiceId, label, work);
  seg.fetching = request;
  const clear = () => {
    if (seg.fetching === request) { seg.fetching = null; seg.work = null; }
  };
  request.then(clear, clear); // handle background failures without swallowing them
  return request;
}

// For the player and the exports: a segment the voice cannot read is left
// out (seg.unreadable), it does not fail the whole reading.
async function ensureReadableSegment(seg, voiceId, label) {
  try {
    await ensureTimedSegment(seg, voiceId, label);
  } catch (e) {
    if (e.code !== 'unreadable_text') throw e;
  }
}

// Tell the reader once per reading that some text was passed over.
function noteSkippedText(session) {
  if (session.skipNoted) return;
  session.skipNoted = true;
  showError(SKIPPED_TEXT_NOTICE);
}

// Split `seg` so it covers only its first `n` chars; the rest becomes a new,
// unfetched segment right after it in the shared segments array.
// Returns false when the segment is not in a live reading (nothing to split
// into), so the caller rejects the partial audio instead of skipping text.
function splitSegmentAt(seg, n) {
  const arr = (timed && timed.segments) || (lastRead && lastRead.segments);
  const idx = arr ? arr.indexOf(seg) : -1;
  const restText = seg.text.slice(n).replace(/^\s+/, '');
  if (idx === -1) return false;
  if (!restText) return true; // only whitespace was left unspoken
  const restStart = seg.start + (seg.text.length - restText.length);
  arr.splice(idx + 1, 0, { text: restText, start: restStart, end: seg.end });
  seg.text = seg.text.slice(0, n).replace(/\s+$/, '');
  seg.end = seg.start + seg.text.length;
  return true;
}

function segIndexForChar(ch) {
  if (!timed) return -1;
  const segs = timed.segments;
  for (let i = 0; i < segs.length; i++) {
    if (ch < segs[i].end) return i;
  }
  return segs.length - 1;
}

// Audio time (seconds, natural rate) of the last word starting at or before ch.
function wordTimeForChar(seg, ch) {
  if (!seg.words || !seg.words.length) return 0;
  let t = 0;
  for (const w of seg.words) {
    if (w[1] <= ch) t = w[0]; else break;
  }
  return Math.max(0, t - 0.05);
}

// Jump the reading to a character position (word click / scrubber / resume).
function seekToChar(ch) {
  if (!timed || !isSpeaking) return;
  ch = Math.max(0, Math.min(totalChars - 1, ch));
  const idx = segIndexForChar(ch);
  if (idx === -1) return;
  progChar = ch;
  globalThis.readerDiagnostics?.record('seek');
  resetTimeEstimate(ch);
  updateMeter(progChar); // instant visual feedback even while audio catches up
  const seg = timed.segments[idx];
  if (idx === timed.i && timed.curSeg === seg && currentAudio) {
    // Same segment: direct seek. Works paused too — stays paused at the new spot.
    try { currentAudio.currentTime = wordTimeForChar(seg, ch); } catch (e) {}
    return;
  }
  timed.seekChar = ch;
  if (audioResolve) audioResolve(); // abandon the current segment's playback
}

// "From start" button: back to the first word without fiddling with the bar.
function restartFromTop() {
  if (!isSpeaking) return;
  if (timed) {
    seekToChar(0);
    if (isPaused) resumeSpeak();
    return;
  }
  // Browser voices can't seek — restart the reading from the top.
  stopAll();
  startSpeak();
}

function savePosition(key, ch) {
  try { localStorage.setItem(key, JSON.stringify({ c: Math.floor(ch), t: Date.now() })); } catch (e) {}
}
function loadPosition(key) {
  try {
    const d = JSON.parse(localStorage.getItem(key) || 'null');
    if (!d) return 0;
    if (Date.now() - d.t > 30 * 86400000) { localStorage.removeItem(key); return 0; }
    return d.c || 0;
  } catch (e) { return 0; }
}
function clearPosition(key) {
  try { localStorage.removeItem(key); } catch (e) {}
}

async function useTimedNeuralSpeech(voiceId) {
  setStatus('Loading audio...');
  isSpeaking = true;
  isPaused = false;
  downloadBlobs = [];
  $('download').disabled = true;
  $('subtitles').disabled = true;
  updateControls();
  setupMediaSession();
  setMediaPlaybackState('playing');

  const text = txt.value;
  totalChars = text.length;
  progChar = 0;
  resetPlaybackClock();

  const key = hashText(text) + '|' + voiceId;
  let segments;
  const paidCode = voiceId.startsWith('premium:') ? globalThis.paidVoices?.code() : null;
  if (timedCache && timedCache.key === key && timedCache.paidCode === paidCode &&
      (!paidCode || Date.now() - timedCache.created < 86400000)) {
    segments = timedCache.segments; // reuse already-fetched audio after a Stop
  } else {
    segments = segmentTextWithOffsets(text, segmentCharsForVoice(voiceId));
    timedCache = { key, segments, paidCode, created: Date.now() };
    preparedDownload = null;
  }
  if (!segments.length) { finish(); return; }

  const session = timed = {
    voiceId, segments, i: 0, seekChar: null, curSeg: null,
    queued: new WeakSet(),
    posKey: POSITION_LS_PREFIX + hashText(text),
  };
  const ownsSession = () => isSpeaking && timed === session;
  lastRead = { key, segments, voiceId, diagnosticId: globalThis.readerDiagnostics?.readingId() };
  updateExportControls();

  // Only actual completion clears a saved position; short readings and the
  // final few words must resume too.
  const saved = loadPosition(timed.posKey);
  if (Number.isFinite(saved) && saved > 0 && saved < totalChars) {
    timed.seekChar = saved;
    progChar = saved;
    resetTimeEstimate(saved);
    setStatus('Resuming where you left off — press From start to start over.');
  }

  startProgressLoop();

  let firstSection = true;
  try {
    while (ownsSession()) {
      // A requested jump (word click / scrubber / resume) picks the segment.
      if (timed.seekChar != null) {
        const idx = segIndexForChar(timed.seekChar);
        if (idx === -1) timed.seekChar = null; else timed.i = idx;
      }
      if (timed.i >= segments.length) {
        // Looping a text with nothing readable would spin without a pause.
        if (!loopOn || !session.played) break;
        // Loop: every segment is already cached, so replaying is instant.
        clearPosition(timed.posKey);
        await loopGapWait(ownsSession);
        if (!ownsSession()) return;
        timed.i = 0;
        progChar = 0;
        resetPlaybackClock(0);
        continue;
      }

      // Respect Pause across segment boundaries (the old player didn't:
      // pausing in a gap let the next chunk start playing over "Paused").
      while (isPaused && ownsSession()) {
        await new Promise(r => setTimeout(r, 150));
      }
      if (!ownsSession()) return;

      const seg = segments[timed.i];
      if (!seg.blob && !seg.unreadable) {
        // Mid-reading gap: keep the media element playing (silent loop) while
        // we wait, so a screen-off Android tab stays an active media session
        // instead of going idle and getting throttled/frozen ("pauses every
        // few minutes" overnight). playTimedSegment swaps the src back.
        if (timed.i > 0) startSilentKeepAlive();
        setStatus(`Loading part ${timed.i + 1} of ${segments.length}...`);
        seg.checkReplay = firstSection && paidCode && globalThis.paidVoices.noTimeLeft();
        await ensureReadableSegment(seg, voiceId, `${timed.i + 1}/${segments.length}`);
        if (!ownsSession()) return;
      }

      if (seg.unreadable) {
        // Nothing here this voice can say (another language, or only symbols):
        // move on to the next part instead of stopping the reading.
        if (timed.seekChar != null && segIndexForChar(timed.seekChar) !== timed.i) continue;
        timed.seekChar = null;
        if (HAS_LETTERS.test(seg.text)) noteSkippedText(session);
        progChar = seg.end;
        timed.i++;
        continue;
      }

      firstSection = false;
      // Pause may have arrived while the request was in flight.
      while (isPaused && ownsSession()) {
        await new Promise(r => setTimeout(r, 150));
      }
      if (!ownsSession()) return;

      // A seek that arrived during the fetch may point at a different segment.
      if (timed.seekChar != null && segIndexForChar(timed.seekChar) !== timed.i) continue;

      let startAt = 0;
      if (timed.seekChar != null) {
        startAt = wordTimeForChar(seg, timed.seekChar);
        timed.seekChar = null;
      }

      const via = seg.paidFellBack ? ' · free voice' : seg.engine === 'premium' ? ''
        : seg.engine && seg.engine !== 'edge' ? ' · backup voice' : '';
      setStatus((segments.length > 1 ? `Playing (${timed.i + 1}/${segments.length})...` : 'Playing...') + via);
      if (seg.engine === 'premium') globalThis.paidVoices?.noteHeard(voiceId.slice(PAID_PREFIX.length), 'reading');
      if (seg.skippedLetters) noteSkippedText(session);
      session.played = true;
      await playTimedSegment(seg, startAt);
      if (!ownsSession()) return;
      if (timed.seekChar != null) continue; // a click interrupted playback — re-route
      progChar = seg.end;
      timed.i++;
    }

    if (ownsSession()) {
      clearPosition(timed.posKey);
      downloadBlobs = segments.map(s => s.blob).filter(Boolean);
      timed = null;
      finish();
      updateExportControls();
      if (segments.every(s => s.unreadable)) {
        // "Finished" would be wrong: not one word was spoken.
        setStatus('Nothing was read');
        showError(segments.some(s => HAS_LETTERS.test(s.text)) ? UNREADABLE_TEXT_NOTICE : NOTHING_TO_READ_NOTICE);
      }
    }
  } catch (error) {
    // A stopped reading's success OR failure must not touch a newer session.
    if (!ownsSession()) return;
    if (error.code === 'not_enough' && firstSection) {
      stopAll();
      invalidateSavedReading();
      showError('You have no listening time left for this section. Buy more or pick a free Standard voice.');
      return;
    }
    console.error('Timed TTS error:', error);
    globalThis.readerDiagnostics?.capture?.('reading_error', error, undefined,
      { ...error.ttsDiagnostic, code: ttsFailureCode(error) });
    globalThis.readerDiagnostics?.end('stop');
    pausePlaybackClock();
    if (currentAudio) {
      try { currentAudio.pause(); } catch (e) {}
      currentAudio = null;
    }
    if (timed) savePosition(timed.posKey, progChar);
    timed = null;
    if (!isSpeaking) return; // the user pressed Stop during the failure
    // Never silently swap accents in the middle of a premium reading. Keep the
    // saved position and let the reader retry the same selected voice.
    if (audioResolve) {
      audioResolve();
      audioResolve = null;
    }
    isSpeaking = false;
    isPaused = false;
    downloadBlobs = [];
    updateExportControls();
    stopKeepAlive();
    stopSilentKeepAlive();
    setMediaPlaybackState('none');
    setStatus('Voice unavailable — press Start to retry.');
    showError('The selected voice is temporarily unavailable. Your place is saved.');
    updateControls();
  }
}

// Size the queue in seconds of listening time. Protect rapid playback,
// short segments and locked screens without fetching five minutes by default.
function replenishSpeech(s, audio) {
  if (!s || s !== timed || !isSpeaking || isPaused || s.seekChar != null ||
      !s.curSeg || s.segments[s.i] !== s.curSeg || audio !== currentAudio) return;
  const speed = audio.playbackRate || 1;
  const duration = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration : s.curSeg.audioSeconds || s.curSeg.text.length / 18;
  let seconds = Math.max(0, duration - audio.currentTime) / speed;
  const target = document.hidden ? 120 : Math.min(90, Math.max(45, 2 * (s.curSeg.fetchSeconds || 0)));
  const cap = isPaidVoiceId(s.voiceId) ? 1 : 4;
  // If a full backup deadline still fits, let the primary's cooldown
  // expire. Recheck on timeupdate, speed changes and screen lock.
  if (cap > 1 && !document.hidden && seconds > Math.max(60, target) &&
      ttsUrlOrder()[0] !== TTS_ENDPOINTS[0]) return;
  for (let k = 1; k <= cap; k++) {
    const next = s.segments[s.i + k];
    if (!next || (k > 1 && seconds >= target)) break;
    if (next.unreadable) continue;
    if (!next.blob && !next.fetching && !s.queued.has(next)) {
      s.queued.add(next);
      ensureTimedSegment(next, s.voiceId, `${s.i + k + 1}/${s.segments.length}`, s);
    }
    if (next.blob || next.fetching) seconds += (next.audioSeconds || next.text.length / 18) / speed;
  }
}

// Play one fetched segment on the shared (gesture-unlocked) element.
function playTimedSegment(seg, startAtSec) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(seg.blob);
    const audio = sharedAudio || (sharedAudio = new Audio());
    detachChunkHandlers(audio);
    try { audio.pause(); } catch (e) { /* pausing an idle element is a no-op */ }
    audio.loop = false; // may still be set from the silent keep-alive loop
    audio.src = url;
    audio.volume = +volSlider.value;
    try { audio.preservesPitch = true; } catch (e) {}
    audio.playbackRate = +rateSlider.value; // live tempo; audio is natural-rate
    currentAudio = audio;
    timed.curSeg = seg;
    const session = timed;
    const refill = () => replenishSpeech(session, audio);
    audio.ontimeupdate = refill;
    audio.addEventListener('ratechange', refill);
    document.addEventListener('visibilitychange', refill);

    let done = false;
    let lastT = -1;
    let lastAdvanceAt = Date.now();

    function settle(fn, arg) {
      if (done) return;
      done = true;
      document.removeEventListener('visibilitychange', refill);
      audio.removeEventListener('ratechange', refill);
      pausePlaybackClock();
      clearInterval(watchdog);
      audioResolve = null;
      detachChunkHandlers(audio);
      URL.revokeObjectURL(url);
      if (currentAudio === audio) currentAudio = null;
      if (timed && timed.curSeg === seg) timed.curSeg = null;
      fn(arg);
    }

    // Stuck-playback watchdog: fires only when audio SHOULD be advancing but
    // isn't. Unlike the old flat 5-minute timer, a long user pause never
    // trips it (that timer silently un-paused and skipped ahead).
    const watchdog = setInterval(() => {
      if (done) return;
      if (isPaused || audio.ended) { lastAdvanceAt = Date.now(); return; }
      if (audio.currentTime !== lastT) {
        lastT = audio.currentTime;
        lastAdvanceAt = Date.now();
        return;
      }
      // Silently suspended (no stalled/waiting event fired): nudge it before
      // the 45s give-up, so a screen-lock suspend resumes instead of ending.
      if (audio.paused && Date.now() - lastAdvanceAt > 10000) retryPlay();
      if (Date.now() - lastAdvanceAt > 45000) {
        globalThis.readerDiagnostics?.record('stalled', 'timeout');
        audio.pause();
        settle(reject, new Error('Audio playback stalled — retry from the saved position'));
      }
    }, 5000);

    audioResolve = () => settle(resolve); // stopAll()/seek unblock instantly

    audio.onended = () => settle(resolve);
    audio.onplaying = () => {
      if (!done && currentAudio === audio) {
        startPlaybackClock();
        refill();
        globalThis.readerDiagnostics?.record('playing');
      }
    };
    audio.onpause = () => {
      if (!done && currentAudio === audio) {
        pausePlaybackClock();
        if (audio.paused && !audio.ended && !isPaused) globalThis.readerDiagnostics?.record('unexpected_pause');
      }
    };
    audio.onerror = () => {
      const code = audio.error ? audio.error.code : 'unknown';
      globalThis.readerDiagnostics?.record('audio_error', 'audio-' + code);
      settle(reject, new Error('Audio error (code ' + code + ')'));
    };

    // Screen-lock resume nudge — same rules as the legacy player.
    let lastRetryAt = 0;
    const retryPlay = () => {
      if (done || isPaused) return;
      if (audio.src !== url) return;
      if (!audio.paused || audio.ended) return;
      const now = Date.now();
      if (now - lastRetryAt < 1000) return;
      lastRetryAt = now;
      console.warn('Audio suspended mid-clip, resuming play...');
      audio.play().catch(err => {
        if (!done && currentAudio === audio) globalThis.readerDiagnostics?.record('play_rejected',
          err.name === 'NotAllowedError' ? 'not-allowed' : 'unknown');
      });
    };
    audio.onstalled = () => {
      if (!done && currentAudio === audio) globalThis.readerDiagnostics?.record('stalled');
      retryPlay();
    };
    audio.onwaiting = () => {
      if (done || currentAudio !== audio) return;
      pausePlaybackClock();
      globalThis.readerDiagnostics?.record('waiting');
      retryPlay();
    };

    if (startAtSec > 0) {
      try { audio.currentTime = startAtSec; } catch (e) {}
    }
    audio.play().then(() => {
      if (done) return;
      // If the seek was requested before metadata loaded, apply it now.
      if (startAtSec > 0 && Math.abs(audio.currentTime - startAtSec) > 1) {
        try { audio.currentTime = startAtSec; } catch (e) {}
      }
    }).catch((err) => {
      if (!done) globalThis.readerDiagnostics?.record('play_rejected', err.name === 'NotAllowedError' ? 'not-allowed' : 'unknown');
      settle(reject, new Error('play() rejected: ' + err.message));
    });
  });
}

/* ========== NEURAL TTS (Edge TTS API) ========== */

// Fetch a single chunk with bounded retry/backoff, sharing the timed player's
// cooldown and immediate failover on timeout. Returns an audio Blob or throws.
async function fetchChunkWithRetry(text, voiceId, chunkIndex, rate = +rateSlider.value, segmentStart = -1) {
  const diagnosticHeaders = globalThis.readerDiagnostics?.headers() || {};
  const urlOrder = ttsUrlOrder();
  const requestId = ttsRequestSequence = (ttsRequestSequence % 1000000) + 1;
  let requestAttempt = 0;
  let lastErr;
  for (const url of urlOrder) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1) await new Promise(r => setTimeout(r, 1000 * attempt));
      let timeout;
      const started = Date.now();
      const details = { endpoint: url === TTS_ENDPOINTS[0] ? 'primary' : 'render',
        request_id: requestId, attempt: ++requestAttempt, request_start: segmentStart,
        request_chars: text.length, http_status: 0, stage: 'network' };
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), ttsRequestTimeout(url));
        console.log(`Fetching TTS chunk ${chunkIndex + 1} via ${url} (attempt ${attempt})`);
        const response = await fetch(`${url}/api/tts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...diagnosticHeaders,
            'X-TTS-Request-ID': String(requestId), 'X-TTS-Attempt': String(requestAttempt) },
          body: JSON.stringify({
            text,
            voice: voiceId,
            rate: rateToApiFormat(rate),
            pitch: '+0Hz'
          }),
          signal: controller.signal
        });
        details.http_status = response.status;
        details.stage = 'response';
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          throw ttsHttpError(response.status, error.detail);
        }
        const blob = await response.blob();
        details.audio_bytes = blob.size;
        details.stage = 'validation';
        if (blob.size < 100) throw ttsValidationError('audio-too-small', 'Audio blob too small');
        details.stage = 'complete';
        details.request_ms = Date.now() - started;
        if (lastErr || activeTtsUrl !== url) {
          recordTtsRequest('fetch_recovered', null, diagnosticHeaders['X-Reading-ID'], details);
        }
        noteTtsSuccess(url);
        console.log(`Got audio blob for chunk ${chunkIndex + 1}, size: ${blob.size}`);
        return blob;
      } catch (e) {
        lastErr = e;
        details.request_ms = Date.now() - started;
        e.ttsDiagnostic = details;
        noteTtsFailure(url);
        console.warn(`Chunk ${chunkIndex + 1} via ${url} attempt ${attempt} failed:`, e.message);
        recordTtsRequest('fetch_error', e, diagnosticHeaders['X-Reading-ID'], details);
        if (switchTtsEndpoint(e, url)) break;
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  throw lastErr || new Error(`All TTS endpoints failed for chunk ${chunkIndex + 1}`);
}

// Legacy chunked player — only used if /api/tts/timed 404s (server mid-deploy).
async function useNeuralSpeechLegacy(voiceId) {
  setStatus('Loading audio...');
  isSpeaking = true;
  isPaused = false;
  downloadBlobs = [];
  $('download').disabled = true;
  $('subtitles').disabled = true;
  updateControls();
  setupMediaSession();
  setMediaPlaybackState('playing');
  startProgressLoop();

  const chunks = chunkText(txt.value, 1500); // ~3s TTFB vs ~9s at 4500; pipelined
  progChar = 0;
  resetPlaybackClock();
  totalChars = txt.value.length;

  const MAX_ERRORS = 3;
  let consecutiveErrors = 0;

  console.log(`Neural TTS: ${chunks.length} chunks, sizes: [${chunks.map(c => c.length)}], voice: ${voiceId}`);

  // Kick off the first fetch immediately so audio starts as fast as possible.
  // Each subsequent fetch starts as soon as the previous chunk begins playing,
  // so the next blob is ready (or nearly ready) when the current one finishes.
  let nextFetch = fetchChunkWithRetry(chunks[0], voiceId, 0);

  try {
    for (let i = 0; i < chunks.length; i++) {
      if (!isSpeaking) break;

      // Await the pre-fetched blob for this chunk
      let audioBlob;
      try {
        setStatus(`Loading chunk ${i + 1}/${chunks.length}...`);
        audioBlob = await nextFetch;
        console.log(`Chunk ${i + 1} fetched: ${audioBlob.size} bytes`);
      } catch (fetchError) {
        console.error(`Chunk ${i + 1} fetch failed:`, fetchError.message);
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_ERRORS) {
          throw new Error(`Fetch failed: ${fetchError.message}`);
        }
        progChar += chunks[i].length;
        showError(`Chunk ${i + 1} skipped (${fetchError.message})`);
        if (i + 1 < chunks.length) {
          nextFetch = fetchChunkWithRetry(chunks[i + 1], voiceId, i + 1);
        }
        await new Promise(r => setTimeout(r, 500));
        clearError();
        continue;
      }

      // Start fetching the next chunk while this one plays
      if (i + 1 < chunks.length) {
        nextFetch = fetchChunkWithRetry(chunks[i + 1], voiceId, i + 1);
      }

      downloadBlobs.push(audioBlob);
      setStatus(chunks.length > 1 ? `Playing (${i + 1}/${chunks.length})...` : 'Playing...');

      try {
        await playAudioBlob(audioBlob, chunks[i].length);
        consecutiveErrors = 0;
      } catch (playError) {
        console.error(`Chunk ${i + 1} playback failed:`, playError.message);
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_ERRORS) {
          throw new Error(`Playback failed: ${playError.message}`);
        }
        showError(`Chunk ${i + 1}: ${playError.message}`);
        await new Promise(r => setTimeout(r, 500));
        clearError();
      }

      progChar += chunks[i].length;
    }

    if (isSpeaking) finish();

  } catch (error) {
    console.error('Neural TTS error:', error);
    pausePlaybackClock();

    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }

    setStatus('Switching to browser voice...');
    showError(`Voice error: ${error.message}. Using a Basic voice.`);
    await new Promise(r => setTimeout(r, 2000));
    clearError();

    // The user may have pressed Stop during the 2s "switching" delay above —
    // stopAll() flips isSpeaking false. Don't start an orphaned browser read
    // over a read they explicitly stopped. Guard on isSpeaking ONLY (not
    // isPaused: a pause during the window should still get the fallback).
    if (!isSpeaking) return;

    // Continue from where the premium read died, not from the top.
    useBrowserSpeech('-1', Math.floor(progChar));
  }
}

function playAudioBlob(blob, chunkLength) {
  return new Promise((resolve, reject) => {
    console.log('playAudioBlob: size:', blob.size, 'type:', blob.type);
    if (blob.size < 100) {
      reject(new Error('Audio blob too small (' + blob.size + ' bytes)'));
      return;
    }
    const url = URL.createObjectURL(blob);
    // Reuse the gesture-unlocked element so chunk N+1 may start screen-off.
    // Quiesce it BEFORE the src swap: pause it and strip the previous chunk's
    // handlers, so no leftover timeupdate/stall-retry from the finished chunk
    // fires against this one (that bleed-through is the skip/rewind/loop bug).
    // Keep the SAME element object — that's what preserves the iOS/Android
    // gesture unlock that lets play() run with the screen locked.
    const audio = sharedAudio || (sharedAudio = new Audio());
    detachChunkHandlers(audio);
    try { audio.pause(); } catch (e) { /* pausing an idle element is a no-op */ }
    audio.loop = false; // may still be set from the silent keep-alive loop
    audio.src = url; // assigning a new src resets currentTime to 0 for this chunk
    audio.volume = +volSlider.value;
    currentAudio = audio;

    const chunkStart = progChar;
    neuralChunkStart = chunkStart;
    neuralChunkLen = chunkLength;
    let done = false;

    function cleanup() {
      pausePlaybackClock();
      clearTimeout(safetyTimer);
      // Detach this chunk's handlers immediately so a late stall/waiting/error
      // event (e.g. from the about-to-be-revoked blob URL) can't fire a retry
      // or rewind the meter after we've already resolved.
      detachChunkHandlers(audio);
      URL.revokeObjectURL(url);
      if (currentAudio === audio) currentAudio = null;
    }

    // Safety timeout: if onended never fires (browser bug), resolve after
    // estimated duration + generous buffer so the queue doesn't hang forever.
    const safetyTimer = setTimeout(() => {
      if (done) return;
      console.warn('playAudioBlob: safety timeout — onended never fired, resolving');
      done = true;
      audioResolve = null;
      cleanup();
      resolve();
    }, 5 * 60 * 1000); // 5 minutes max per chunk

    // Expose resolve so stopAll() can unblock this promise immediately
    audioResolve = () => {
      if (done) return;
      done = true;
      audioResolve = null;
      cleanup();
      resolve();
    };

    audio.ontimeupdate = () => {
      if (audio.duration) {
        const chunkProgress = audio.currentTime / audio.duration;
        const currentChar = chunkStart + Math.floor(chunkProgress * chunkLength);
        updateMeter(currentChar);
      }
    };

    audio.onplaying = () => { if (!done && currentAudio === audio) startPlaybackClock(); };
    audio.onpause = () => { if (!done && currentAudio === audio) pausePlaybackClock(); };

    audio.onended = () => {
      if (done) return;
      done = true;
      audioResolve = null;
      cleanup();
      resolve();
    };

    audio.onerror = () => {
      if (done) return;
      done = true;
      audioResolve = null;
      const code = audio.error ? audio.error.code : 'unknown';
      const msg = audio.error ? audio.error.message : '';
      console.error('playAudioBlob error: code=' + code, msg);
      cleanup();
      reject(new Error('Audio error (code ' + code + '): ' + (msg || 'playback failed')));
    };

    // The chunk's MP3 is already fully in memory (we awaited the whole blob),
    // so a `waiting`/`stalled` here is a transient decode hiccup or an OS
    // suspend on screen-lock — never a download stall. Only nudge play() when
    // the element has genuinely fallen paused mid-clip (the screen-lock resume
    // case f453e7d added); skip it during normal buffering, across a chunk
    // boundary, or once finished — calling play() then is what produced the
    // skip/rewind storm. Debounced so it can't hammer on a throttled tab.
    let lastRetryAt = 0;
    const retryPlay = () => {
      if (done || isPaused) return;
      if (audio.src !== url) return;             // the next chunk already took the element
      if (!audio.paused || audio.ended) return;  // still playing or finished — leave it alone
      const now = Date.now();
      if (now - lastRetryAt < 1000) return;      // at most ~1 resume nudge per second
      lastRetryAt = now;
      console.warn('Audio suspended mid-clip, resuming play...');
      audio.play().catch(() => {}); // silent — onerror handles a real failure
    };
    audio.onstalled = retryPlay;
    audio.onwaiting = () => {
      if (done || currentAudio !== audio) return;
      pausePlaybackClock();
      retryPlay();
    };

    audio.playbackRate = 1; // Rate is handled by API
    audio.oncanplaythrough = () => {
      console.log('playAudioBlob: canplaythrough, duration:', audio.duration);
    };
    audio.play().catch((err) => {
      if (done) return;
      done = true;
      audioResolve = null;
      cleanup();
      reject(new Error('play() rejected: ' + err.message));
    });
  });
}

function chunkText(text, maxLength) {
  const chunks = [];
  const sentences = text.match(/[^.!?।॥]+[.!?।॥]+[\s]*/g) || [];

  // Capture trailing text that doesn't end in .!? (the regex silently drops it)
  const matchedLen = sentences.reduce((sum, s) => sum + s.length, 0);
  if (matchedLen < text.length) {
    const remainder = text.slice(matchedLen);
    if (remainder.trim()) sentences.push(remainder);
  }

  // Fallback: if no sentences found at all, hard-split at word boundaries
  if (!sentences.length) {
    let remaining = text;
    while (remaining.length > maxLength) {
      let splitIdx = remaining.lastIndexOf(' ', maxLength);
      if (splitIdx <= 0) splitIdx = maxLength;
      chunks.push(remaining.slice(0, splitIdx).trim());
      remaining = remaining.slice(splitIdx).trim();
    }
    if (remaining.trim()) chunks.push(remaining.trim());
    return chunks;
  }

  let currentChunk = '';
  for (const sentence of sentences) {
    // If a single sentence exceeds maxLength, split it at word boundaries
    if (sentence.length > maxLength) {
      if (currentChunk.trim()) {
        chunks.push(currentChunk.trim());
        currentChunk = '';
      }
      let remaining = sentence;
      while (remaining.length > maxLength) {
        let splitIdx = remaining.lastIndexOf(' ', maxLength);
        if (splitIdx <= 0) splitIdx = maxLength;
        chunks.push(remaining.slice(0, splitIdx).trim());
        remaining = remaining.slice(splitIdx).trim();
      }
      if (remaining.trim()) currentChunk = remaining;
      continue;
    }

    if ((currentChunk + sentence).length > maxLength && currentChunk) {
      chunks.push(currentChunk.trim());
      currentChunk = sentence;
    } else {
      currentChunk += sentence;
    }
  }
  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

function rateToApiFormat(rate) {
  const percent = Math.round((rate - 1) * 100);
  return percent >= 0 ? `+${percent}%` : `${percent}%`;
}

/* ========== BROWSER TTS (Web Speech API) ========== */
// Split into <=CHUNK_SIZE pieces at whitespace when possible, hard cuts when
// not. The old single regex ([\s\S]{1,N}(?:\s|$)) silently DROPPED any run of
// more than N chars with no whitespace — Chinese/Japanese text lost everything
// but its tail.
function chunkForSpeech(text) {
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + CHUNK_SIZE, text.length);
    if (end < text.length) {
      const lastWs = text.lastIndexOf(' ', end);
      if (lastWs > i) end = lastWs + 1;
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

function useBrowserSpeech(voiceIndex, fromChar = 0) {
  browserSession++;
  currentVoiceIndex = voiceIndex;
  fromChar = Math.max(0, Math.min(fromChar || 0, txt.value.length));
  queue = chunkForSpeech(txt.value.slice(fromChar));
  progChar = fromChar;
  resetPlaybackClock(fromChar);
  boundarySeen = false;
  isSpeaking = true;
  isPaused = false;
  setStatus('Playing...');
  updateControls();
  setupMediaSession();
  setMediaPlaybackState('playing');
  startSilentKeepAlive();
  startKeepAlive();
  speakNextChunk(voiceIndex);
  startProgressLoop();
}

// speechSynthesis does NOT mark a tab as "playing audio", so after ~5 minutes
// backgrounded Chrome throttles our timers to ~1/minute and the keep-alive
// below can no longer outrun the engine's ~15s kill. Looping the silent WAV
// on the shared element keeps the tab classed as audible and unthrottled for
// the whole read. (Premium reads are exempt naturally — real audio plays.)
function startSilentKeepAlive() {
  if (!sharedAudio) return;
  try {
    sharedAudio.src = SILENT_WAV;
    sharedAudio.loop = true;
    sharedAudio.volume = 0.01;
    sharedAudio.play().catch(() => {});
  } catch (e) {}
}

function stopSilentKeepAlive() {
  if (!sharedAudio) return;
  try {
    sharedAudio.loop = false;
    if (sharedAudio.src === SILENT_WAV) sharedAudio.pause();
  } catch (e) {}
}

// Chrome kills speechSynthesis after ~15s of continuous speech.
// Periodically pause/resume to keep it alive, and detect silent deaths.
function startKeepAlive() {
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    if (!isSpeaking || isPaused) return;

    if (speechSynthesis.speaking) {
      // Standard Chrome keep-alive: pause/resume resets the 15s timer
      speechSynthesis.pause();
      speechSynthesis.resume();

      // Android Chrome's engine can die with `speaking` stuck true — the
      // recovery branch below never fires and playback stops silently.
      // Detect the zombie by lack of progress and re-speak the chunk.
      const now = Date.now();
      const expectedMs = currentChunk
        ? (currentChunk.length / (15 * (+rateSlider.value || 1))) * 1000 : 0;
      const zombie = lastBoundaryAt
        ? now - lastBoundaryAt > 15000               // boundaries flowed, then stopped
        : now - chunkSpokenAt > Math.max(20000, expectedMs * 2.5); // platform fires no boundaries
      if (zombie && currentChunk) {
        console.warn('Speech engine zombie (speaking stuck true) — re-speaking current chunk');
        globalThis.readerDiagnostics?.record('speech_restart', 'timeout');
        if (utter) { utter.onend = null; utter.onerror = null; utter.onboundary = null; }
        speechSynthesis.cancel();
        queue.unshift(currentChunk);
        // Roll the pointer back to the chunk start we're about to re-speak.
        // Without this every recovery inflated progChar by the already-spoken
        // portion, walking the bar and highlight far ahead of the voice.
        progChar = currentChunkStart;
        currentChunk = '';
        const session = browserSession;
        setTimeout(() => {
          if (session === browserSession && isSpeaking && !timed) speakNextChunk(currentVoiceIndex);
        }, 100);
      }
    } else if (!speechSynthesis.pending) {
      // Chrome silently killed speech — nothing is speaking or queued.
      // Neutralize the dead utterance's onend first so it can't also fire and
      // advance the queue a second time (mirrors the zombie branch above), then
      // re-speak. Put the current (interrupted) chunk back at the front.
      if (utter) { utter.onend = null; utter.onerror = null; utter.onboundary = null; }
      if (currentChunk) {
        console.warn('Speech synthesis stalled, re-speaking current chunk...');
        globalThis.readerDiagnostics?.record('speech_restart');
        queue.unshift(currentChunk);
        progChar = currentChunkStart; // same rollback as the zombie branch
        currentChunk = '';
        speakNextChunk(currentVoiceIndex);
      } else if (queue.length > 0) {
        console.warn('Speech synthesis stalled, resuming queue...');
        speakNextChunk(currentVoiceIndex);
      } else if (loopGapActive) {
        // Silence between loops — nothing to speak yet.
      } else {
        // Queue empty but finish() was never called — call it now.
        finish();
      }
    }
  }, 5000);
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// Cancel the in-flight utterance, push the unspoken remainder of the current
// chunk back to the front of the queue, and resume from there. Used by the
// volume slider since utterance.volume is locked once speak() runs.
function restartBrowserSpeech() {
  if (!isSpeaking || isPaused || currentAudio) return;
  // progChar is only a trustworthy slice point when a boundary event has fired
  // for THIS utterance. On platforms that don't emit onboundary (Safari, some
  // Android), progChar is just a drifting elapsed-time estimate — slicing on it
  // would drop unspoken text (skip) or repeat spoken text. There, re-speak the
  // whole chunk; a brief repeat beats losing content.
  const haveBoundary = lastBoundaryAt > 0;
  const charInChunk = haveBoundary ? Math.max(0, progChar - currentChunkStart) : 0;
  const remainder = currentChunk ? currentChunk.slice(charInChunk) : '';
  if (remainder.length > 0) queue.unshift(remainder);
  currentChunk = '';
  if (utter) { utter.onend = null; utter.onerror = null; utter.onboundary = null; }
  speechSynthesis.cancel();
  const session = browserSession;
  setTimeout(() => {
    if (session === browserSession && isSpeaking && !timed) speakNextChunk(currentVoiceIndex);
  }, 60);
}

function speakNextChunk(voiceIndex) {
  if (!isSpeaking || timed) return;
  pausePlaybackClock();
  if (!queue.length) {
    if (!loopOn || !txt.value.trim()) {
      finish();
      return;
    }
    // Loop: start the whole text over (after the optional silence).
    const restart = () => { queue = chunkForSpeech(txt.value); progChar = 0; resetPlaybackClock(0); };
    if (loopGapSec > 0) {
      const session = browserSession;
      const alive = () => isSpeaking && !timed && session === browserSession;
      currentChunk = '';
      loopGapWait(alive).then(() => { if (alive()) { restart(); speakNextChunk(voiceIndex); } });
      return;
    }
    restart();
  }
  currentChunk = queue.shift();
  const chunk = currentChunk;
  utter = new SpeechSynthesisUtterance(chunk);
  utter.rate = +rateSlider.value;
  utter.volume = +volSlider.value;

  if (voiceIndex !== '-1' && browserVoices[+voiceIndex]) {
    utter.voice = browserVoices[+voiceIndex];
  }

  const chunkStart = progChar;
  chunkStartSeconds = playbackSeconds();
  currentChunkStart = chunkStart;
  chunkSpokenAt = Date.now();
  lastBoundaryAt = 0;
  utter.onboundary = (e) => {
    if (utter !== thisUtter || session !== browserSession || !isSpeaking || timed) return;
    progChar = chunkStart + e.charIndex;
    boundarySeen = true;
    lastBoundaryAt = Date.now();
  };
  // Only the CURRENT utterance may advance the queue. A superseded utterance
  // (e.g. one orphaned by the keep-alive stall-recovery re-speak) keeps a live
  // onend; by the time it fires, `utter` already points at a newer utterance —
  // bail rather than shift the queue an extra time (double-speak/skip). Also
  // stop advancing once playback has ended.
  const thisUtter = utter;
  const session = browserSession;
  const ownsUtterance = () => utter === thisUtter && session === browserSession && isSpeaking && !timed;
  utter.onstart = utter.onresume = () => { if (ownsUtterance()) startPlaybackClock(); };
  utter.onpause = () => { if (ownsUtterance()) pausePlaybackClock(); };
  utter.onend = () => {
    if (utter !== thisUtter || session !== browserSession || !isSpeaking || timed) return;
    pausePlaybackClock();
    progChar = chunkStart + chunk.length;
    speakNextChunk(voiceIndex);
  };
  utter.onerror = (e) => {
    if (utter !== thisUtter || session !== browserSession || !isSpeaking || timed) return;
    console.error('Speech error:', e);
    globalThis.readerDiagnostics?.record('voice_error', e.error);
    stopAll();
    showError(`This device voice stopped (${e.error}). Press Start to retry or choose another voice.`);
  };
  speechSynthesis.speak(utter);
}

/* ========== PROGRESS + DISPLAY ========== */
// Bias between the audio clock and the lit word, in characters. The rAF loop
// already tracks the clock frame-accurately; with a +3 lead the highlight ran
// ahead of the voice (user-reported), so no extra lead. Negative = trail.
const HIGHLIGHT_LEAD_CHARS = 0;

let progressLooping = false;
function startProgressLoop() {
  if (progressLooping) return;
  progressLooping = true;
  requestAnimationFrame(progressLoop);
}

function progressLoop() {
  if (!isSpeaking) { progressLooping = false; return; }
  if (isPaused) { requestAnimationFrame(progressLoop); return; }
  if (timed && timed.curSeg && currentAudio) {
    // Timed neural: the highlight IS the audio clock — snap to the word whose
    // spoken timestamp we're inside. Exact at any speed, no estimation.
    const seg = timed.curSeg;
    const t = currentAudio.currentTime;
    if (seg.words && seg.words.length) {
      let ch = seg.start;
      for (const w of seg.words) {
        if (w[0] <= t) ch = w[1]; else break;
      }
      progChar = ch;
    }
    // Remember the reading position every few seconds for cross-visit resume.
    if (!isPaused && Date.now() - lastPosSaveAt > 3000) {
      lastPosSaveAt = Date.now();
      savePosition(timed.posKey, progChar);
    }
  } else if (currentAudio && currentAudio.duration) {
    // Legacy neural: read the audio clock every frame. ontimeupdate alone
    // fires only ~4x/s, which made the highlight visibly trail the voice.
    const frac = Math.min(1, currentAudio.currentTime / currentAudio.duration);
    progChar = Math.min(totalChars,
      neuralChunkStart + Math.floor(frac * neuralChunkLen) + HIGHLIGHT_LEAD_CHARS);
  } else if (!timed && !boundarySeen && !currentAudio) {
    const elapsed = Math.max(0, playbackSeconds() - chunkStartSeconds);
    progChar = Math.min(totalChars, currentChunkStart + Math.round(elapsed * 15 * rateSlider.value));
  }
  updateMeter(progChar);
  requestAnimationFrame(progressLoop);
}

function buildDisplay() {
  disp.innerHTML = '';
  lastHlEl = null;
  lastHlIdx = -1;
  totalChars = txt.value.length;
  let off = 0;
  txt.value.split(/(\s+)/).forEach((tok) => {
    const s = document.createElement('span');
    s.textContent = tok;
    s.dataset.off = off; // char offset — powers click-to-read-from-here
    off += tok.length;
    disp.appendChild(s);
  });
  resetMeter();
}

function updateMeter(chars) {
  const percent = totalChars ? Math.round((chars / totalChars) * 100) : 0;
  progressBar.value = percent;
  meterPercent.textContent = percent + ' %';

  const seconds = playbackSeconds();
  const elapsed = Math.floor(seconds);
  const sampleSeconds = seconds - estimateStartSeconds;
  const sampleChars = chars - estimateStartChar;
  const avgCharsPerSec = sampleSeconds > 0 && sampleChars > 0
    ? sampleChars / sampleSeconds : 15 * (+rateSlider.value || 1);
  const remaining = chars < totalChars ? Math.round((totalChars - chars) / avgCharsPerSec) : 0;

  elapsedLabel.textContent = formatTime(elapsed);
  remainingLabel.textContent = formatTime(remaining);

  highlight(chars);
}

let lastHlEl = null;     // currently highlighted span (avoids full-DOM class sweeps at 60fps)
let lastHlIdx = -1;
let lastHlAt = 0;
let userScrolledAt = 0;  // last manual scroll in #disp — auto-follow yields to the reader

function highlight(idx) {
  // The find loop is O(spans); at 60fps on long texts that's real work.
  // Skip until the position moved a few characters or 150ms passed.
  const now = Date.now();
  if (lastHlIdx >= 0 && Math.abs(idx - lastHlIdx) < 3 && now - lastHlAt < 150) return;
  lastHlIdx = idx;
  lastHlAt = now;

  let sum = 0;
  let target = null;
  for (const span of disp.childNodes) {
    const len = span.textContent.length;
    if (idx >= sum && idx < sum + len) {
      target = span;
      break;
    }
    sum += len;
  }
  if (target === lastHlEl) return;
  if (lastHlEl) lastHlEl.classList.remove('token-highlight');
  lastHlEl = target || null;
  if (target) {
    target.classList.add('token-highlight');
    followHighlight(target);
  }
}

// Keep the spoken word visible inside the scrollable #disp box, unless the
// reader scrolled it themselves in the last few seconds.
function followHighlight(target) {
  if (Date.now() - userScrolledAt < 4000) return;
  const dr = disp.getBoundingClientRect();
  const tr = target.getBoundingClientRect();
  if (tr.top < dr.top || tr.bottom > dr.bottom - 8) {
    disp.scrollTo({
      top: disp.scrollTop + (tr.top - dr.top) - dr.height / 3,
      behavior: 'smooth',
    });
  }
}

function formatTime(s) {
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sc = String(Math.floor(s % 60)).padStart(2, '0');
  return `${h}:${m}:${sc}`;
}

/* ========== PAUSE / RESUME / STOP ========== */
function pauseSpeak() {
  if (!isSpeaking || isPaused) return;
  globalThis.readerDiagnostics?.record('user_pause');
  pausePlaybackClock();

  if (currentAudio) {
    currentAudio.pause();
  } else if (!timed) {
    speechSynthesis.pause();
  }

  isPaused = true;
  if (timed) savePosition(timed.posKey, progChar);
  setStatus('Paused');
  setMediaPlaybackState('paused');
  updateControls();
}

function resumeSpeak() {
  if (!isSpeaking || !isPaused) return;
  globalThis.readerDiagnostics?.record('user_resume');

  if (currentAudio) {
    // play() can reject (iOS after a long pause revokes the gesture unlock);
    // without the catch the UI said "Playing..." over silence.
    const audio = currentAudio;
    const session = timed;
    audio.play().catch((err) => {
      if (!isSpeaking || currentAudio !== audio || timed !== session) return;
      console.warn('resume play() rejected:', err.message);
      globalThis.readerDiagnostics?.record('play_rejected', err.name === 'NotAllowedError' ? 'not-allowed' : 'unknown');
      showError('Tap Play again to continue.');
      isPaused = true;
      setStatus('Paused');
      setMediaPlaybackState('paused');
      updateControls();
    });
  } else if (!timed) {
    speechSynthesis.resume();
  }

  isPaused = false;
  setStatus('Playing...');
  setMediaPlaybackState('playing');
  updateControls();
}

function stopAll() {
  globalThis.readerDiagnostics?.end('stop');
  pausePlaybackClock();
  browserSession++;
  clearTimeout(rateChangeTimer);
  clearTimeout(volChangeTimer);
  if (utter) { utter.onend = null; utter.onerror = null; utter.onboundary = null; }
  // Remember the spot for resume before tearing the session down.
  if (timed) {
    savePosition(timed.posKey, progChar);
    timed = null;
  }

  // Stop neural audio and unblock any pending playback promise
  if (currentAudio) {
    currentAudio.pause();
    currentAudio.currentTime = 0;
    currentAudio = null;
  }
  if (audioResolve) {
    audioResolve(); // unblocks the player loop so it can check !isSpeaking
    audioResolve = null;
  }

  // Stop browser speech
  speechSynthesis.cancel();
  stopKeepAlive();
  stopSilentKeepAlive();

  queue = [];
  currentChunk = '';
  isSpeaking = false;
  isPaused = false;
  downloadBlobs = [];
  // Stop no longer kills the MP3 button: the last premium reading stays
  // downloadable (missing parts are fetched on demand in downloadMp3).
  updateExportControls();
  resetMeter();
  setStatus('Ready');
  setMediaPlaybackState('none');
  updateControls();
}

// A saved MP3/subtitle belongs to the exact text that produced it. Once the
// composition changes, leaving those buttons live can download the previous
// document instead of the text now on screen.
function invalidateSavedReading() {
  lastRead = null;
  preparedDownload = null;
  timedCache = null;
  downloadBlobs = [];
  updateExportControls();
}

// While an export is being prepared its button stays visible (disabled) and
// shows progress — hiding it on click looked like the download was broken
// (11/14 feedback), and the status line is silent while a reading is active.
function updateExportControls() {
  showExportButton($('download'), 'MP3', mp3Export);
  showExportButton($('subtitles'), 'Subtitles', subtitleExport);
}
function showExportButton(btn, label, job) {
  const busy = !!lastRead && job !== null && job.reading === lastRead;
  btn.disabled = !lastRead || busy;
  btn.classList.toggle('is-busy', busy);
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  btn.textContent = busy ? `${label} ${job.progress || '…'}` : label;
}
function setExportProgress(job, i, n) {
  job.progress = `${i}/${n}`;
  updateExportControls();
}

// Silence between loops. Counts down only while not paused; `alive` lets a
// Stop (or a newer session) cut it short.
async function loopGapWait(alive) {
  let remaining = loopGapSec * 1000;
  if (remaining <= 0) return;
  const diagnosticId = globalThis.readerDiagnostics?.readingId();
  loopGapActive = true;
  diagnosticLoopRemainingMs = remaining;
  globalThis.readerDiagnostics?.record('loop_gap_start', '', diagnosticId);
  pausePlaybackClock();
  let last = Date.now();
  try {
    while (alive() && remaining > 0) {
      if (!isPaused) setStatus(`Replaying in ${Math.ceil(remaining / 1000)}s...`);
      await new Promise(r => setTimeout(r, 200));
      const now = Date.now();
      if (!isPaused) remaining -= now - last;
      if (globalThis.readerDiagnostics?.readingId() === diagnosticId) diagnosticLoopRemainingMs = Math.max(0, remaining);
      last = now;
    }
  } finally {
    loopGapActive = false;
    if (globalThis.readerDiagnostics?.readingId() === diagnosticId) diagnosticLoopRemainingMs = 0;
    globalThis.readerDiagnostics?.record('loop_gap_end', '', diagnosticId);
  }
}

function finish() {
  globalThis.readerDiagnostics?.end('finish');
  pausePlaybackClock();
  isSpeaking = false;
  isPaused = false;
  currentAudio = null;
  timed = null;
  stopKeepAlive();
  stopSilentKeepAlive();
  setMediaPlaybackState('none');
  updateMeter(totalChars);
  setStatus('Finished');
  updateControls();
  updateExportControls();
}

async function downloadMp3() {
  const reading = lastRead;
  if (!reading || !reading.segments.length || (mp3Export && mp3Export.reading === reading)) return;
  const job = mp3Export = { reading };
  globalThis.readerDiagnostics?.record('export_start', '', reading.diagnosticId, { export_type: 'mp3' });
  const isCurrent = () => lastRead === reading && mp3Export === job;
  const rate = +rateSlider.value;
  updateExportControls();
  try {
    let blobs;
    const key = `${reading.key}|${rate}`;
    if (preparedDownload && preparedDownload.key === key) {
      blobs = preparedDownload.blobs;
    } else {
      const segs = reading.segments;
      if (Math.abs(rate - 1) > 0.01 && !isPaidVoiceId(reading.voiceId)) {
        blobs = [];
        for (let i = 0; i < segs.length; i++) {
          setExportProgress(job, i + 1, segs.length);
          if (!isSpeaking) setStatus(`Preparing MP3 at ${rate}x — part ${i + 1} of ${segs.length}...`);
          blobs.push(await fetchChunkWithRetry(segs[i].text, reading.voiceId, i, rate, segs[i].start));
          if (!isCurrent()) return;
        }
      } else {
        for (let i = 0; i < segs.length; i++) {
          setExportProgress(job, i + 1, segs.length);
          if (!isSpeaking) setStatus(`Preparing MP3 — part ${i + 1} of ${segs.length}...`);
          await ensureReadableSegment(segs[i], reading.voiceId, `${i + 1}/${segs.length} (download)`);
          if (!isCurrent()) return;
        }
        // Parts the voice cannot read have no audio; save the rest.
        const voiced = segs.filter(s => !s.unreadable);
        if (!voiced.length) throw unreadableTextError();
        blobs = voiced.map(s => s.blob);
        if (blobs.some(b => !b)) throw new Error('missing audio parts');
        if (segs.some(s => s.skippedLetters || (s.unreadable && HAS_LETTERS.test(s.text)))) showError(SKIPPED_TEXT_NOTICE);
      }
      preparedDownload = { key, blobs };
    }
    if (!isCurrent()) return;
    const combined = new Blob(blobs, { type: 'audio/mpeg' });
    const url = URL.createObjectURL(combined);
    const a = document.createElement('a');
    a.href = url;
    // Paid voices are only synthesized at normal speed.
    const naturalOnly = isPaidVoiceId(reading.voiceId) && Math.abs(rate - 1) > 0.01;
    a.download = Math.abs(rate - 1) > 0.01 && !naturalOnly ? `read-aloud-${rate}x.mp3` : 'read-aloud.mp3';
    a.click();
    globalThis.readerDiagnostics?.record('export_finish', '', reading.diagnosticId, { export_type: 'mp3' });
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    if (!isSpeaking) setStatus(naturalOnly ? 'MP3 ready (premium voices are saved at normal speed)' : 'MP3 ready');
  } catch (e) {
    if (isCurrent()) {
      showError(e.code === 'unreadable_text' ? UNREADABLE_TEXT_NOTICE : `Couldn't prepare the MP3 — try again in a moment.`);
      globalThis.readerDiagnostics?.capture?.('export_error', e, reading.diagnosticId,
        { ...e.ttsDiagnostic, code: ttsFailureCode(e), export_type: 'mp3' });
      if (!isSpeaking) setStatus('Ready');
    }
  } finally {
    if (mp3Export === job) mp3Export = null;
    updateExportControls();
  }
}

/* ========== SUBTITLE EXPORT (.srt) ========== */
// The timed reader already receives word-level timestamps with every premium
// segment (they drive the live highlight), so subtitles cost nothing extra:
// group those anchors into cues and write them out as SubRip. Browser voices
// have no timestamps (onboundary only fires live), so this is premium-only.

function srtTime(t) {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n, w) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000), 2)}:${p(Math.floor(ms / 60000) % 60, 2)}:${p(Math.floor(ms / 1000) % 60, 2)},${p(ms % 1000, 3)}`;
}

// Duration of a fetched MP3 blob — places each segment's cues on the combined
// file's timeline. Handles Chrome's Infinity-until-seeked quirk; falls back to
// the last word anchor if metadata can't be read.
function blobDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio();
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(v);
    };
    a.preload = 'metadata';
    a.onloadedmetadata = () => {
      if (isFinite(a.duration)) return done(a.duration);
      a.ondurationchange = () => { if (isFinite(a.duration)) done(a.duration); };
      try { a.currentTime = 1e9; } catch (e) {}
      setTimeout(() => done(isFinite(a.duration) ? a.duration : 0), 2000);
    };
    a.onerror = () => done(0);
    a.src = url;
  });
}

// Group one segment's word anchors into readable cues: break at sentence ends,
// and never let a cue run past ~84 chars or ~6 seconds.
function cuesForSegment(seg, offset, segDur) {
  const cues = [];
  if (!seg.words || !seg.words.length) return cues;
  let cueStart = null, cueCharA = 0, cueCharB = 0;
  const flush = (endT) => {
    if (cueStart === null) return;
    const text = seg.text.slice(cueCharA - seg.start, cueCharB - seg.start)
      .replace(/\s+/g, ' ').trim();
    if (text) cues.push({ start: offset + cueStart, end: offset + endT, text });
    cueStart = null;
  };
  for (let i = 0; i < seg.words.length; i++) {
    const t = seg.words[i][0], ch = seg.words[i][1];
    const chEnd = i + 1 < seg.words.length ? seg.words[i + 1][1] : seg.end;
    if (cueStart !== null) {
      const soFar = seg.text.slice(cueCharA - seg.start, cueCharB - seg.start);
      const sentenceBreak = /[.!?\u2026]["')\]]?\s*$/.test(soFar);
      if (sentenceBreak || chEnd - cueCharA > 84 || t - cueStart > 6) flush(t);
    }
    if (cueStart === null) { cueStart = t; cueCharA = ch; }
    cueCharB = chEnd;
  }
  flush(segDur);
  return cues;
}

async function downloadSubtitles() {
  const reading = lastRead;
  if (!reading || !reading.segments.length || (subtitleExport && subtitleExport.reading === reading)) return;
  const job = subtitleExport = { reading };
  globalThis.readerDiagnostics?.record('export_start', '', reading.diagnosticId, { export_type: 'subtitles' });
  const isCurrent = () => lastRead === reading && subtitleExport === job;
  const rate = +rateSlider.value;
  updateExportControls();
  try {
    const segs = reading.segments;
    // Fetch any parts the reader never listened to (same on-demand model as the MP3).
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.blob && seg.words) continue;
      setExportProgress(job, i + 1, segs.length);
      if (!isSpeaking) setStatus(`Preparing subtitles — part ${i + 1} of ${segs.length}...`);
      await ensureReadableSegment(seg, reading.voiceId, `${i + 1}/${segs.length} (subtitles)`);
      if (!isCurrent()) return;
    }
    if (segs.every(s => s.unreadable)) throw unreadableTextError();
    let offset = 0;
    const cues = [];
    for (const seg of segs) {
      if (seg.unreadable) continue; // no audio for this part, so no cues either
      let dur = await blobDuration(seg.blob);
      if (!isCurrent()) return;
      if (!isFinite(dur) || dur <= 0) dur = (seg.words && seg.words.length ? seg.words[seg.words.length - 1][0] : 0) + 3;
      cues.push(...cuesForSegment(seg, offset, dur));
      offset += dur;
    }
    if (!cues.length) throw new Error('no word timings');
    // A non-1x MP3 is synthesized with the speed baked in, so scale to match that file.
    const scale = Math.abs(rate - 1) > 0.01 ? 1 / rate : 1;
    let srt = '';
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const end = Math.max(c.end, c.start + 0.4);
      srt += `${i + 1}\n${srtTime(c.start * scale)} --> ${srtTime(end * scale)}\n${c.text}\n\n`;
    }
    const url = URL.createObjectURL(new Blob([srt], { type: 'application/x-subrip' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = scale !== 1 ? `read-aloud-${rate}x.srt` : 'read-aloud.srt';
    a.click();
    globalThis.readerDiagnostics?.record('export_finish', '', reading.diagnosticId, { export_type: 'subtitles' });
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    if (!isSpeaking) setStatus('Subtitles ready');
  } catch (e) {
    if (isCurrent()) {
      console.error('Subtitle export error:', e);
      globalThis.readerDiagnostics?.capture?.('export_error', e, reading.diagnosticId,
        { ...e.ttsDiagnostic, code: ttsFailureCode(e), export_type: 'subtitles' });
      showError(e.code === 'unreadable_text' ? UNREADABLE_TEXT_NOTICE : `Couldn't prepare the subtitles — try again in a moment.`);
      if (!isSpeaking) setStatus('Ready');
    }
  } finally {
    if (subtitleExport === job) subtitleExport = null;
    updateExportControls();
  }
}

function resetMeter() {
  progressBar.value = 0;
  meterPercent.textContent = '0 %';
  elapsedLabel.textContent = '00:00:00';
  remainingLabel.textContent = '00:00:00';
}

function autoSize() {
  txt.style.height = 'auto';
  const maxH = window.innerHeight * 0.45; // match CSS max-height: 45vh
  txt.style.height = Math.min(txt.scrollHeight, maxH) + 'px';
}

/* ========== UI HELPERS ========== */
function updateControls() {
  startBtn.disabled = isSpeaking;
  pauseBtn.disabled = !isSpeaking || isPaused;
  resumeBtn.disabled = !isSpeaking || !isPaused;
  stopBtn.disabled = !isSpeaking;
  // One button per state: Start <-> Stop, Pause <-> Resume. The disabled
  // ones stay in the DOM (hidden) so the keyboard shortcuts keep working.
  startBtn.hidden = isSpeaking;
  document.body.classList.toggle('is-reading', isSpeaking);
  stopBtn.hidden = !isSpeaking;
  restartBtn.hidden = !isSpeaking;
  restartBtn.disabled = !isSpeaking;
  pauseBtn.hidden = !isSpeaking || isPaused;
  resumeBtn.hidden = !isSpeaking || !isPaused;
}

function setStatus(text) {
  statusEl.textContent = text;
}

function showError(message) {
  errorEl.textContent = message;
}

function clearError() {
  errorEl.textContent = '';
}

/* ========== MARKDOWN CLEANUP ========== */
// Pasted or uploaded Markdown would otherwise be read out symbol by symbol
// ("hash hash", "asterisk asterisk"). We strip the syntax and keep the words;
// a "Keep Markdown formatting" button puts the original back.
function looksLikeMarkdown(t) {
  if (!t || t.length < 4) return false;
  let score = 0;
  if (/^\s*```/m.test(t)) score += 2;
  if (/^#{1,6}[ \t]+\S/m.test(t)) score += 2;
  if (/\[[^\]\n]+\]\([^)\s]+\)/.test(t)) score += 2;
  if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/m.test(t)) score += 2;
  if (/(\*\*|__)\S[^\n]*?\S\1/.test(t)) score += 1;
  if (/^\s*[-*+][ \t]+\S/m.test(t)) score += 1;
  if (/^\s*>[ \t]?\S/m.test(t)) score += 1;
  if (/`[^`\n]+`/.test(t)) score += 1;
  if (/^\s*([-*_])(\s*\1){2,}\s*$/m.test(t)) score += 1;
  return score >= 2;
}

function stripMarkdown(t) {
  // Backslash-escaped symbols are literal text: park them so no rule below eats them.
  const lines = t.replace(/\r\n?/g, '\n')
    .replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, (m, c) => '' + c.charCodeAt(0) + '')
    .split('\n');
  const out = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) { out.push(line); continue; }
    // Setext heading underline (=== / ---) under a text line: drop it.
    if (/^\s*(=+|-+)\s*$/.test(line) && out.length && out[out.length - 1].trim()) {
      out[out.length - 1] = endSentence(out[out.length - 1]);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(''); continue; }         // horizontal rule
    if (/^\s*\[[^\]]+\]:\s*\S+/.test(line)) continue;                                 // link reference definition
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line) && line.includes('-') && line.includes('|')) continue; // table separator
    line = line.replace(/^(\s*>[ \t]?)+/, '');                                         // blockquote
    const h = line.match(/^\s*#{1,6}[ \t]+(.*?)[ \t]*#*\s*$/);
    if (h) line = endSentence(h[1]);                                                   // heading → its own sentence
    line = line.replace(/^\s*[-*+][ \t]+(\[[ xX]\][ \t]+)?/, '');                      // bullets + task boxes
    if (/^\s*\|.*\|\s*$/.test(line)) {                                                 // table row → comma list
      line = line.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim()).filter(Boolean).join(', ');
    }
    out.push(line);
  }
  return out.join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')            // images → alt text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')             // links → link text
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')            // reference links
    .replace(/\[\^[^\]]+\]/g, '')                        // footnote markers
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')            // autolinks
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')                  // inline HTML tags
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')     // bold
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2') // *italic*
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')   // _italic_
    .replace(/~~(?=\S)([^~\n]*?\S)~~/g, '$1')            // strikethrough
    .replace(/`+([^`\n]+?)`+/g, '$1')                    // inline code
    .replace(/(\d+)/g, (m, n) => String.fromCharCode(+n)) // restore escapes
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Headings have no full stop, so the voice runs them into the next line.
function endSentence(s) {
  s = s.trim();
  return s && !/[.!?:;…]["')\]]?$/.test(s) ? s + '.' : s;
}

// Text copied from PDFs and e-books keeps the typesetter's line-end hyphens
// ("commu-" / "nication"). The voice reads the halves as two words with a
// pause between — it sounds like an extra syllable. Re-join them; keep the
// hyphen only for real compounds ("self-employed"), judged by how the same
// word is spelled elsewhere in the text plus a few always-hyphenated prefixes.
const KEEP_HYPHEN_PREFIX = /^(self|well|ex|all|half|cross|non|full|part)$/i;
function fixSplitWords(t) {
  if (!t) return t;
  const lower = t.toLowerCase();
  const has = (w) => new RegExp('(^|[^a-z-])' + w + '($|[^a-z-])').test(lower);
  return t
    .replace(/([A-Za-z]+(?:-[A-Za-z]+)*)-[ \t]*\r?\n[ \t]*([A-Za-z]+)/g, (m, a, b) => {
      const joined = (a + b).toLowerCase();
      const hyph = (a + '-' + b).toLowerCase();
      const keep = /^[A-Z]/.test(b)                    // Anglo-/Saxon, Jean-/Paul
        || a.includes('-')                             // up-to-/date is already a compound
        || (has(hyph) && !has(joined))
        || (!has(joined) && KEEP_HYPHEN_PREFIX.test(a));
      return keep ? a + '-' + b : a + b;
    })
    // An en dash or minus sign standing in for a hyphen ("well–known") is
    // read with a pause; a plain hyphen isn't. Ranges with digits are untouched.
    .replace(/([A-Za-z])[–−](?=[A-Za-z])/g, '$1-');
}

// Remember what the box held before cleanup so the user can undo it.
let mdUndo = null;
function offerMarkdownUndo(before, after) {
  mdUndo = { before, after };
  const b = $('mdUndoBtn');
  if (b) b.hidden = false;
  setStatus('Markdown formatting removed so it isn\u2019t read aloud');
}
function clearMarkdownUndo() {
  mdUndo = null;
  const b = $('mdUndoBtn');
  if (b) b.hidden = true;
}

/* ========== FILE UPLOAD (.txt / .md / .pdf / .docx) ========== */
// Everything runs in the browser — the file never leaves the device. The PDF
// and Word parsers are fetched from a CDN only when a file of that type is
// picked, so the page stays light for everyone who just pastes text.
const FILE_MAX_CHARS = 500000; // ~90k words; keeps the word-by-word display responsive
const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
const PDFJS_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
const MAMMOTH_URL = 'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js';
const loadedScripts = {};

function loadScript(url) {
  if (!loadedScripts[url]) {
    loadedScripts[url] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.onload = resolve;
      s.onerror = () => { delete loadedScripts[url]; reject(new Error('the reader library did not load — check your connection')); };
      document.head.appendChild(s);
    });
  }
  return loadedScripts[url];
}

function fileKind(file) {
  const name = (file.name || '').toLowerCase();
  const type = file.type || '';
  if (name.endsWith('.pdf') || type === 'application/pdf') return 'pdf';
  if (name.endsWith('.docx') ||
      type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (/\.(txt|md|markdown|text)$/.test(name) || type.startsWith('text/')) return 'text';
  return '';
}

// PDF text comes out one positioned run at a time; re-flow it into paragraphs
// so the reader gets sentences, not a line-break after every visual line.
function cleanPdfText(t) {
  return fixSplitWords(t)                // re-join words hyphen-ated across lines
    .replace(/(?:\.\s?){4,}/g, ' ')      // leader dots in tables of contents
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/([^\n])\n(?!\n)/g, '$1 ')  // single breaks are layout, not paragraphs
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function extractPdfText(file) {
  await loadScript(PDFJS_URL);
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    setStatus(`Reading PDF… page ${n} of ${pdf.numPages}`);
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    let text = '';
    content.items.forEach((it) => {
      if (typeof it.str !== 'string') return;
      text += it.str;
      text += it.hasEOL ? '\n' : ' ';
    });
    pages.push(text);
    page.cleanup();
  }
  return cleanPdfText(pages.join('\n\n'));
}

async function extractDocxText(file) {
  await loadScript(MAMMOTH_URL);
  const r = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
  return (r.value || '').replace(/\n{3,}/g, '\n\n').trim();
}

async function loadFile(file) {
  if (!file) return;
  const kind = fileKind(file);
  if (!kind) {
    showError("That file type isn't supported yet — try a .txt, .pdf, or .docx.");
    return;
  }
  if (isSpeaking) stopAll();
  clearError();
  const btn = $('fileBtn');
  if (btn) btn.disabled = true;
  setStatus('Reading file…');
  try {
    let text;
    if (kind === 'pdf') text = await extractPdfText(file);
    else if (kind === 'docx') text = await extractDocxText(file);
    else text = (await file.text()).replace(/\r\n?/g, '\n').trim();

    if (!text) {
      showError(kind === 'pdf'
        ? "This PDF has no selectable text — it's probably a scan. Run it through an OCR tool first, then upload the result."
        : 'That file looks empty.');
      setStatus('Ready');
      return;
    }
    const truncated = text.length > FILE_MAX_CHARS;
    if (truncated) text = text.slice(0, FILE_MAX_CHARS);
    invalidateSavedReading();
    let mdOriginal = null;
    if (kind === 'text' && (/\.(md|markdown)$/i.test(file.name || '') || looksLikeMarkdown(text))) {
      mdOriginal = text;
      text = stripMarkdown(text);
    }
    if (kind === 'text') text = fixSplitWords(text);
    txt.value = text;
    buildDisplay();
    updateWordCount();
    autoSize();
    const nameEl = $('fileName');
    if (nameEl) nameEl.textContent = file.name;
    setStatus(truncated
      ? `Loaded the first ${FILE_MAX_CHARS.toLocaleString()} characters — split very long files into parts`
      : 'Ready');
    if (mdOriginal !== null && !truncated) offerMarkdownUndo(mdOriginal, txt.value);
    else clearMarkdownUndo();
  } catch (e) {
    showError(`Couldn't read ${file.name}: ${e && e.message ? e.message : e}`);
    setStatus('Ready');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ========== READ FROM A LINK ========== */
// Paste a web link (or open read-aloud.com/?url=...) and the server pulls the
// article text out of the page, like Safari's reader view.
function linkFromText(text) {
  let s = (text || '').trim();
  if (/^www\.[^\s.]+\.\S+$/i.test(s)) s = 'https://' + s;
  if (!/^https?:\/\/\S+$/i.test(s)) return null;
  try { return new URL(s).href; } catch (e) { return null; }
}

// Resolves true once the article text is in the box, false otherwise.
function loadFromUrl(url) {
  if (!linkLoad) {
    linkLoad = fetchArticle(url).catch(() => false).finally(() => { linkLoad = null; });
  }
  return linkLoad;
}

async function fetchArticle(url) {
  if (isSpeaking) stopAll();
  clearError();
  invalidateSavedReading();
  txt.value = url;
  txt.dispatchEvent(new Event('input'));
  const nameEl = $('fileName');
  if (nameEl) nameEl.textContent = '';
  setStatus('Getting the article…');
  txt.readOnly = true;
  let message = "Couldn't reach the article service. Copy and paste the text instead.";
  try {
    for (const base of ttsUrlOrder()) {
      let res;
      try {
        res = await fetch(base + '/api/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url }),
          signal: AbortSignal.timeout(ttsRequestTimeout(base)),
        });
      } catch (e) {
        noteTtsFailure(base);
        continue;
      }
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.text) {
        if (txt.value !== url) return false; // the reader changed the text meanwhile
        let text = data.text;
        const truncated = text.length > FILE_MAX_CHARS;
        if (truncated) text = text.slice(0, FILE_MAX_CHARS);
        txt.value = text;
        buildDisplay();
        updateWordCount();
        autoSize();
        if (nameEl) {
          try { nameEl.textContent = new URL(data.url || url).hostname.replace(/^www\./, ''); } catch (e) {}
        }
        setStatus(truncated
          ? `Loaded the first ${FILE_MAX_CHARS.toLocaleString()} characters of the article`
          : 'Ready');
        return true;
      }
      // 404/5xx without a message means this server lacks the feature; try the next one.
      if (data && typeof data.detail === 'string' && res.status !== 404) {
        message = data.detail;
        break;
      }
    }
    showError(message);
    setStatus('Ready');
    return false;
  } finally {
    txt.readOnly = false;
  }
}

/* ========== FULL-SCREEN READING ========== */
function setFocusMode(on) {
  document.body.classList.toggle('focus-mode', on);
  const btn = document.getElementById('focusToggle');
  if (btn) {
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.classList.toggle('is-on', on);
    btn.textContent = on ? 'Exit full screen' : 'Full screen';
  }
}
document.getElementById('focusToggle')?.addEventListener('click', () => {
  setFocusMode(!document.body.classList.contains('focus-mode'));
});

/* ========== KEYBOARD SHORTCUTS ========== */
function handleShortcuts(event) {
  const isMac = navigator.platform.toUpperCase().includes('MAC');
  const metaKey = isMac ? event.metaKey : event.ctrlKey;

  if (metaKey && event.key === 'Enter') {
    event.preventDefault();
    startSpeak();
    return;
  }

  if (event.key === 'Escape') {
    if (isSpeaking) {
      event.preventDefault();
      stopAll();
    } else if (document.body.classList.contains('focus-mode')) {
      event.preventDefault();
      setFocusMode(false);
    }
    return;
  }

  if (event.code === 'Space') {
    const target = event.target;
    const isEditable = target && (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable
    );
    if (isEditable) return;
    if (!isSpeaking) return;

    event.preventDefault();
    if (isPaused) {
      resumeSpeak();
    } else {
      pauseSpeak();
    }
  }
}
