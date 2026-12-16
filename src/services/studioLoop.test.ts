import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { arrangeStudioMusic, isStudioLoop, studioLoopFilter, studioScoreFilter } from './studioLoop';
import { exportRange } from './studioExportServer';
import { audibleClips, originalMix, reviseMix } from './studioMix';
import type { VideoSoundLayer } from './videoProductionPlan';

const layer: VideoSoundLayer = { layerId: 'rain', role: '雨声', trackType: 'sfx', priority: 'support', exportRole: 'ambience',
  attack: 1, hit: null, actionEnd: 4, tailEnd: 4, requirement: '持续雨声', exclude: [] };
test('game and activity beds loop, individual actions, scores and other categories keep their timing', () => {
  for (const category of ['游戏', '活动']) {
    assert.ok(isStudioLoop(category, layer));
    assert.ok(isStudioLoop(category, { ...layer, trackType: 'bgm', exportRole: 'background' }));
    assert.ok(!isStudioLoop(category, { ...layer, trackType: 'bgm', exportRole: 'score' }));
    assert.ok(!isStudioLoop(category, { ...layer, exportRole: 'effect' }));
  }
  for (const category of ['影视', 'CG', '礼物']) assert.ok(!isStudioLoop(category, layer));
});

test('picture music is exactly the requested sample count for shorter and longer provider returns', () => {
  assert.ok(ffmpeg);
  for (const [seconds, duration] of [[33, 33.273991], [33.5, 33.273991], [3, 1.52]]) {
    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `sine=f=321.4:d=${seconds}:sample_rate=48000`,
      '-af', studioScoreFilter(seconds, duration), '-ac', '1', '-f', 's16le', 'pipe:1'], { maxBuffer: 4000000, windowsHide: true });
    assert.equal(pcm.length, Math.round(duration * 48000) * 2);
    assert.ok(pcm.subarray(-9600).some(Boolean));
  }
  assert.throws(() => studioScoreFilter(3, 33.273991));
});

test('long film music covers the entire timeline exactly once within generation limits', () => {
  const score: VideoSoundLayer = { ...layer, trackType: 'bgm', exportRole: 'score' };
  const plan = arrangeStudioMusic({ schemaVersion: 1, videoDuration: 1200.1, soundDirection: '连贯', timingBasis: '画面', phases: [],
    scope: { soundEffects: false, music: true, voiceOver: false, originalAudio: false },
    events: [{ eventId: 'a', picture: '场景', layers: [score, { ...score, layerId: 'theme2' }] }] }, '影视');
  const cues = plan.events.flatMap(e => e.layers);
  assert.equal(cues.length, 3);
  assert.equal(cues[0].attack, 0);
  assert.equal(cues.at(-1)?.tailEnd, 1200.1);
  assert.ok(cues.every((c, i) => c.tailEnd - c.attack <= 600 && (!i || c.attack === cues[i - 1].tailEnd)));
});

test('FFmpeg loop is 56 seconds with continuous sample boundaries for music and short ambient sources', () => {
  assert.ok(ffmpeg);
  for (const seconds of [60, 30, 10]) {
    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `sine=f=321.4:d=${seconds}:sample_rate=48000`,
      '-filter_complex', studioLoopFilter(0, seconds, seconds === 60), '-map', '[bed]', '-ac', '1', '-f', 's16le', 'pipe:1'],
      { maxBuffer: 6000000, windowsHide: true });
    assert.equal(pcm.length, 56 * 48000 * 2);
    assert.ok(Math.abs(pcm.readInt16LE(0) - pcm.readInt16LE(pcm.length - 2)) < 100);
    assert.ok(pcm.subarray(-4096).some(Boolean));
  }
  assert.throws(() => studioLoopFilter(0, .4, false));
});

test('loop preview respects short and long cue windows, export restores the complete seamless source', () => {
  for (const duration of [4, 123]) {
    const { mix } = reviseMix(originalMix('movie.mp4', duration, false), { mode: 'auto', message: '', edits: [], plan: {
      schemaVersion: 1, videoDuration: duration, soundDirection: '雨', timingBasis: '画面', phases: [],
      scope: { soundEffects: true, music: false, voiceOver: false, originalAudio: false },
      events: [{ eventId: 'rain', picture: '雨', layers: [{ ...layer, tailEnd: duration }] }],
    } }, '游戏', { requestId: 'run', note: '', status: 'completed', layers: [{ layerId: 'rain', status: 'completed', assets: [
      { id: 'asset', name: 'rain', loop: true, url: '/uploads/rain.wav', method: 'online_search', onset: 0, peak: 1, decayEnd: 56, duration: 56 }] }] });
    const clips = audibleClips(mix);
    assert.equal(clips[0].duration, duration - 1);
    const range = exportRange(clips, duration);
    assert.equal(range.duration, 56);
    assert.deepEqual(range.clips[0], { ...clips[0], duration: 56, startTime: 0, fadeIn: 0, fadeOut: 0, speed: 1 });
  }
});
