// Pure timestamp helpers (shared by server and browser). All values are integer milliseconds.

export const PLAYBACK_RATES = Object.freeze([0.25, 0.5, 1, 1.25, 1.5, 2]);
export const TIMESTAMP_MODES = Object.freeze(['corrected', 'exact']);

/** rawVideoMs = Math.round(video.currentTime * 1000) — the only clock (spec §8.1). */
export function captureRawMs(currentTimeSeconds) {
  if (!Number.isFinite(currentTimeSeconds) || currentTimeSeconds < 0) return 0;
  return Math.round(currentTimeSeconds * 1000);
}

/**
 * Compute the stored timestamp of a tag.
 * corrected: videoMs = max(periodStart, max(0, raw - correctionMs)) — correction is in *video* time.
 * exact: videoMs = raw, correction 0.
 */
export function computeTimestamp({ rawVideoMs, timestampMode = 'corrected', correctionMs = 1000, periodStartMs = 0 }) {
  if (timestampMode === 'exact') {
    return { rawVideoMs, videoMs: rawVideoMs, correctionMs: 0, timestampMode: 'exact' };
  }
  const videoMs = Math.max(periodStartMs, Math.max(0, rawVideoMs - correctionMs));
  return { rawVideoMs, videoMs, correctionMs, timestampMode: 'corrected' };
}

export function nextPlaybackRate(current, step) {
  const idx = PLAYBACK_RATES.indexOf(current);
  const base = idx === -1 ? PLAYBACK_RATES.indexOf(1) : idx;
  const next = Math.min(PLAYBACK_RATES.length - 1, Math.max(0, base + step));
  return PLAYBACK_RATES[next];
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

/** Format ms as mm:ss, or hh:mm:ss when long (or forced); optional .mmm. Negative values get a sign. */
export function formatMs(ms, { millis = false, forceHours = false } = {}) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(Math.round(ms));
  const totalSeconds = Math.floor(abs / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const frac = millis ? `.${pad(abs % 1000, 3)}` : '';
  if (h > 0 || forceHours) return `${sign}${h}:${pad(m)}:${pad(s)}${frac}`;
  return `${sign}${pad(m)}:${pad(s)}${frac}`;
}

/** Parse "hh:mm:ss(.mmm)", "mm:ss(.mmm)" or "ss(.mmm)" into integer ms. Returns null when invalid. */
export function parseTime(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  const m = t.match(/^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!m) return null;
  let hours = 0;
  let minutes = 0;
  if (m[1] !== undefined && m[2] !== undefined) {
    hours = Number(m[1]);
    minutes = Number(m[2]);
  } else if (m[1] !== undefined) {
    minutes = Number(m[1]);
  }
  const seconds = Number(m[3]);
  if (seconds > 59 || (m[2] !== undefined && minutes > 59)) return null;
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

/** Format a duration in ms as "m:ss" minutes (e.g. for exposure tables). */
export function formatDuration(ms) {
  if (ms === null || ms === undefined) return 'N/A';
  return formatMs(ms);
}
