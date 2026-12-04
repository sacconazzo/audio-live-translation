// A stand-in for the Gemini Live translate endpoint, for demos and tests.
// It validates what the client sends (setup shape, audio format) the way the
// real service would reject it, and answers with scripted transcripts in the
// same message shapes. Keep it in sync with docs/gemini-live-protocol.md.

import { WebSocketServer } from 'ws';

const TO_ITALIAN = [
  ['Good morning everyone, thanks for joining the call.', 'Buongiorno a tutti, grazie per esservi collegati.'],
  ['Let me share the numbers for the quarter first.', 'Prima vi mostro i numeri del trimestre.'],
  ['Revenue grew twelve percent compared to last year.', 'Il fatturato è cresciuto del dodici per cento rispetto all’anno scorso.'],
  ['We still need to fix onboarding before the launch.', 'Dobbiamo ancora sistemare l’onboarding prima del lancio.'],
  ['Does anyone have questions before we move on?', 'Qualcuno ha domande prima di andare avanti?'],
];
const FROM_ITALIAN = [
  ['Sì, ho una domanda sui tempi di consegna.', 'Yes, I have a question about the delivery timeline.'],
  ['Possiamo spostare la demo a giovedì prossimo?', 'Can we move the demo to next Thursday?'],
  ['Per me va bene, aggiorno io il documento.', 'That works for me, I will update the document.'],
];

const CHUNKS_PER_WORD = 3; // one word every 300 ms of received audio
const PAUSE_STEPS = 6;
const SILENT_AUDIO = Buffer.alloc(24000 * 2 * 0.2).toString('base64'); // 200 ms at 24 kHz

export function validateSetup(message) {
  const setup = message?.setup;
  if (!setup) return 'first message must be setup';
  if (typeof setup.model !== 'string' || !setup.model.startsWith('models/')) return 'invalid model';
  const config = setup.generationConfig;
  if (!config?.responseModalities?.includes('AUDIO')) return 'responseModalities must be ["AUDIO"]';
  if (!config.translationConfig?.targetLanguageCode) return 'missing generationConfig.translationConfig.targetLanguageCode';
  if (!setup.inputAudioTranscription || !setup.outputAudioTranscription) return 'transcriptions not enabled';
  if (setup.systemInstruction && !Array.isArray(setup.systemInstruction.parts)) return 'invalid systemInstruction';
  return null;
}

export function validateAudio(audio) {
  if (audio.mimeType !== 'audio/pcm;rate=16000') return `unsupported mimeType ${audio.mimeType}`;
  const bytes = Buffer.from(audio.data ?? '', 'base64').length;
  if (!bytes || bytes % 2) return 'audio must be 16-bit PCM';
  return null;
}

/**
 * Handles WebSocket upgrades on `path` of an existing http.Server.
 * @param {import('node:http').Server} server
 * @param {{ path?: string, goAwayAfterMs?: number }} [options]
 */
export function attachMockGemini(server, { path = '/mock-live', goAwayAfterMs = 0 } = {}) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== path) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => runSession(ws, url.searchParams.get('access_token') ?? '', goAwayAfterMs));
  });
  return wss;
}

function runSession(ws, token, goAwayAfterMs) {
  // The real service sends binary frames containing JSON.
  const send = (message) => ws.readyState === ws.OPEN && ws.send(Buffer.from(JSON.stringify(message)));
  if (!token.startsWith('mock-')) return ws.close(1008, 'invalid access token');

  let script = null;
  let sourceLang = '';
  let targetLang = '';
  let line = 0;
  let heard = 0;
  let spoken = 0;
  let chunks = 0;
  let pause = 0;
  let goAwayTimer;

  const words = () => script[line % script.length].map((s) => s.split(' '));
  const finishLine = () => {
    const [source, target] = words();
    if (!heard) return;
    if (heard < source.length) send({ serverContent: { inputTranscription: { text: ` ${source.slice(heard).join(' ')}`, languageCode: sourceLang } } });
    if (spoken < target.length) send({ serverContent: { outputTranscription: { text: ` ${target.slice(spoken).join(' ')}`, languageCode: targetLang } } });
    send({ serverContent: { generationComplete: true, turnComplete: true } });
    line++;
    heard = spoken = 0;
    pause = PAUSE_STEPS;
  };

  const step = () => {
    if (pause > 0) return void pause--;
    const [source, target] = words();
    if (heard < source.length) {
      const content = { inputTranscription: { text: `${heard ? ' ' : ''}${source[heard]}`, languageCode: sourceLang } };
      if (heard + 1 < source.length) content.interimInputTranscription = { text: source[heard + 1] };
      send({ serverContent: content });
      heard++;
    }
    // The translation trails the speech by a few words, like the real model.
    if (heard >= Math.min(3, source.length) && spoken < target.length) {
      send({
        serverContent: {
          outputTranscription: { text: `${spoken ? ' ' : ''}${target[spoken]}`, languageCode: targetLang },
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: SILENT_AUDIO } }] },
        },
      });
      spoken++;
    }
    if (heard === source.length && spoken === target.length) finishLine();
  };

  ws.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return ws.close(1007, 'invalid JSON');
    }

    if (!script) {
      const error = validateSetup(message);
      if (error) return ws.close(1007, error);
      targetLang = message.setup.generationConfig.translationConfig.targetLanguageCode;
      const toItalian = targetLang === 'it';
      sourceLang = toItalian ? 'en' : 'it';
      script = toItalian
        ? TO_ITALIAN
        : FROM_ITALIAN.map(([source, english]) => [source, targetLang === 'en' ? english : `[${targetLang}] ${english}`]);
      send({ setupComplete: {} });
      if (goAwayAfterMs) goAwayTimer = setTimeout(() => send({ goAway: { timeLeft: '10s' } }), goAwayAfterMs);
      return;
    }

    const input = message.realtimeInput;
    if (!input) return ws.close(1007, 'unexpected message');
    if (input.audioStreamEnd) return finishLine();
    if (input.audio) {
      const error = validateAudio(input.audio);
      if (error) return ws.close(1007, error);
      if (++chunks % CHUNKS_PER_WORD === 0) step();
    }
  });
  ws.on('close', () => clearTimeout(goAwayTimer));
}
