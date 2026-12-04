// One continuous translation stream over the Gemini Live API (raw WebSocket).
//
// A Live connection lasts ~10 minutes and an audio session ~15. Translation
// needs no long-term context, so instead of session resumption the stream is
// rotated: a fresh connection is opened before the old one expires, audio is
// switched over at the next pause, and the old one is drained so its last
// sentence still arrives. Unexpected drops reconnect with backoff, buffering
// audio meanwhile. Wire format: docs/gemini-live-protocol.md.

const MIME = 'audio/pcm;rate=16000';
const FATAL_CLOSE_CODES = new Set([1007, 1008]); // invalid setup, auth or quota
const MAX_QUEUE = 150; // chunks (~15 s) kept while disconnected
const SILENCE_RMS = 0.01;

const DEFAULT_TIMINGS = {
  connectTimeout: 15_000,
  rotateEvery: 9 * 60_000,
  swapMaxWait: 4_000, // longest wait for a pause before switching connection
  drain: 8_000, // how long a retired connection may still deliver text
  stopDrain: 3_000, // same, after stop()
  healthy: 30_000, // uptime after which the failure counter resets
  retryRotation: 20_000,
};

const CLOSE_REASONS = {
  1006: 'connessione interrotta',
  1007: 'configurazione rifiutata',
  1008: 'accesso negato o quota esaurita',
  1011: 'errore interno di Gemini',
};

export function describeClose(code, reason) {
  return `${CLOSE_REASONS[code] ?? 'connessione chiusa'} (${code}${reason ? `: ${reason}` : ''})`;
}

export function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const decoder = new TextDecoder();
let connectionSeq = 0;

class Connection extends EventTarget {
  constructor(url, setupMessage, timeoutMs) {
    super();
    this.id = ++connectionSeq;
    this.url = url;
    this.setupMessage = setupMessage;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.ready = false;
  }

  get isOpen() {
    return this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  /** Resolves on setupComplete. */
  open() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        error ? reject(error) : resolve();
      };
      const timer = setTimeout(() => {
        settle(new Error('Gemini non risponde'));
        this.close();
      }, this.timeoutMs);

      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => ws.send(JSON.stringify(this.setupMessage));
      ws.onmessage = ({ data }) => {
        let message;
        try {
          message = JSON.parse(typeof data === 'string' ? data : decoder.decode(data));
        } catch {
          return;
        }
        if (this.ready) {
          this.dispatchEvent(new CustomEvent('message', { detail: message }));
        } else if (message.setupComplete) {
          this.ready = true;
          settle();
        }
      };
      ws.onclose = ({ code, reason }) => {
        if (!this.ready) {
          settle(Object.assign(new Error(describeClose(code, reason)), { fatal: FATAL_CLOSE_CODES.has(code) }));
        }
        this.dispatchEvent(new CustomEvent('close', { detail: { code, reason } }));
      };
    });
  }

  send(message) {
    if (!this.isOpen) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  close() {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
  }
}

/**
 * Events (CustomEvent detail):
 *   status      { state: 'connecting'|'live'|'reconnecting'|'stopped'|'error', message }
 *   transcript  { connId, kind: 'input'|'interim'|'output', text, lang }
 *   audio       { connId, data }  base64 PCM 24 kHz
 *   turn        { connId }        turn complete
 *   closed      { connId }        a connection ended (its open segment can be closed)
 *   interrupted { connId }
 */
export class LiveSession extends EventTarget {
  /**
   * @param {object} o
   * @param {() => Promise<string>} o.getUrl     WebSocket URL with a fresh ephemeral token
   * @param {() => object} o.buildSetup          the { setup } message for a new connection
   * @param {Partial<typeof DEFAULT_TIMINGS>} [o.timings]
   */
  constructor({ getUrl, buildSetup, timings = {} }) {
    super();
    this.getUrl = getUrl;
    this.buildSetup = buildSetup;
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.state = 'stopped';
    this.stopped = true;
    this.active = null; // connection receiving audio
    this.pending = null; // replacement waiting for a pause
    this.pendingSince = 0;
    this.connecting = false;
    this.rotating = false;
    this.restartRequested = false;
    this.failures = 0;
    this.queue = [];
    this.timers = new Map();
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const name of [...this.timers.keys()]) this.clearTimer(name);
    for (const conn of [this.active, this.pending]) if (conn) this.retire(conn, this.timings.stopDrain);
    this.active = this.pending = null;
    this.queue = [];
    this.setState('stopped');
  }

  /** Apply a changed setup (language, context, voice) without dropping audio. */
  restart() {
    if (this.stopped) return;
    if (this.active && !this.rotating && !this.pending) this.rotate();
    else this.restartRequested = true;
  }

  /** @returns {boolean} whether the chunk was accepted */
  pushAudio(pcm, rms = 1) {
    if (this.stopped) return false;
    if (this.pending && (rms < SILENCE_RMS || performance.now() - this.pendingSince > this.timings.swapMaxWait)) {
      this.swap();
    }
    const data = toBase64(pcm);
    if (this.active && this.sendAudio(this.active, data)) return true;
    this.queue.push(data);
    if (this.queue.length > MAX_QUEUE) this.queue.shift();
    return true;
  }

  // ── internals ────────────────────────────────────────────────────────────

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setState(state, message = '') {
    this.state = state;
    this.emit('status', { state, message });
  }

  setTimer(name, ms, fn) {
    this.clearTimer(name);
    this.timers.set(
      name,
      setTimeout(() => {
        this.timers.delete(name);
        fn();
      }, ms),
    );
  }

  clearTimer(name) {
    clearTimeout(this.timers.get(name));
    this.timers.delete(name);
  }

  sendAudio(conn, data) {
    return conn.send({ realtimeInput: { audio: { data, mimeType: MIME } } });
  }

  async open() {
    const url = await this.getUrl();
    const conn = new Connection(url, this.buildSetup(), this.timings.connectTimeout);
    conn.addEventListener('message', (e) => this.onMessage(conn, e.detail));
    conn.addEventListener('close', (e) => this.onClose(conn, e.detail));
    await conn.open();
    return conn;
  }

  async connect() {
    if (this.stopped || this.connecting || this.active) return;
    this.connecting = true;
    if (!this.failures) this.setState('connecting');
    let conn;
    try {
      conn = await this.open();
    } catch (error) {
      this.connecting = false;
      if (this.stopped) return;
      this.failures++;
      if (error.fatal && (error.immediate || this.failures >= 3)) return this.fail(error.message);
      return this.reconnect(error.message);
    }
    this.connecting = false;
    if (this.stopped || this.active) return conn.close(); // a pending rotation took over meanwhile
    this.activate(conn);
  }

  reconnect(message) {
    const delay = this.failures <= 1 ? 0 : Math.min(15_000, 500 * 2 ** this.failures);
    this.setState('reconnecting', delay ? `${message} · nuovo tentativo tra ${Math.ceil(delay / 1000)} s` : message);
    if (delay) this.setTimer('retry', delay, () => this.connect());
    else this.connect();
  }

  fail(message) {
    this.stop();
    this.setState('error', message);
  }

  activate(conn) {
    this.active = conn;
    const queued = this.queue;
    this.queue = [];
    for (const data of queued) this.sendAudio(conn, data);
    this.setState('live');
    this.setTimer('rotate', this.timings.rotateEvery, () => this.rotate());
    this.setTimer('healthy', this.timings.healthy, () => {
      if (this.active === conn) this.failures = 0;
    });
    if (this.restartRequested) {
      this.restartRequested = false;
      queueMicrotask(() => this.rotate()); // after a rotation in progress has finished
    }
  }

  async rotate() {
    if (this.stopped || this.rotating || this.pending || !this.active) return;
    this.rotating = true;
    this.clearTimer('rotate');
    try {
      const conn = await this.open();
      if (this.stopped) return conn.close();
      if (!this.active) return this.activate(conn); // the old connection died meanwhile
      this.pending = conn;
      this.pendingSince = performance.now();
      // Normally swapped by pushAudio at a pause; this covers a stalled input.
      this.setTimer('swap', this.timings.swapMaxWait + 500, () => this.swap());
    } catch {
      if (this.stopped) return;
      if (!this.active) this.connect();
      else this.setTimer('rotate', this.timings.retryRotation, () => this.rotate());
    } finally {
      this.rotating = false;
    }
  }

  swap() {
    const next = this.pending;
    if (!next) return;
    const old = this.active;
    this.pending = null;
    this.clearTimer('swap');
    this.activate(next);
    if (old) this.retire(old);
  }

  retire(conn, after = this.timings.drain) {
    conn.send({ realtimeInput: { audioStreamEnd: true } });
    setTimeout(() => conn.close(), after);
  }

  onMessage(conn, message) {
    const content = message.serverContent;
    if (content) {
      const connId = conn.id;
      const transcript = (kind, part) =>
        part?.text && this.emit('transcript', { connId, kind, text: part.text, lang: part.languageCode ?? '' });
      transcript('input', content.inputTranscription);
      transcript('interim', content.interimInputTranscription);
      transcript('output', content.outputTranscription);
      for (const part of content.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) this.emit('audio', { connId, data: part.inlineData.data });
      }
      if (content.interrupted) this.emit('interrupted', { connId });
      if (content.turnComplete) this.emit('turn', { connId });
    }
    if (message.goAway && conn === this.active) this.rotate();
  }

  onClose(conn, { code, reason }) {
    this.emit('closed', { connId: conn.id });
    if (this.stopped) return;
    if (conn === this.pending) {
      this.pending = null;
      this.clearTimer('swap');
      this.setTimer('rotate', this.timings.retryRotation, () => this.rotate());
      return;
    }
    if (conn !== this.active) return;
    this.active = null;
    this.clearTimer('rotate');
    if (this.pending) return this.swap(); // the replacement is already connected
    if (this.rotating) return; // the rotation in progress takes over
    this.failures++;
    if (FATAL_CLOSE_CODES.has(code) && this.failures >= 3) return this.fail(describeClose(code, reason));
    this.reconnect(describeClose(code, reason));
  }
}
