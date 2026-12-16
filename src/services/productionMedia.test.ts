import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import { validateAnalysisWav } from './musicAnalysisServer';
import { motionPeaks, readProductionAudio, readProductionFrames } from './productionMedia';
import { createVideoProductionPlan, reviewWindows, sampleProductionPicture } from './videoProductionPlanner';

test('FFmpeg samples actual first and last frames, short clips, silence and source offsets', async t => {
  assert.ok(ffmpeg);
  const directory = await mkdtemp(join(tmpdir(), 'production-media-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'clip.mp4');
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-af', 'adelay=1000:all=1', '-c:v', 'libx264', '-c:a', 'aac', file]);
  const signal = new AbortController().signal;
  const frames = await readProductionFrames(ffmpeg, file, signal, 8, { start: 0, end: 2 });
  assert.equal(frames.length, 8);
  assert.equal(frames[0].timestamp, 0);
  assert.ok(frames[7].timestamp >= 1.9 && frames[7].timestamp < 2);
  assert.ok(frames.every(f => f.base64.startsWith('/9j/')));
  const detail = await readProductionFrames(ffmpeg, file, signal, 8, { start: 1.2, end: 1.45 });
  assert.ok(detail.length >= 6 && detail.every(f => f.timestamp >= 1.2 && f.timestamp < 1.45));
  assert.equal(await readProductionAudio(ffmpeg, file, signal, 0, .8), undefined);
  const wav = await readProductionAudio(ffmpeg, file, signal, 1.2, .4);
  assert.ok(wav); validateAnalysisWav(wav);
  assert.equal(wav.length, 44 + 12800);
});

test('production audio retains a late sound after silence and caps the read at 20 minutes from the in-point', async t => {
  assert.ok(ffmpeg);
  const directory = await mkdtemp(join(tmpdir(), 'production-audio-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'late.flac');
  await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=16000',
    '-af', 'adelay=1201000:all=1', file]);
  const audio = await readProductionAudio(ffmpeg, file, new AbortController().signal, 2, 1202);
  assert.ok(audio);
  validateAnalysisWav(audio);
  assert.equal((audio.length - 44) / 32000, 1200);
  assert.ok(audio.subarray(-32000).some(byte => byte !== 0));
});

test('motion hints find a brief change and do not duplicate model windows', () => {
  const gray = Buffer.alloc(80 * 45 * 24);
  assert.deepEqual(motionPeaks(gray), []);
  gray.fill(180, 80 * 45 * 12, 80 * 45 * 13);
  assert.deepEqual(motionPeaks(gray), [1]);
  const windows = reviewWindows(6, [{ start: .6, end: 1 }, { start: .9, end: 1.3 }], [1, 3, 4, 5]);
  assert.deepEqual(windows[0], { start: .6, end: 1.3 });
  assert.equal(windows.length, 3);
});

test('overview hears the source once, focuses on missed motion and deduplicates evidence', async () => {
  const wav = Buffer.alloc(32044);
  const picture = await sampleProductionPicture({ duration: 4, signal: new AbortController().signal,
    motion: async () => [2], originalAudio: async () => wav,
    frames: async (_, range) => (range ? [1.8, 2, 2.1] : [0, 2, 3.9]).map(timestamp => ({ timestamp, base64: 'frame' })),
    generate: async request => {
      assert.equal(request.audioWav, wav);
      assert.match(JSON.stringify(request.contents), /0–1.000/);
      return { text: JSON.stringify({ direction: '石门', focusRanges: [] }), modelVersion: 'fixture' };
    } }, '', '');
  assert.deepEqual(picture.frames.map(frame => frame.timestamp), [0, 1.8, 2, 2.1, 3.9]);
});

test('timed-out assembly reuses observations without resending media or reading muted audio', async () => {
  let calls = 0, audioReads = 0;
  const plan = await createVideoProductionPlan({ duration: 4, preset: 'gift', requirements: '', signal: new AbortController().signal,
    scope: { soundEffects: true, music: false, voiceOver: false, originalAudio: false },
    frames: async () => [{ timestamp: 1, base64: 'frame' }], originalAudio: async () => { audioReads++; return undefined; },
    generate: async request => {
      calls++;
      if (calls === 1) return { text: '{"direction":"空镜","focusRanges":[]}', modelVersion: 'fixture' };
      if (calls === 2) return { text: '石门静止没有变化', modelVersion: 'fixture' };
      if (calls === 3) throw Object.assign(new Error('timeout'), { status: 504 });
      assert.equal(typeof request.contents, 'string');
      assert.match(String(request.contents), /石门静止没有变化/);
      return { text: JSON.stringify({ soundDirection: '安静', timingBasis: '画面', phases: [{ start: 0, end: 4, focus: '空镜' }],
        events: [{ eventId: 'room', picture: '石门静止', evidenceTimes: [1.01, 1, 2.55], layers: [
          { layerId: 'air', role: '环境', trackType: 'sfx', priority: 'support', attack: 0, hit: null, actionEnd: 4, tailEnd: 4, requirement: '轻风', exclude: [] },
        ] }] }), modelVersion: 'fixture' };
    } });
  assert.equal(audioReads, 0);
  assert.equal(calls, 4);
  assert.deepEqual(plan.events[0].evidenceTimes, [1]);
  assert.match(plan.events[0].timingUncertainty!, /实测帧/);
});
