import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ANALYSIS_BYTES_PER_SECOND, ANALYSIS_MAX_PCM_BYTES, ANALYSIS_MAX_SECONDS, ANALYSIS_SAMPLE_RATE } from './audioAnalysisLimits';

const exec = promisify(execFile);
const pixels = 80 * 45;
const fps = 12;

// Compare local tiles as well as the whole image so a small moving object can
// survive a slow camera move. These are review hints, never sound triggers.
export function motionPeaks(gray: Buffer) {
  const scores: number[] = [];
  for (let pos = pixels; pos + pixels <= gray.length; pos += pixels) {
    const tiles = new Float64Array(40);
    let total = 0;
    for (let i = 0; i < pixels; i++) {
      const change = Math.abs(gray[pos + i] - gray[pos - pixels + i]);
      tiles[Math.floor(i / 720) * 8 + Math.floor(i % 80 / 10)] += change;
      total += change;
    }
    scores.push(total / pixels + Math.max(...tiles) / 180);
  }
  const median = [...scores].sort((a, b) => a - b)[Math.floor(scores.length / 2)] ?? 0;
  const selected: number[] = [];
  for (const { value, time } of scores.map((value, index) => ({ value, time: (index + 1) / fps }))
    .sort((a, b) => b.value - a.value)) {
    if (selected.length >= 8 || value < Math.max(4, median * 1.35)) break;
    if (!selected.some(other => Math.abs(time - other) < .55)) selected.push(Number(time.toFixed(3)));
  }
  return selected;
}

export async function scanProductionMotion(ffmpeg: string, file: string, duration: number, signal: AbortSignal) {
  if (duration > 120) return [];
  const { stdout } = await exec(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', file,
    '-an', '-sn', '-t', String(duration), '-vf', `fps=${fps},scale=80:45:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'],
  { encoding: 'buffer', signal, windowsHide: true, timeout: 15000, maxBuffer: 6 * 1024 * 1024 });
  return motionPeaks(stdout);
}

export async function readProductionAudio(ffmpeg: string, file: string, signal: AbortSignal, start: number, length: number) {
  if (!(start >= 0 && Number.isFinite(start) && length > 0)) return;
  const { stdout } = await exec(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-ss', String(start),
    '-i', file, '-map', '0:a:0', '-vn', '-t', String(Math.min(length, ANALYSIS_MAX_SECONDS)), '-ac', '1', '-ar', String(ANALYSIS_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
  { encoding: 'buffer', signal, windowsHide: true, timeout: 90_000, maxBuffer: ANALYSIS_MAX_PCM_BYTES });
  if (stdout.length < 1600) return;
  let offset = 0;
  while (offset + 1 < stdout.length && Math.abs(stdout.readInt16LE(offset)) < 32) offset += 2;
  if (offset >= stdout.length) return;
  return productionWav(stdout);
}

export function productionWav(stdout: Buffer) {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(stdout.length + 36, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(ANALYSIS_SAMPLE_RATE, 24); header.writeUInt32LE(ANALYSIS_BYTES_PER_SECOND, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(stdout.length, 40);
  return Buffer.concat([header, stdout]);
}

// Sample by source PTS. Seeking to a half-step and then using fps applies
// another half-step and can incorrectly label a later frame as an earlier one.
export async function readProductionFrames(ffmpeg: string, file: string, signal: AbortSignal, count: number,
  range: { start: number; end: number }) {
  const { start, end } = range;
  const length = end - start;
  const step = Math.max(.001, (length - Math.min(.08, length / count)) / Math.max(1, count - 1));
  const filter = `trim=end=${length},select='gte(t,selected_n*${step})',scale=768:768:force_original_aspect_ratio=decrease,showinfo`;
  const { stdout, stderr } = await exec(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'info', '-protocol_whitelist', 'file,pipe',
    '-ss', String(start), '-i', file, '-an', '-sn', '-vf', filter, '-fps_mode', 'vfr', '-frames:v', String(count),
    '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'],
  { encoding: 'buffer', signal, windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  const times = [...stderr.toString().matchAll(/\bn:\s*\d+\s+pts:.*?\bpts_time:([\d.e+-]+)/g)].map(m => Number(m[1]));
  const frames = [];
  const marker = Buffer.from([0xff, 0xd9]);
  for (let offset = 0; offset < stdout.length;) {
    const stop = stdout.indexOf(marker, offset);
    const pts = times[frames.length];
    if (stop < 0 || !Number.isFinite(pts)) throw Object.assign(new Error('画面时间戳不完整。'), { status: 422 });
    frames.push({ timestamp: Number((start + pts).toFixed(3)), base64: stdout.toString('base64', offset, stop + 2) });
    offset = stop + 2;
  }
  return frames;
}
