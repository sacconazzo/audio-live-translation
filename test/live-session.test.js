import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { attachMockGemini } from '../mock/gemini-mock.js';
import { LiveSession } from '../public/live-session.js';

const TIMINGS = { connectTimeout: 1000, rotateEvery: 60_000, swapMaxWait: 150, drain: 100, stopDrain: 50, healthy: 60_000, retryRotation: 200 };

const setupFor = (target, extra = {}) => ({
  setup: {
    model: 'models/test',
    generationConfig: { responseModalities: ['AUDIO'], translationConfig: { targetLanguageCode: target } },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    ...extra,
  },
});

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function startServer(mockOptions = {}) {
  const server = http.createServer((req, res) => res.end());
  const wss = attachMockGemini(server, mockOptions);
  const serverConns = []; // { ws, audio: number }
  // The mock handles upgrades with a callback, so 'connection' is never emitted: wrap it to observe sessions.
  const handleUpgrade = wss.handleUpgrade.bind(wss);
  wss.handleUpgrade = (req, socket, head, cb) =>
    handleUpgrade(req, socket, head, (ws, r) => {
      const rec = { ws, audio: 0 };
      serverConns.push(rec);
      ws.on('message', (raw) => {
        if (JSON.parse(raw.toString()).realtimeInput?.audio) rec.audio++;
      });
      cb(ws, r);
    });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${server.address().port}/mock-live?access_token=mock-test`;
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { server, wss, url, serverConns };
}

/** Creates a session, records its events and pumps synthetic 100 ms chunks. */
function harness({ url, buildSetup = () => setupFor('it'), timings = {}, getUrl, rms = 1 }) {
  const session = new LiveSession({ getUrl: getUrl ?? (async () => url), buildSetup, timings: { ...TIMINGS, ...timings } });
  const events = [];
  for (const type of ['status', 'transcript', 'closed', 'turn', 'audio']) {
    session.addEventListener(type, (e) => events.push({ type, ...e.detail }));
  }
  let timer = null;
  const h = {
    session,
    events,
    rms,
    states: () => events.filter((e) => e.type === 'status').map((e) => e.state),
    transcripts: (kind) => events.filter((e) => e.type === 'transcript' && (!kind || e.kind === kind)),
    pump() {
      const chunk = new Int16Array(1600).buffer;
      timer = setInterval(() => session.pushAudio(chunk, h.rms), 10);
    },
    stopPump() {
      clearInterval(timer);
      timer = null;
    },
    async waitFor(predicate, what, ms = 2500) {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > ms) assert.fail(`timeout waiting for ${what}; states=${h.states()}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  };
  cleanups.push(() => {
    h.stopPump();
    session.stop();
  });
  return h;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('LiveSession against the mock Gemini', () => {
  it('connects, goes live and streams input + output transcripts with connId', async () => {
    const { url } = await startServer();
    const h = harness({ url });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    assert.deepEqual(h.states().slice(0, 2), ['connecting', 'live']);
    h.pump();
    await h.waitFor(() => h.transcripts('input').length >= 2 && h.transcripts('output').length >= 1, 'transcripts');
    const input = h.transcripts('input')[0];
    assert.equal(typeof input.connId, 'number');
    assert.equal(input.lang, 'en');
    assert.match(input.text, /Good/);
    const output = h.transcripts('output')[0];
    assert.equal(output.lang, 'it');
    assert.equal(output.connId, input.connId);
    assert.ok(h.transcripts('interim').length > 0);
    assert.ok(h.events.some((e) => e.type === 'audio'));
  });

  it('rotates on goAway: new connection takes over, audio keeps flowing, old one closes', async () => {
    const { url, serverConns } = await startServer({ goAwayAfterMs: 150 });
    const h = harness({ url });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    h.pump();
    await h.waitFor(() => h.transcripts().length > 0, 'first transcripts');
    const firstId = h.transcripts()[0].connId;
    await h.waitFor(() => h.session.active && h.session.active.id !== firstId, 'swap to a new connection');
    const secondId = h.session.active.id;
    assert.notEqual(secondId, firstId);
    await h.waitFor(() => h.transcripts().some((t) => t.connId === secondId), 'transcripts from new connection');
    await h.waitFor(() => h.events.some((e) => e.type === 'closed' && e.connId === firstId), 'old connection closed');
    assert.equal(h.session.state, 'live');
    assert.ok(serverConns.length >= 2);
    assert.ok(serverConns[1].audio > 0, 'new connection received audio');
    assert.ok(!h.states().includes('reconnecting'), 'rotation is not a reconnect');
    assert.ok(!h.states().includes('error'));
  });

  it('promotes the pending connection when the active one drops before the swap', async () => {
    const { url, serverConns } = await startServer();
    // Loud input and a long swap window: the replacement stays pending until the old connection dies.
    const h = harness({ url, timings: { swapMaxWait: 5000 }, rms: 1 });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    h.pump();
    h.session.restart();
    await h.waitFor(() => h.session.pending, 'pending replacement');
    const pendingId = h.session.pending.id;
    serverConns[0].ws.close(1011, 'expired');
    await h.waitFor(() => h.session.active?.id === pendingId, 'pending promoted');
    await sleep(150);
    assert.equal(serverConns.length, 2, 'no extra connection opened');
    assert.equal(serverConns.filter((c) => c.ws.readyState === c.ws.OPEN).length, 1, 'exactly one open connection');
    assert.ok(!h.states().includes('reconnecting'));
  });

  it('swaps at a pause when the input is silent (rms below threshold)', async () => {
    const { url } = await startServer({ goAwayAfterMs: 100 });
    const h = harness({ url, timings: { swapMaxWait: 5000 }, rms: 1 });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    h.pump();
    const firstId = h.session.active.id;
    await h.waitFor(() => h.session.pending, 'pending replacement');
    await sleep(100);
    assert.equal(h.session.active.id, firstId, 'loud audio does not trigger the swap');
    h.rms = 0;
    await h.waitFor(() => h.session.active.id !== firstId && !h.session.pending, 'swap on silence');
  });

  it('restart() rotates to a new connection using the new setup', async () => {
    const { url } = await startServer();
    let target = 'en';
    const h = harness({ url, buildSetup: () => setupFor(target) });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    h.pump();
    await h.waitFor(() => h.transcripts('output').length >= 2, 'english output');
    const firstId = h.session.active.id;
    const before = h.transcripts('output');
    assert.ok(before.every((t) => !t.text.includes('[')), 'en target has no prefix');
    assert.equal(before[0].lang, 'en');
    target = 'fr';
    h.session.restart();
    await h.waitFor(() => h.transcripts('output').some((t) => t.connId !== firstId && t.text.includes('[fr]')), 'french output');
    const fr = h.transcripts('output').find((t) => t.text.includes('[fr]'));
    assert.equal(fr.lang, 'fr');
    assert.notEqual(h.session.active.id, firstId);
  });

  it('ends in error (fatal 1007) after retries when the setup is invalid', async () => {
    const { url, serverConns } = await startServer();
    const h = harness({ url, buildSetup: () => ({ setup: { ...setupFor('it').setup, generationConfig: { responseModalities: ['AUDIO'] } } }) });
    h.session.start();
    await h.waitFor(() => h.session.state === 'error', 'error state', 2800);
    const states = h.states();
    assert.ok(states.includes('reconnecting'), 'retried first');
    assert.equal(states.at(-1), 'error');
    const err = h.events.findLast((e) => e.state === 'error');
    assert.match(err.message, /1007/);
    assert.match(err.message, /translationConfig/);
    assert.equal(serverConns.length, 3, 'three attempts before giving up');
    await sleep(100);
    assert.equal(serverConns.length, 3, 'no further attempts');
    assert.equal(h.session.pushAudio(new Int16Array(10).buffer), false);
  });

  it('fails immediately when getUrl throws a fatal+immediate error', async () => {
    let calls = 0;
    const h = harness({
      getUrl: async () => {
        calls++;
        throw Object.assign(new Error('GEMINI_API_KEY is missing'), { fatal: true, immediate: true });
      },
    });
    h.session.start();
    await h.waitFor(() => h.session.state === 'error', 'error');
    assert.equal(calls, 1);
    assert.deepEqual(h.states(), ['connecting', 'stopped', 'error']);
    assert.equal(h.events.at(-1).message, 'GEMINI_API_KEY is missing');
  });

  it('retries a non-fatal getUrl failure instead of failing', async () => {
    const { url } = await startServer();
    let calls = 0;
    const h = harness({
      url,
      getUrl: async () => {
        if (++calls === 1) throw new Error('boom');
        return url;
      },
    });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live after retry');
    assert.deepEqual(h.states(), ['connecting', 'reconnecting', 'live']);
  });

  it('reconnects after an unexpected server close and flushes queued audio', async () => {
    const { url, serverConns } = await startServer();
    const h = harness({ url });
    let queued = 0;
    h.session.addEventListener('status', (e) => {
      if (e.detail.state === 'reconnecting') {
        for (let i = 0; i < 5; i++) queued += h.session.pushAudio(new Int16Array(1600).buffer) ? 1 : 0;
      }
    });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    const firstId = h.session.active.id;
    serverConns[0].ws.close(1011, 'boom');
    await h.waitFor(() => h.states().filter((s) => s === 'live').length === 2, 'live again');
    const states = h.states();
    assert.ok(states.indexOf('reconnecting') > states.indexOf('live'));
    assert.equal(states.at(-1), 'live');
    assert.equal(queued, 5);
    assert.notEqual(h.session.active.id, firstId);
    await h.waitFor(() => serverConns[1]?.audio >= 5, 'queued audio delivered to the new connection');
    h.pump();
    await h.waitFor(() => h.transcripts().some((t) => t.connId === h.session.active.id), 'transcripts after reconnect');
    assert.ok(h.events.some((e) => e.type === 'closed' && e.connId === firstId));
  });

  it('stop() ends the session and does not reconnect', async () => {
    const { url, serverConns } = await startServer();
    const h = harness({ url });
    h.session.start();
    await h.waitFor(() => h.session.state === 'live', 'live');
    h.pump();
    await sleep(50);
    h.session.stop();
    h.stopPump();
    assert.equal(h.session.state, 'stopped');
    assert.equal(h.states().at(-1), 'stopped');
    assert.equal(h.session.pushAudio(new Int16Array(10).buffer), false);
    await sleep(300);
    assert.equal(serverConns.length, 1);
    assert.ok(!h.states().includes('reconnecting'));
    assert.equal(h.session.state, 'stopped');
    h.session.stop(); // idempotent
  });
});
