// Real media fixtures generated with FFmpeg on first use (kept out of git).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'generated');

/** Generate small real media fixtures with FFmpeg (once). */
export function ensureFixtures() {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const mp4 = path.join(FIXTURE_DIR, 'sample.mp4');
  if (!fs.existsSync(mp4)) {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-movflags', '+faststart', mp4]);
  }
  const mkv = path.join(FIXTURE_DIR, 'sample.mkv');
  if (!fs.existsSync(mkv)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', mp4, '-c', 'copy', mkv]);
  const long = path.join(FIXTURE_DIR, 'long.mp4');
  if (!fs.existsSync(long)) {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=900:size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=900', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '25', '-b:v', '150k', '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart', long]);
  }
  const hevc = path.join(FIXTURE_DIR, 'hevc.mp4');
  if (!fs.existsSync(hevc)) {
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=25', '-c:v', 'libx265', '-preset', 'ultrafast', hevc], { stdio: 'ignore' });
    } catch {
      /* hevc encoder unavailable: test will skip */
    }
  }
  return { mp4, mkv, long, hevc: fs.existsSync(hevc) ? hevc : null };
}

