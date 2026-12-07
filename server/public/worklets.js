// Runs on the audio thread.

// Passes mic samples to the main thread.
class CaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('capture', CaptureProcessor);

// Plays incoming chunks with a small jitter buffer.
// Waits for ~80 ms before starting, re-buffers after a gap, catches up in pauses when >400 ms behind, drops audio only past +0.9 s.
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options?.processorOptions || {};   // phones over the internet need a deeper buffer than the desk
    this.queue = [];
    this.offset = 0;
    this.buffered = 0;
    this.playing = false;
    this.target = Math.round(sampleRate * (o.target ?? 0.08));
    this.max = Math.round(sampleRate * (o.max ?? 0.4));
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d === 'flush') { this.queue = []; this.offset = 0; this.buffered = 0; this.playing = false; return; }
      this.queue.push(d);
      this.buffered += d.length;
      // Behind (a network hiccup, or live talk): catch up in the pauses between words, so no words are cut;
      // only if still far behind (max + 0.9 s) drop the oldest audio outright.
      if (this.buffered > this.max) {
        for (let i = this.queue.length - 2; i >= 1 && this.buffered > this.max; i--) {   // never the one playing or the newest
          const q = this.queue[i]; let s = 0; for (let j = 0; j < q.length; j++) s += q[j] * q[j];
          if (Math.sqrt(s / Math.max(1, q.length)) < 0.015) { this.queue.splice(i, 1); this.buffered -= q.length; }
        }
      }
      while (this.buffered > this.max + sampleRate * 0.9 && this.queue.length > 1) {
        const q = this.queue.shift();
        this.buffered -= q.length - this.offset;
        this.offset = 0;
      }
    };
  }
  process(inputs, outputs) {
    const outs = outputs[0];
    const out = outs[0];
    let i = 0;
    if (!this.playing && this.buffered >= this.target) this.playing = true;
    if (this.playing) {
      while (i < out.length && this.queue.length) {
        const q = this.queue[0];
        const n = Math.min(out.length - i, q.length - this.offset);
        out.set(q.subarray(this.offset, this.offset + n), i);
        i += n; this.offset += n; this.buffered -= n;
        if (this.offset >= q.length) { this.queue.shift(); this.offset = 0; }
      }
      if (i < out.length) this.playing = false;
    }
    for (; i < out.length; i++) out[i] = 0;
    for (let c = 1; c < outs.length; c++) outs[c].set(out);
    return true;
  }
}
registerProcessor('playback', PlaybackProcessor);
