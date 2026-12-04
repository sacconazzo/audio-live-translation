// Turns the streamed transcription chunks of one or more Live sessions into
// readable segments. Pure logic, no DOM: covered by test/transcript.test.js.

export const IDLE_SPLIT_MS = 4000;
export const MAX_SEGMENT_CHARS = 480;
const SENTENCE_END = /[.!?…。！？]["'»”)]?\s*$/;

export class Transcript {
  /**
   * @param {object} [o]
   * @param {(segment: object, removed?: boolean) => void} [o.onChange]
   * @param {() => number} [o.now]
   */
  constructor({ onChange = () => {}, now = () => Date.now() } = {}) {
    this.onChange = onChange;
    this.now = now;
    this.segments = [];
    this.open = new Map(); // `${speaker}:${connId}` -> segment still receiving text
    this.seq = 0;
  }

  /**
   * @param {string} speaker  channel key ('others' | 'me')
   * @param {number} connId   Live connection the chunk came from
   * @param {'input'|'interim'|'output'} kind
   * @param {string} text
   * @param {{ lang?: string, target?: string }} [meta]
   */
  add(speaker, connId, kind, text, { lang = '', target = '' } = {}) {
    if (!text) return null;
    const key = `${speaker}:${connId}`;
    const now = this.now();
    let seg = this.open.get(key);
    if (seg && now - seg.updatedAt > IDLE_SPLIT_MS) {
      this.finalize(seg);
      seg = null;
    }
    if (!seg) {
      seg = {
        id: `${now.toString(36)}-${++this.seq}`,
        speaker,
        startedAt: now,
        updatedAt: now,
        original: '',
        interim: '',
        translation: '',
        srcLang: '',
        dstLang: target,
        final: false,
      };
      this.segments.push(seg);
      this.open.set(key, seg);
    }

    if (kind === 'input') {
      seg.original += text;
      seg.interim = '';
      if (lang) seg.srcLang = lang;
    } else if (kind === 'interim') {
      seg.interim = text;
    } else {
      seg.translation += text;
      if (lang) seg.dstLang = lang;
    }
    seg.updatedAt = now;
    this.onChange(seg);

    if (kind === 'output' && seg.translation.length >= MAX_SEGMENT_CHARS && SENTENCE_END.test(seg.translation)) {
      this.finalize(seg);
    }
    return seg;
  }

  /** Closes the open segment of a connection (turn complete or connection closed). */
  end(speaker, connId) {
    const seg = this.open.get(`${speaker}:${connId}`);
    if (seg) this.finalize(seg);
  }

  /** Closes segments that stopped receiving text. Call periodically. */
  sweep() {
    const now = this.now();
    for (const seg of [...this.open.values()]) {
      if (now - seg.updatedAt > IDLE_SPLIT_MS) this.finalize(seg);
    }
  }

  finalize(seg) {
    for (const [key, open] of this.open) if (open === seg) this.open.delete(key);
    seg.final = true;
    seg.interim = '';
    if (!seg.original.trim() && !seg.translation.trim()) {
      this.segments.splice(this.segments.indexOf(seg), 1);
      this.onChange(seg, true);
      return;
    }
    this.onChange(seg);
  }

  clear() {
    this.segments = [];
    this.open.clear();
  }

  /** Serializable snapshot, every segment closed. */
  toJSON() {
    return this.segments
      .filter((s) => s.original.trim() || s.translation.trim())
      .map((s) => ({ ...s, interim: '', final: true }));
  }

  load(segments) {
    if (!Array.isArray(segments)) return;
    this.segments = segments.filter(
      (s) => s && typeof s.id === 'string' && typeof s.original === 'string' && typeof s.translation === 'string',
    );
    this.open.clear();
  }

  toMarkdown(labels = {}, date = new Date()) {
    const out = [`# Trascrizione del ${date.toLocaleString('it-IT', { dateStyle: 'long', timeStyle: 'short' })}`, ''];
    for (const s of this.toJSON()) {
      const translation = s.translation.trim();
      const original = s.original.trim();
      const time = new Date(s.startedAt).toLocaleTimeString('it-IT');
      const langs = [s.srcLang, s.dstLang].filter(Boolean).join(' → ');
      out.push(`**${time} · ${labels[s.speaker] ?? s.speaker}**${langs ? ` (${langs})` : ''}`, '');
      out.push(translation || original, '');
      if (translation && original) out.push(`> ${original}`, '');
    }
    return out.join('\n');
  }
}
