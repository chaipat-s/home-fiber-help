// Mic to 16 kHz PCM16 for Gemini Live: linear resample from the context rate, 100 ms chunks.
class LiveMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.buf = new Int16Array(1600);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    let p = this.pos;
    while (p < ch.length - 1) {
      const i = Math.floor(p), f = p - i;
      const v = ch[i] * (1 - f) + ch[i + 1] * f;
      this.buf[this.n++] = Math.max(-1, Math.min(1, v)) * 0x7fff;
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Int16Array(1600);
        this.n = 0;
      }
      p += this.step;
    }
    this.pos = p - (ch.length - 1);
    return true;
  }
}
registerProcessor("live-mic", LiveMic);
