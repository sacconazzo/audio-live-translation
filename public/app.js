import { AudioSource, PcmPlayer, listInputDevices } from './audio.js';
import { FREQUENT, LANGUAGES, languageName, matchLanguage } from './languages.js';
import { LiveSession } from './live-session.js';
import { Transcript } from './transcript.js';

// Paid tier, 25 audio tokens per second: $3.50 / 1M input, $21 / 1M output.
const PRICE_PER_MIN = { input: 0.00525, output: 0.0315 };
const OUTPUT_BYTES_PER_MIN = 24000 * 2 * 60;
const SETTINGS_KEY = 'live-translate:settings';
const TRANSCRIPT_KEY = 'live-translate:transcript';
const LABELS = { others: 'Meeting', me: 'You' };
const PLAYBACK_TAIL_S = 0.5; // room echo and capture latency outlast the played speech

// The meeting is translated into the browser language. Your own voice goes to English,
// which is pointless (so off by default) when the browser language is English already.
const browserLanguage = matchLanguage(navigator.language);
const DEFAULTS = {
  others: { enabled: true, source: 'display', target: browserLanguage, listen: false },
  me: { enabled: browserLanguage !== 'en', source: 'default', target: 'en', listen: false },
  voice: 'Kore',
  echo: false,
  context: '',
  showOriginal: true,
  fontSize: 19,
};

const $ = (selector, root = document) => root.querySelector(selector);
const settings = loadSettings();
let server = { model: 'gemini-4-live-translate', hasKey: true, mock: false };
let live = false;
let launching = false;
let startedAt = 0;
let stoppedAt = 0;
let pip = null;
const pipLines = new Map();
let pipEndTop = 0; // where scrollPipToEnd left the captions; Infinity once the reader scrolls up

const channels = Object.fromEntries(
  ['others', 'me'].map((key) => [
    key,
    {
      key,
      card: $(`#card-${key}`),
      source: null,
      session: null,
      player: new PcmPlayer(),
      starting: false,
      epoch: 0, // bumped by stopChannel to cancel a start in progress
      status: { state: 'stopped', message: '' },
      sentMs: 0,
      outBytes: 0,
    },
  ]),
);
const field = (key, name) => channels[key].card.querySelector(`[data-field="${name}"]`);
const isRunning = (ch) => Boolean(ch.session);

// ── Transcript ─────────────────────────────────────────────────────────────

const feed = $('#feed');
const segmentElements = new Map();
const transcript = new Transcript({ onChange: renderSegment });
let persistTimer = 0;

function renderSegment(seg, removed = false) {
  let el = segmentElements.get(seg.id);
  if (removed) {
    el?.remove();
    segmentElements.delete(seg.id);
  } else {
    const follow = isAtEnd();
    if (!el) {
      el = $('#tpl-segment').content.firstElementChild.cloneNode(true);
      el.dataset.speaker = seg.speaker;
      feed.append(el);
      segmentElements.set(seg.id, el);
    }
    paintSegment(el, seg);
    if (follow) scrollToEnd();
    else $('#jump').hidden = false;
  }
  $('#empty').hidden = segmentElements.size > 0;
  renderPip(seg, removed);
  // Throttled, not debounced: during a meeting the transcript changes continuously.
  persistTimer ||= setTimeout(persistTranscript, 1000);
}

function persistTranscript() {
  clearTimeout(persistTimer);
  persistTimer = 0;
  localStorage.setItem(TRANSCRIPT_KEY, JSON.stringify(transcript));
}

function paintSegment(el, seg) {
  const translation = seg.translation.trim();
  const original = seg.original.trim();
  el.classList.toggle('is-live', !seg.final);
  $('.seg-who', el).textContent = LABELS[seg.speaker] ?? seg.speaker;
  const time = $('.seg-time', el);
  time.textContent = new Date(seg.startedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  time.dateTime = new Date(seg.startedAt).toISOString();
  $('.seg-langs', el).textContent = [seg.srcLang, seg.dstLang].filter(Boolean).join(' → ');

  // Until the translation arrives the original is shown below a typing hint;
  // a closed segment without translation (same language) shows the original as its text.
  const main = $('.seg-text', el);
  const below = $('.seg-original', el);
  main.classList.toggle('is-untranslated', !translation && seg.final);
  if (translation) {
    main.textContent = translation;
    setText(below, original, seg.interim);
  } else if (seg.final) {
    main.textContent = original;
    below.textContent = '';
  } else {
    main.textContent = '';
    setText(below, original, seg.interim);
  }
}

function setText(el, text, interim) {
  el.textContent = text;
  if (!interim) return;
  const span = document.createElement('span');
  span.className = 'seg-interim';
  span.textContent = `${text ? ' ' : ''}${interim}`;
  el.append(span);
}

const isAtEnd = (el = feed) => el.scrollHeight - el.scrollTop - el.clientHeight < 48;
function scrollToEnd() {
  feed.scrollTop = feed.scrollHeight;
  $('#jump').hidden = true;
}

// The floating captions mirror the whole transcript and follow the newest line while the reader is at
// the end. Scrolling up pauses that until they scroll back down or press "Back to live".
// Following is read from the scroll position, not from scroll events: those arrive a frame late, so a
// line rendered in between would snap the reader back down. A resize or a bigger font leaves a gap
// below too, but keeps scrollTop where it was, so it does not count as scrolling up.
function isPipFollowing(list) {
  if (isAtEnd(list)) return true;
  if (list.scrollTop < pipEndTop) pipEndTop = Infinity;
  return pipEndTop !== Infinity;
}

/** Applies one segment change; without a segment it rebuilds the captions from the transcript. */
function renderPip(seg, removed = false) {
  if (!pip) return;
  const doc = pip.document;
  const list = $('.pip-feed', doc);
  const follow = !seg || isPipFollowing(list);
  if (!seg) {
    pipLines.clear();
    list.replaceChildren(...transcript.segments.map((s) => paintPipLine(doc, s)));
  } else if (removed) {
    pipLines.get(seg.id)?.remove();
    pipLines.delete(seg.id);
  } else if (pipLines.has(seg.id)) {
    paintPipLine(doc, seg);
  } else {
    list.append(paintPipLine(doc, seg));
  }
  if (follow) scrollPipToEnd();
  else $('.jump', doc).hidden = false;
}

function paintPipLine(doc, seg) {
  let line = pipLines.get(seg.id);
  if (!line) {
    line = doc.createElement('p');
    line.dataset.speaker = seg.speaker;
    pipLines.set(seg.id, line);
  }
  line.className = `pip-line${seg.final ? '' : ' is-live'}`;
  line.textContent = seg.translation.trim() || seg.original.trim() || '…';
  return line;
}

function scrollPipToEnd() {
  if (!pip) return;
  const list = $('.pip-feed', pip.document);
  list.scrollTop = list.scrollHeight;
  pipEndTop = list.scrollTop;
  $('.jump', pip.document).hidden = true;
}

async function togglePip() {
  if (pip) return pip.close();
  if (!('documentPictureInPicture' in window)) {
    return toast('Floating captions require desktop Chrome.');
  }
  pip = await documentPictureInPicture.requestWindow({ width: 640, height: 200 });
  const doc = pip.document;
  doc.title = 'Captions';
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('style.css', location.href).href;
  doc.head.append(link);
  doc.documentElement.style.setProperty('--text-size', `${settings.fontSize}px`);
  doc.body.className = 'pip';
  const list = Object.assign(doc.createElement('div'), { className: 'pip-feed' });
  const jump = Object.assign(doc.createElement('button'), { className: 'jump', type: 'button', hidden: true, textContent: 'Back to live' });
  doc.body.append(list, jump);
  list.addEventListener('scroll', () => {
    if (isAtEnd(list)) jump.hidden = true;
  });
  jump.addEventListener('click', scrollPipToEnd);
  pip.addEventListener('resize', () => isPipFollowing(list) && scrollPipToEnd());
  pip.addEventListener('pagehide', () => {
    pip = null;
    pipLines.clear();
    $('#pip').setAttribute('aria-pressed', 'false');
  });
  $('#pip').setAttribute('aria-pressed', 'true');
  renderPip();
}

// ── Channels ───────────────────────────────────────────────────────────────

async function startChannel(key) {
  const ch = channels[key];
  if (isRunning(ch) || ch.starting) return;
  const epoch = ++ch.epoch;
  const cancelled = () => ch.epoch !== epoch;
  ch.starting = true;
  setStatus(key, 'starting');
  syncLive();
  let source = null;
  try {
    // The select falls back to an available option when the saved device is gone.
    const choice = field(key, 'source').value || settings[key].source;
    source =
      choice === 'display'
        ? await AudioSource.fromDisplay()
        : await AudioSource.fromDevice(choice, { voice: key === 'me' });
    if (cancelled()) return source.stop();

    const session = new LiveSession({ getUrl: requestSessionUrl, buildSetup: () => buildSetup(key) });
    await source.start((pcm, rms, ms) => {
      if (source.hearsPage && replaysPlayback(key)) [pcm, rms] = [new ArrayBuffer(pcm.byteLength), 0];
      setLevel(key, rms);
      if (session.pushAudio(pcm, rms)) ch.sentMs += ms;
    });
    if (cancelled()) return source.stop();

    source.addEventListener('ended', () => stopChannel(key, 'Sharing stopped'));
    ch.source = source;
    ch.session = session;
    wireSession(key, session);
    session.start();
    if (choice !== 'display') refreshDevices();
  } catch (error) {
    source?.stop();
    if (!cancelled()) setStatus(key, 'error', mediaErrorMessage(error));
  } finally {
    if (!cancelled()) ch.starting = false;
    syncLive();
  }
}

/**
 * Whether translated speech playing now would be translated again by this channel's input: speech in
 * another language, or in its own target language when that is repeated too. It reaches microphones
 * through the speakers and loopback or screen captures through the system mix, and would loop forever,
 * so such inputs get silence while it plays. Speaking over the translation is lost meanwhile.
 */
function replaysPlayback(key) {
  return Object.entries(channels).some(
    ([other, ch]) =>
      ch.player.isPlaying(PLAYBACK_TAIL_S) && (settings.echo || settings[other].target !== settings[key].target),
  );
}

function stopChannel(key, message = '') {
  const ch = channels[key];
  ch.epoch++;
  ch.starting = false;
  ch.session?.stop();
  ch.source?.stop();
  ch.player.flush();
  ch.session = ch.source = null;
  setLevel(key, 0);
  if (ch.status.state !== 'error' || message) setStatus(key, 'stopped', message);
  syncLive();
}

function wireSession(key, session) {
  const ch = channels[key];
  const current = () => ch.session === session;
  session.addEventListener('status', ({ detail }) => {
    if (!current()) return;
    if (detail.state === 'error') {
      stopChannel(key);
      setStatus(key, 'error', detail.message);
    } else if (detail.state !== 'stopped') {
      setStatus(key, detail.state, detail.message);
    }
  });
  // Late text from a stopped or rotated session still belongs to the transcript.
  session.addEventListener('transcript', ({ detail }) =>
    transcript.add(key, detail.connId, detail.kind, detail.text, { lang: detail.lang, target: settings[key].target }),
  );
  session.addEventListener('turn', ({ detail }) => transcript.end(key, detail.connId));
  session.addEventListener('closed', ({ detail }) => transcript.end(key, detail.connId));
  session.addEventListener('audio', ({ detail }) => {
    ch.outBytes += (detail.data.length * 3) / 4;
    if (settings[key].listen && current()) ch.player.enqueue(detail.data);
  });
  session.addEventListener('interrupted', () => current() && ch.player.flush());
}

function buildSetup(key) {
  const generationConfig = {
    responseModalities: ['AUDIO'],
    translationConfig: { targetLanguageCode: settings[key].target, echoTargetLanguage: settings.echo },
  };
  if (settings.voice) {
    generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: settings.voice } } };
  }
  const setup = {
    model: `models/${server.model}`,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    generationConfig,
  };
  const context = settings.context.trim();
  if (context) setup.systemInstruction = { parts: [{ text: context }] };
  return { setup };
}

async function requestSessionUrl() {
  let response;
  try {
    response = await fetch('/api/token', { method: 'POST' });
  } catch {
    throw new Error('local server unreachable');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.url) {
    const fatal = Boolean(body.fatal);
    throw Object.assign(new Error(body.error || `could not get a token (HTTP ${response.status})`), { fatal, immediate: fatal });
  }
  return body.url;
}

function mediaErrorMessage(error) {
  if (error?.name === 'NotAllowedError') return 'Permission denied or sharing cancelled';
  if (error?.name === 'NotFoundError' || error?.name === 'OverconstrainedError') return 'Audio device not found';
  if (error?.name === 'NotReadableError') return 'Audio device is in use by another app';
  return error?.message || String(error);
}

function restartSessions() {
  for (const ch of Object.values(channels)) ch.session?.restart();
}

async function startAll() {
  const keys = Object.keys(channels).filter((key) => settings[key].enabled);
  if (!keys.length) return toast('Turn on at least one source.');
  startedAt = Date.now();
  for (const ch of Object.values(channels)) ch.sentMs = ch.outBytes = 0;
  launching = true;
  syncLive();
  // The tab picker first: it needs the click's user activation.
  for (const key of keys) if (launching) await startChannel(key);
  launching = false;
  syncLive();
}

function stopAll() {
  launching = false;
  for (const key of Object.keys(channels)) stopChannel(key);
}

/** `live` is derived: true while any channel runs or starts. */
function syncLive() {
  live = launching || Object.values(channels).some((ch) => isRunning(ch) || ch.starting);
  if (live) stoppedAt = 0;
  else if (startedAt && !stoppedAt) stoppedAt = Date.now();
  const button = $('#start');
  button.textContent = live ? 'Stop' : 'Start';
  button.classList.toggle('is-live', live);
  for (const key of Object.keys(channels)) {
    channels[key].card.classList.toggle('is-running', isRunning(channels[key]));
    field(key, 'source').disabled = channels[key].starting;
  }
}

// ── Status, meters, devices ────────────────────────────────────────────────

function setStatus(key, state, message = '') {
  const ch = channels[key];
  ch.status = { state, message };
  const el = $('[data-role="status"]', ch.card);
  const text = {
    stopped: message || (settings[key].enabled ? 'Ready' : 'Off'),
    starting: 'Starting…',
    connecting: 'Connecting…',
    live: `Listening · ${ch.source?.description ?? ''}`,
    reconnecting: `Reconnecting · ${message}`,
    error: message,
  }[state];
  el.textContent = text;
  el.title = text;
  el.dataset.state = state;
}

function setLevel(key, rms) {
  // Map RMS to a 0–1 bar on a dB scale from -60 to 0 dBFS.
  const level = rms > 0 ? Math.min(1, Math.max(0, (20 * Math.log10(rms) + 60) / 60)) : 0;
  $('[data-role="level"]', channels[key].card).style.transform = `scaleX(${level.toFixed(3)})`;
}

async function refreshDevices() {
  let devices = [];
  try {
    devices = await listInputDevices();
  } catch {
    /* no media devices: only screen sharing is offered */
  }
  const labelled = devices.filter((d) => d.label);
  const options = labelled.map((d) => new Option(d.label, d.deviceId));

  const others = field('others', 'source');
  const inputs = Object.assign(document.createElement('optgroup'), { label: 'Audio input (e.g. BlackHole)' });
  inputs.append(...options.map((o) => o.cloneNode(true)));
  others.replaceChildren(new Option('Shared tab or screen', 'display'), ...(labelled.length ? [inputs] : []));

  const me = field('me', 'source');
  me.replaceChildren(...(labelled.length ? options : [new Option('Default microphone', 'default')]));

  for (const key of Object.keys(channels)) {
    const select = field(key, 'source');
    select.value = settings[key].source;
    if (select.selectedIndex < 0) select.selectedIndex = 0;
  }
}

// ── Settings & controls ────────────────────────────────────────────────────

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)) ?? {};
    return {
      ...DEFAULTS,
      ...saved,
      others: { ...DEFAULTS.others, ...saved.others },
      me: { ...DEFAULTS.me, ...saved.me },
    };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

function fillLanguages(select) {
  const frequent = Object.assign(document.createElement('optgroup'), { label: 'Frequent' });
  frequent.append(...FREQUENT.map((code) => new Option(languageName(code), code)));
  const all = Object.assign(document.createElement('optgroup'), { label: 'All languages' });
  all.append(...Object.entries(LANGUAGES).map(([code, name]) => new Option(name, code)));
  select.replaceChildren(frequent, all);
}

function applyFontSize() {
  for (const doc of [document, pip?.document].filter(Boolean)) {
    doc.documentElement.style.setProperty('--text-size', `${settings.fontSize}px`);
  }
  const list = pip && $('.pip-feed', pip.document);
  if (list && isPipFollowing(list)) scrollPipToEnd();
}

function bindControls() {
  for (const key of Object.keys(channels)) {
    const s = settings[key];
    const enabled = field(key, 'enabled');
    const source = field(key, 'source');
    const target = field(key, 'target');
    const listen = field(key, 'listen');
    fillLanguages(target);
    target.value = s.target;
    enabled.checked = s.enabled;
    listen.checked = s.listen;
    channels[key].card.classList.toggle('is-disabled', !s.enabled);

    enabled.addEventListener('change', () => {
      s.enabled = enabled.checked;
      saveSettings();
      channels[key].card.classList.toggle('is-disabled', !s.enabled);
      if (live && s.enabled) startChannel(key);
      else if (live) stopChannel(key);
      else setStatus(key, 'stopped');
    });
    source.addEventListener('change', () => {
      s.source = source.value;
      saveSettings();
      if (isRunning(channels[key])) {
        stopChannel(key);
        startChannel(key);
      }
    });
    target.addEventListener('change', () => {
      s.target = target.value;
      saveSettings();
      channels[key].session?.restart();
    });
    listen.addEventListener('change', () => {
      s.listen = listen.checked;
      saveSettings();
      if (!s.listen) channels[key].player.flush();
    });
    setStatus(key, 'stopped');
  }

  const context = $('#context');
  const voice = $('#voice');
  const echo = $('#echo');
  const showOriginal = $('#show-original');
  const fontSize = $('#font-size');
  context.value = settings.context;
  voice.value = settings.voice;
  echo.checked = settings.echo;
  showOriginal.checked = settings.showOriginal;
  fontSize.value = settings.fontSize;
  feed.classList.toggle('hide-original', !settings.showOriginal);
  applyFontSize();

  context.addEventListener('change', () => {
    settings.context = context.value;
    saveSettings();
    restartSessions();
  });
  voice.addEventListener('change', () => {
    settings.voice = voice.value;
    saveSettings();
    restartSessions();
  });
  echo.addEventListener('change', () => {
    settings.echo = echo.checked;
    saveSettings();
    restartSessions();
  });
  showOriginal.addEventListener('change', () => {
    settings.showOriginal = showOriginal.checked;
    saveSettings();
    feed.classList.toggle('hide-original', !settings.showOriginal);
  });
  fontSize.addEventListener('input', () => {
    settings.fontSize = Number(fontSize.value);
    saveSettings();
    applyFontSize();
  });

  $('#start').addEventListener('click', () => (live ? stopAll() : startAll()));
  $('#pip').addEventListener('click', togglePip);
  $('#jump').addEventListener('click', scrollToEnd);
  feed.addEventListener('scroll', () => {
    if (isAtEnd()) $('#jump').hidden = true;
  });
  $('#copy').addEventListener('click', async () => {
    if (!transcript.segments.length) return toast('The transcript is empty.');
    await navigator.clipboard.writeText(transcript.toMarkdown(LABELS));
    toast('Transcript copied.');
  });
  $('#export').addEventListener('click', () => {
    if (!transcript.segments.length) return toast('The transcript is empty.');
    const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
    const url = URL.createObjectURL(new Blob([transcript.toMarkdown(LABELS)], { type: 'text/markdown' }));
    Object.assign(document.createElement('a'), { href: url, download: `transcript-${stamp}.md` }).click();
    URL.revokeObjectURL(url);
  });
  $('#clear').addEventListener('click', () => {
    if (!transcript.segments.length || !confirm('Clear the transcript?')) return;
    transcript.clear();
    for (const el of segmentElements.values()) el.remove();
    segmentElements.clear();
    persistTranscript();
    $('#empty').hidden = false;
    renderPip();
  });

  navigator.mediaDevices?.addEventListener('devicechange', refreshDevices);
  addEventListener('pagehide', persistTranscript);
  addEventListener('beforeunload', (event) => {
    if (live) event.preventDefault();
  });
}

let toastTimer = 0;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2600);
}

function banner(message, tone = 'error') {
  const el = $('#banner');
  el.textContent = message;
  el.dataset.tone = tone;
  el.hidden = false;
}

function tick() {
  transcript.sweep();
  if (startedAt) {
    const seconds = Math.floor(((stoppedAt || Date.now()) - startedAt) / 1000);
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = String(seconds % 60).padStart(2, '0');
    $('#elapsed').textContent = h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }
  let inputMin = 0;
  let outputMin = 0;
  for (const ch of Object.values(channels)) {
    inputMin += ch.sentMs / 60_000;
    outputMin += ch.outBytes / OUTPUT_BYTES_PER_MIN;
  }
  const cost = inputMin * PRICE_PER_MIN.input + outputMin * PRICE_PER_MIN.output;
  const el = $('#cost');
  el.textContent = `$${cost.toFixed(2)}`;
  el.title = `Estimate at paid-tier rates: ${inputMin.toFixed(1)} min of audio sent, ${outputMin.toFixed(1)} min of translated audio received.`;
}

async function init() {
  bindControls();
  transcript.load(JSON.parse(localStorage.getItem(TRANSCRIPT_KEY) || '[]'));
  for (const seg of transcript.segments) renderSegment(seg);
  scrollToEnd();
  refreshDevices();
  syncLive();
  setInterval(tick, 1000);

  if (!window.isSecureContext) {
    banner('Open the app from http://localhost: on an insecure address the browser blocks the microphone and screen sharing.');
  }
  try {
    server = await (await fetch('/api/config')).json();
  } catch {
    return banner('The local server is not responding. Start it with yarn start.');
  }
  $('#model').textContent = server.model;
  if (server.mock) banner('Demo mode: sentences are simulated and Gemini is not called.', 'info');
  else if (!server.hasKey) banner('GEMINI_API_KEY is missing from the server .env file.');
}

init();
