/** 起播时按 Web Audio 时钟衔接前缀块。浏览器不允许播放时回退到整段 WAV。 */
export class OpeningStream {
  private first = 0;
  private end = 0;
  private pending = 0;
  private paused = false;
  private closed = false;
  private drained?: () => void;

  static create(speed: number, onStart: () => void) {
    if (typeof AudioContext === "undefined") return;
    try {
      const context = new AudioContext();
      if (context.state === "suspended") void context.resume().catch(() => {});
      return new OpeningStream(context, speed, onStart);
    } catch {
      return;
    }
  }

  private constructor(
    private context: AudioContext,
    private speed: number,
    private onStart: () => void,
  ) {}

  get started() { return this.end > 0; }

  get position() {
    return (this.context.currentTime - this.first) / (this.end - this.first);
  }

  push = (pcm: Float32Array, rate: number) => {
    if (this.closed) return;
    if (!this.started && (this.paused || this.context.state !== "running")) {
      this.close();
      return;
    }
    const first = !this.started;
    const buffer = this.context.createBuffer(1, pcm.length, rate);
    buffer.getChannelData(0).set(pcm);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = Math.min(2, Math.max(0.5, this.speed || 1));
    source.connect(this.context.destination);
    const at = Math.max(this.end, this.context.currentTime + (first ? 0.12 : 0.01));
    if (first) this.first = at;
    this.end = at + buffer.duration / source.playbackRate.value;
    this.pending++;
    source.onended = () => {
      this.pending--;
      this.checkEnd();
    };
    source.start(at);
    if (first) this.onStart();
  };

  finish(callback: () => void) {
    this.drained = callback;
    this.checkEnd();
  }

  private checkEnd() {
    if (!this.closed && !this.paused && !this.pending) this.drained?.();
  }

  pause() {
    this.paused = true;
    if (!this.closed) void this.context.suspend().catch(() => {});
  }

  resume() {
    this.paused = false;
    if (!this.closed) void this.context.resume().catch(() => {});
    this.checkEnd();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.drained = undefined;
    void this.context.close().catch(() => {});
  }
}
