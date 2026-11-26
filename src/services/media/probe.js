// Media validation (spec §3.1 step 5): ffprobe when available, MP4 signature sniffing otherwise.
// Optional FFmpeg remux to a separate MP4 that preserves the video timeline (stream copy).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { ImportError } from './driveAdapter.js';

const BROWSER_VIDEO = new Set(['h264']);
const BROWSER_AUDIO = new Set(['aac', 'mp3']);

function run(cmd, args, { timeoutMs = 120000, maxOutput = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let out = '';
    let errOut = '';
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < maxOutput) out += d;
    });
    child.stderr.on('data', (d) => {
      if (errOut.length < 64 * 1024) errOut += d;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err: errOut });
    });
  });
}

let ffprobeAvailable = null;
export async function hasFfprobe(ffprobePath) {
  if (ffprobeAvailable !== null) return ffprobeAvailable;
  try {
    const r = await run(ffprobePath, ['-version'], { timeoutMs: 10000 });
    ffprobeAvailable = r.code === 0;
  } catch {
    ffprobeAvailable = false;
  }
  return ffprobeAvailable;
}

let ffmpegAvailable = null;
export async function hasFfmpeg(ffmpegPath) {
  if (ffmpegAvailable !== null) return ffmpegAvailable;
  try {
    const r = await run(ffmpegPath, ['-version'], { timeoutMs: 10000 });
    ffmpegAvailable = r.code === 0;
  } catch {
    ffmpegAvailable = false;
  }
  return ffmpegAvailable;
}

/** Read the first bytes to reject HTML/text masquerading as media. */
export function sniffLeadingBytes(buf) {
  const head = buf.subarray(0, 64).toString('latin1').trimStart().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('<head') || head.startsWith('{') || head.startsWith('<!--')) {
    return 'html';
  }
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return 'executable'; // MZ
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'executable'; // ELF
  if (buf.length >= 8 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
  return 'unknown';
}

/**
 * Probe a cached file. Returns { mimeType, durationMs|null, container, videoCodec, audioCodec, width, height, verified, needsRemux }.
 * Throws ImportError for unsupported content.
 */
export async function probeMedia(file, config) {
  if (await hasFfprobe(config.ffprobePath)) {
    const r = await run(config.ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
    if (r.code !== 0) throw new ImportError('INVALID_MEDIA', 'The file is not a readable video.');
    let info;
    try {
      info = JSON.parse(r.out);
    } catch {
      throw new ImportError('INVALID_MEDIA', 'Could not read media information.');
    }
    const v = (info.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
    const a = (info.streams || []).find((s) => s.codec_type === 'audio');
    if (!v) throw new ImportError('INVALID_MEDIA', 'No video stream found.');
    const formatName = String(info.format?.format_name || '');
    const isMp4 = /mp4|mov/.test(formatName);
    const durationSec = Number(info.format?.duration ?? v.duration);
    const videoOk = BROWSER_VIDEO.has(v.codec_name);
    const audioOk = !a || BROWSER_AUDIO.has(a.codec_name);
    if (!videoOk) {
      throw new ImportError('UNSUPPORTED_CODEC', `Video codec "${v.codec_name}" is not supported. Convert to MP4 (H.264/AAC) and upload it locally.`);
    }
    return {
      mimeType: 'video/mp4',
      durationMs: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : null,
      container: formatName,
      videoCodec: v.codec_name,
      audioCodec: a ? a.codec_name : null,
      width: v.width ?? null,
      height: v.height ?? null,
      verified: true,
      needsRemux: !isMp4 || !audioOk,
      audioNeedsTranscode: !audioOk,
    };
  }
  // Fallback without ffprobe: signature only.
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(64);
    await fh.read(buf, 0, 64, 0);
    if (sniffLeadingBytes(buf) !== 'mp4') {
      throw new ImportError('UNSUPPORTED_MEDIA', 'Only MP4 files can be validated without ffprobe. Install FFmpeg or upload an MP4.');
    }
  } finally {
    await fh.close();
  }
  return { mimeType: 'video/mp4', durationMs: null, container: 'mp4', videoCodec: null, audioCodec: null, width: null, height: null, verified: false, needsRemux: false };
}

/** Stream-copy remux to MP4 (audio transcoded to AAC only if required). Verifies duration is preserved. */
export async function remuxToMp4(input, output, probe, config) {
  if (!config.ffmpegRemux || !(await hasFfmpeg(config.ffmpegPath))) {
    throw new ImportError('UNSUPPORTED_CONTAINER', 'The container/audio is not browser-compatible and FFmpeg remux is unavailable. Convert to MP4 (H.264/AAC) and upload it.');
  }
  const args = ['-hide_banner', '-v', 'error', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy'];
  args.push(...(probe.audioNeedsTranscode ? ['-c:a', 'aac', '-b:a', '160k'] : ['-c:a', 'copy']));
  args.push('-copyts', '-movflags', '+faststart', '-f', 'mp4', output);
  const r = await run(config.ffmpegPath, args, { timeoutMs: 6 * 60 * 60 * 1000 });
  if (r.code !== 0) throw new ImportError('REMUX_FAILED', 'Could not convert the file to a browser-compatible MP4.');
  const after = await probeMedia(output, { ...config, ffmpegRemux: false });
  if (probe.durationMs && after.durationMs && Math.abs(after.durationMs - probe.durationMs) > 1000) {
    throw new ImportError('REMUX_FAILED', 'Remuxing would change the video duration; refusing to alter the timeline.');
  }
  return after;
}
