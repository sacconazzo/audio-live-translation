// AudioWorklet: downmix to mono, resample to the target rate and emit
// fixed-size chunks of 16-bit little-endian PCM plus their RMS level.

class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate = 16000, chunkMs = 100 } = options.processorOptions ?? {};
    this.ratio = sampleRate / targetRate; // AudioWorkletGlobalScope.sampleRate
    this.size = Math.round((targetRate * chunkMs) / 1000);
    this.chunk = new Int16Array(this.size);
    this.length = 0;
    this.squares = 0;
    this.phase = 0;
    this.sum = 0;
    this.count = 0;
  }

  push(value) {
    const v = value > 1 ? 1 : value < -1 ? -1 : value;
    this.chunk[this.length++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    this.squares += v * v;
    if (this.length < this.size) return;
    const rms = Math.sqrt(this.squares / this.size);
    this.port.postMessage({ pcm: this.chunk.buffer, rms }, [this.chunk.buffer]);
    this.chunk = new Int16Array(this.size);
    this.length = 0;
    this.squares = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    const frames = channels[0].length;
    for (let i = 0; i < frames; i++) {
      let v = 0;
      for (let c = 0; c < channels.length; c++) v += channels[c][i];
      v /= channels.length;
      if (this.ratio === 1) {
        this.push(v);
        continue;
      }
      // Box-filter decimation: average the input samples that fall in one output period.
      this.sum += v;
      this.count++;
      this.phase++;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        this.push(this.sum / this.count);
        this.sum = 0;
        this.count = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
