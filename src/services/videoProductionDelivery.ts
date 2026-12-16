import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProductionDelivery, ProductionMeasurement } from './videoProductionWorkflow';

const exec = promisify(execFile);
const numeric = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : null;

export function studioEffectFilter(clip: { trackType?: string; sourceGainDb?: number; loop?: boolean }) {
  const db = clip?.sourceGainDb ?? 0;
  if (clip?.trackType !== 'sfx' || clip.loop || !Number.isFinite(db) || db <= 0) return '';
  // Compensate limiter look-ahead so a hit stays on its original frame, even on a short clip.
  return `,volume=${Math.min(24, db).toFixed(2)}dB,alimiter=limit=0.88:level=0:latency=1`;
}

export async function renderProductionDelivery(options: {
  ffmpeg: string; directory: string; mixedPath: string; videoPath: string;
  targetLufs: number; duration: number; signal: AbortSignal;
}): Promise<ProductionDelivery> {
  const { ffmpeg, directory, mixedPath, videoPath, targetLufs, signal } = options;
  const token = randomUUID();
  const normalized = path.join(directory, `production-normalized-${token}.wav`);
  const audioName = `production-${token}.mp3`;
  const videoName = `production-${token}.mp4`;
  const audioPath = path.join(directory, audioName);
  const outputPath = path.join(directory, videoName);
  const expected = options.duration.toFixed(3);
  const run = async (args: string[]) => (await exec(ffmpeg, ['-nostdin', '-hide_banner', '-nostats',
    ...args.flatMap(arg => arg === '-i' ? ['-protocol_whitelist', 'file,pipe', arg] : [arg])],
  { signal, windowsHide: true, timeout: 240_000, maxBuffer: 4 * 1024 * 1024 })).stderr;
  const base = `loudnorm=I=${targetLufs}:TP=-1.8:LRA=11`;
  const analyze = async (filePath: string) => {
    const log = await run(['-i', filePath, '-vn', '-map', '0:a:0', '-af', `${base}:print_format=json`, '-f', 'null', '-']);
    const json = log.match(/\{\s*"input_i"[\s\S]+?\}/)?.[0];
    if (!json) throw new Error('无法读取完整成品的响度测量。');
    return { log, values: JSON.parse(json) };
  };
  const measure = async (filePath: string): Promise<ProductionMeasurement> => {
    const { log, values } = await analyze(filePath);
    const time = log.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
    const stream = log.split(/\r?\n/).find(line => /Stream #0:\d+.*Audio:/.test(line)) || '';
    return { lufs: numeric(values.input_i), truePeak: numeric(values.input_tp),
      duration: time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0,
      sampleRate: Number(stream.match(/(\d+) Hz/)?.[1] || 0),
      channels: stream.includes('stereo') ? 2 : stream.includes('mono') ? 1 : 0,
      bitrate: Number(stream.match(/(\d+) kb\/s/)?.[1] || 0),
    };
  };
  const verify = (audio: ProductionMeasurement, video: ProductionMeasurement) => {
    if (audio.lufs === null || video.lufs === null || audio.truePeak === null || video.truePeak === null
      || audio.sampleRate !== 48000 || video.sampleRate !== 48000 || audio.channels !== 2 || video.channels !== 2
      || audio.bitrate !== 128 || Math.abs(audio.duration - options.duration) > .15 || Math.abs(video.duration - options.duration) > .15) {
      throw Object.assign(new Error('编码后未通过格式、时长或有效信号检查。'), { status: 422 });
    }
  };
  let complete = false;
  try {
    const { values } = await analyze(mixedPath);
    if (['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'].some(key => numeric(values[key]) === null)) {
      throw Object.assign(new Error('完整混音没有足够的有效信号，无法统一响度。'), { status: 422 });
    }
    const filter = `${base}:measured_I=${values.input_i}:measured_TP=${values.input_tp}:measured_LRA=${values.input_lra}:measured_thresh=${values.input_thresh}:offset=${values.target_offset}:linear=true`;
    await run(['-i', mixedPath, '-af', filter, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', normalized]);
    await run(['-i', normalized, '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '48000', '-ac', '2', audioPath]);
    const mux = (codec: string[]) => run(['-y', '-i', videoPath, '-i', normalized, '-map', '0:v:0', '-map', '1:a:0', ...codec,
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-t', expected, '-movflags', '+faststart', outputPath]);
    try { await mux(['-c:v', 'copy']); }
    catch { signal.throwIfAborted(); await mux(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast']); }
    const [audio, video] = await Promise.all([measure(audioPath), measure(outputPath)]);
    verify(audio, video);
    complete = true;
    return { audioUrl: `/uploads/${audioName}`, videoUrl: `/uploads/${videoName}`, targetLufs, audio, video };
  } finally {
    await Promise.all([normalized, ...(complete ? [] : [audioPath, outputPath])].map(file => fs.unlink(file).catch(() => undefined)));
  }
}
