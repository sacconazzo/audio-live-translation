// Audio in (capture → 16 kHz PCM chunks) and audio out (24 kHz PCM playback).

const CAPTURE_RATE = 16000;
const CHUNK_MS = 100;
const WORKLET_URL = new URL('./pcm-worklet.js', import.meta.url);

const SURFACES = { browser: 'scheda', window: 'finestra', monitor: 'schermo intero' };

export class AudioSource extends EventTarget {
  /** @param {MediaStream} stream @param {string} description */
  constructor(stream, description) {
    super();
    this.stream = stream;
    this.description = description;
    this.context = null;
  }

  /** Tab, window or screen shared via the browser picker, with its audio. */
  static async fromDisplay() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Questo browser non può catturare l’audio di schede o schermo. Usa Chrome desktop.');
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      // Chrome requires video to offer audio; keep it as cheap as possible.
      video: { frameRate: { max: 1 }, width: { max: 320 }, height: { max: 240 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      preferCurrentTab: false,
    });
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error(
        'Nessun audio condiviso. Riprova e attiva “Condividi anche l’audio della scheda” (o “audio di sistema” per lo schermo intero).',
      );
    }
    const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
    return new AudioSource(stream, SURFACES[surface] ?? 'condivisione');
  }

  /**
   * An audio input device: the microphone, or a loopback device such as BlackHole.
   * @param {string} deviceId  '' or 'default' for the system default
   * @param {{ voice: boolean }} o  voice processing (echo cancellation, noise suppression) for a microphone
   */
  static async fromDevice(deviceId, { voice }) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId && deviceId !== 'default' ? { exact: deviceId } : undefined,
        channelCount: 1,
        echoCancellation: voice,
        noiseSuppression: voice,
        autoGainControl: voice,
      },
    });
    const label = stream.getAudioTracks()[0]?.label.replace(/^(Default|Predefinito) - /, '') || 'microfono';
    return new AudioSource(stream, label);
  }

  /** @param {(pcm: ArrayBuffer, rms: number, ms: number) => void} onChunk */
  async start(onChunk) {
    const audioOnly = new MediaStream(this.stream.getAudioTracks());
    let context = new AudioContext({ sampleRate: CAPTURE_RATE });
    let input;
    try {
      input = context.createMediaStreamSource(audioOnly);
    } catch {
      // Browsers that cannot resample a media stream: capture at the device rate, the worklet resamples.
      await context.close();
      context = new AudioContext();
      input = context.createMediaStreamSource(audioOnly);
    }
    this.context = context;
    await context.audioWorklet.addModule(WORKLET_URL);
    const node = new AudioWorkletNode(context, 'pcm-capture', {
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { targetRate: CAPTURE_RATE, chunkMs: CHUNK_MS },
    });
    node.port.onmessage = ({ data }) => onChunk(data.pcm, data.rms, data.pcm.byteLength / 2 / (CAPTURE_RATE / 1000));
    // The graph must reach the destination to be processed; a muted gain keeps it silent.
    const mute = context.createGain();
    mute.gain.value = 0;
    input.connect(node).connect(mute).connect(context.destination);
    if (context.state === 'suspended') await context.resume();

    for (const track of this.stream.getAudioTracks()) {
      track.addEventListener('ended', () => this.dispatchEvent(new Event('ended')), { once: true });
    }
  }

  stop() {
    this.stream.getTracks().forEach((t) => t.stop());
    this.context?.close().catch(() => {});
    this.context = null;
  }
}

export async function listInputDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput');
}

/** Gapless playback of base64 16-bit PCM chunks. */
export class PcmPlayer {
  constructor(rate = 24000, maxLagSeconds = 4) {
    this.rate = rate;
    this.maxLag = maxLagSeconds;
    this.context = null;
    this.next = 0;
    this.sources = new Set();
  }

  enqueue(base64) {
    this.context ??= new AudioContext({ sampleRate: this.rate });
    const ctx = this.context;
    if (ctx.state === 'suspended') ctx.resume();
    // Falling too far behind live speech is worse than skipping.
    if (this.next - ctx.currentTime > this.maxLag) this.flush();

    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    const buffer = ctx.createBuffer(1, samples.length, this.rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) data[i] = samples[i] / 0x8000;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const at = Math.max(ctx.currentTime + 0.05, this.next);
    source.start(at);
    this.next = at + buffer.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
  }

  flush() {
    for (const s of this.sources) s.stop();
    this.sources.clear();
    this.next = 0;
  }

  close() {
    this.flush();
    this.context?.close().catch(() => {});
    this.context = null;
  }
}
