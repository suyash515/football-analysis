// Native <video> controller with custom controls. video.currentTime is the only clock (spec §3.3).
import { PLAYBACK_RATES, captureRawMs, formatMs, nextPlaybackRate } from '/domain/time.js';

export class Player {
  constructor(video, { onTime, onSeeked, onRate, onPlayState, onError }) {
    this.video = video;
    this.rate = 1;
    this.metadataReady = false;
    this.pendingSeekMs = null;
    this.handlers = { onTime, onSeeked, onRate, onPlayState, onError };
    video.addEventListener('loadedmetadata', () => {
      this.metadataReady = true;
      video.playbackRate = this.rate;
      if (this.pendingSeekMs !== null) {
        const t = this.pendingSeekMs;
        this.pendingSeekMs = null;
        this.seekMs(t);
      }
      onTime?.();
    });
    video.addEventListener('timeupdate', () => onTime?.());
    video.addEventListener('seeked', () => {
      video.playbackRate = this.rate; // preserve selected speed after seeking
      onSeeked?.();
      onTime?.();
    });
    video.addEventListener('play', () => onPlayState?.(true));
    video.addEventListener('pause', () => onPlayState?.(false));
    video.addEventListener('ratechange', () => {
      if (video.playbackRate !== this.rate) video.playbackRate = this.rate;
    });
    video.addEventListener('error', () => onError?.(video.error));
  }

  load(src, startMs = 0) {
    this.metadataReady = false;
    this.pendingSeekMs = startMs;
    this.video.src = src;
    this.video.load();
  }

  get paused() {
    return this.video.paused;
  }

  get currentMs() {
    return captureRawMs(this.video.currentTime);
  }

  get durationMs() {
    return Number.isFinite(this.video.duration) ? Math.round(this.video.duration * 1000) : null;
  }

  toggle() {
    if (this.video.paused) this.play();
    else this.pause();
  }

  play() {
    if (!this.metadataReady) return;
    this.video.play().catch(() => {});
  }

  pause() {
    if (!this.video.paused) this.video.pause();
  }

  /** Seek to an absolute video time (waits for metadata). */
  seekMs(ms) {
    if (!this.metadataReady) {
      this.pendingSeekMs = ms;
      return;
    }
    const max = this.durationMs ?? Infinity;
    const target = Math.max(0, Math.min(ms, max));
    this.video.currentTime = target / 1000;
  }

  seekBy(deltaMs) {
    this.seekMs(this.currentMs + deltaMs);
  }

  setRate(rate) {
    if (!PLAYBACK_RATES.includes(rate)) return;
    this.rate = rate;
    this.video.playbackRate = rate;
    this.handlers.onRate?.(rate);
  }

  stepRate(step) {
    this.setRate(nextPlaybackRate(this.rate, step));
  }

  static format(ms) {
    return formatMs(ms);
  }
}
