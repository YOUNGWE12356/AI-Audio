import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import { originalMix, type Clip } from './studioMix';
import { effectName, exportEffectName, exportRows, stemLevel, uniqueNames, type ExportRequest } from './studioExport';
import { editedStem, measureStem, nameStudioEffects, stemGain, validExport } from './studioExportServer';
import { cutClip, fullCut, validCut } from './studioExport';

test('editor crops individual clips using source time, preserves full loops, and rejects invalid cuts', () => {
  const clip = { audioUrl: '/uploads/a.wav', trackType: 'sfx' as const, startTime: 1, duration: 2, sourceOffset: .25, speed: 1.25,
    fadeIn: 0, fadeOut: 0, trackPan: 0, volume: .4 };
  const cut = { start: .4, end: 1.4, fadeIn: .15, fadeOut: .25 };
  assert.ok(validCut(clip, cut));
  assert.ok(!validCut(clip, { ...cut, end: 3 }));
  assert.ok(!validCut(clip, { ...cut, fadeOut: -1 }));
  const edited = cutClip(clip, cut);
  assert.equal(edited.sourceOffset, .75);
  assert.equal(edited.fadeOut, .25);
  assert.ok(Math.abs(edited.duration - 1) < 1e-6);
  const loop = { ...clip, loop: true };
  assert.equal(fullCut(loop).end, 56);
  assert.equal(cutClip(loop, fullCut(loop)), loop);
  assert.equal(cutClip(loop, cut).sourceOffset, .4);
  assert.equal(cutClip(loop, cut).loop, false);
});

test('editor faders preserve timing and work after loudness normalization without bypassing peak protection', () => {
  const clip = { audioUrl: '/uploads/a.wav', trackType: 'sfx' as const, startTime: 1, duration: 2, sourceOffset: .25, speed: 1.25,
    fadeIn: 0, fadeOut: 0, trackPan: 0, volume: .4 };
  const cut = { start: .4, end: 1.4, fadeIn: .15, fadeOut: .25, gainDb: -6 };
  const request: ExportRequest = { category: 'CG', duration: 4, version: 4, groups: [{ kind: 'effect', clips: [clip], cuts: [cut], stem: true, singles: [] }] };
  assert.ok(validExport(request));
  const { clips: [result] } = editedStem(request.groups[0], 4);
  assert.equal(result.startTime, 1.4);
  assert.equal(result.sourceOffset, .75);
  assert.ok(Math.abs(result.volume - .4 * 10 ** (-6 / 20)) < 1e-6);
  assert.equal(clip.volume, .4);
  for (const gainDb of [-61, 6.1, NaN, Infinity]) {
    request.groups[0].cuts = [{ ...cut, gainDb }];
    assert.equal(validExport(request), false);
  }
  request.groups[0].cuts = [];
  assert.equal(validExport(request), false);
  const measured = { lufs: -25, peak: -10, momentary: -15 };
  assert.equal(stemGain(measured, -20, false, undefined, -6), -1);
  assert.equal(stemGain(measured, -20, false, undefined, 6), 8.2);
  assert.ok(stemGain(measured, -20, true, undefined, 6) <= 1.91);
});

test('a music clip has only one role, and export respects solo, trims and pan', () => {
  const mix = originalMix('test.mp4', 8, true);
  const score: Clip = { ...mix.clips[0], id: 'a', type: 'bgm', trackId: 'bgm', name: '音乐', exportRole: 'score', start: 1,
    sourceOffset: .2, speed: .9, fadeOut: .3, duration: 2 };
  mix.clips.push(score, { ...score, id: 'b', name: '循环音乐', exportRole: undefined, start: 0 }, { ...score, id: 'c', muted: true });
  Object.assign(mix.tracks.find(t => t.id === 'bgm')!, { solo: true, pan: .35 });
  const rows = exportRows(mix, '游戏');
  assert.deepEqual(rows.map(row => row.kind), ['background', 'score']);
  assert.deepEqual(rows[1].render, { audioUrl: '/uploads/test.mp4', trackPan: .35, trackType: 'bgm', duration: 2,
    sourceOffset: .2, speed: .9, fadeOut: .3, fadeIn: undefined, startTime: 1, volume: .8 });
});

test('defaults follow category, overrides use the factory, no invented film stem target', () => {
  assert.deepEqual((['score', 'background', 'effect', 'ambience', 'dubbing'] as const).map(k => stemLevel('游戏', k)), [-21.5,-21.5,-25,-35,-16.5]);
  assert.deepEqual((['background','effect','ambience'] as const).map(k => stemLevel('活动', k)), [-24,-19,-30]);
  assert.equal(stemLevel('礼物','effect'), -16);
  assert.equal(stemLevel('礼物','score'), -17);
  assert.equal(stemLevel('CG','effect'), null);
  assert.equal(stemLevel('影视','score','游戏配乐'), -21.5);
  assert.equal(stemLevel('游戏','original'), null);
});

test('studio downloads use engineering names and accept old preview payloads without exporting UCS codes', () => {
  assert.equal(effectName('sfx_UI_confirm button.WAV'), 'Sfx_Ui_Confirm_Button.wav');
  assert.equal(effectName('Sfx_Wind_Gust'), 'Sfx_Wind_Gust.wav');
  for (const invalid of ['../Sfx_Ui_Click', 'Sfx_../x', 'Sfx_UIMisc_Click', 'Sfx_Unknown', 'Sfx_Foo.wav.wav', 'UIClick_Confirm Button.wav']) {
    assert.equal(effectName(invalid), null);
  }
  assert.equal(exportEffectName('UIMisc_Tokyo Completion Confirmation Glass Ding.wav'), 'Sfx_Ui_Tokyo_Completion_Confirmation_Glass_Ding.wav');
  assert.equal(exportEffectName('FOLYFeet_Running.wav'), 'Sfx_Footstep_Running.wav');
});

test('only collisions are numbered, including across groups, respecting existing numbers and stems', () => {
  const name = 'Sfx_Ui_Confirm.wav', mix = 'Sfx_Game_Mix_V1.wav';
  assert.deepEqual(uniqueNames([name, name, 'Sfx_Ui_Confirm_02.wav', mix, 'Sfx_Map_Wind.wav'], [mix]),
    ['Sfx_Ui_Confirm_01.wav', 'Sfx_Ui_Confirm_03.wav', 'Sfx_Ui_Confirm_02.wav', 'Sfx_Game_Mix_V1_01.wav', 'Sfx_Map_Wind.wav']);
});

test('automatic naming keeps scene context and repairs only invalid returns by ID', async () => {
  const items = [{ id: 'tokyo', originalName: '完成提示', path: '游戏 / 东京任务完成 / Glass Ding' },
    { id: 'steps', originalName: '角色跑步', path: '游戏 / 卡通人物 / Running Footsteps' }];
  let calls = 0;
  const names = await nameStudioEffects(items, async request => {
    const prompt = String(request.contents);
    if (++calls === 1) {
      assert.match(prompt, /东京任务完成/);
      return { modelVersion: 'mock', text: JSON.stringify({ items: [{ id: 'steps', fileName: 'Sfx_Footstep_Run' },
        { id: 'tokyo', fileName: 'UIMisc_Tokyo Completion Confirmation Glass Ding.wav' }] }) };
    }
    assert.doesNotMatch(prompt, /Running Footsteps/);
    return { modelVersion: 'mock', text: JSON.stringify({ items: [{ id: 'tokyo', fileName: 'Sfx_Ui_Tokyo_Complete_01' }] }) };
  });
  assert.equal(calls, 2);
  assert.deepEqual(names, [{ id: 'steps', fileName: 'Sfx_Footstep_Run.wav' }, { id: 'tokyo', fileName: 'Sfx_Ui_Tokyo_Complete.wav' }]);
});

test('reject invalid clip, destination, preset and private media references', () => {
  const data: ExportRequest = { category: '游戏', duration: 8, version: 1, groups: [{ kind: 'effect', stem: false,
    clips: [{ audioUrl: '/uploads/s.wav', trackType: 'sfx', startTime: 2, sourceOffset: 0, speed: 1, fadeIn: 0, fadeOut: .02, trackPan: 0, volume: .45, duration: .3 }],
    singles: [{ index: 0, name: 'Sfx_Ui_Confirm.wav' }] }] };
  assert.ok(validExport(data));
  const group = data.groups[0];
  for (const change of [{ kind: 'score' }, { preset: 'fake' }, { singles: [{ index: -1, name: 'UIClick_Confirm.wav' }] },
    { clips: [{ ...group.clips[0], audioUrl: '/uploads/../other.wav' }] }, { singles: [{ index: 0, name: '../x.wav' }] }]) {
    assert.equal(validExport({ ...data, groups: [Object.assign({}, group, change)] }), false);
  }
});

test('real short effects preserve group gain, gift transients and true peaks are protected', async () => {
  assert.ok(ffmpeg);
  const dir = await mkdtemp(join(tmpdir(), 'studio-meter-'));
  const file = join(dir, 'short.wav');
  try {
    await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=400:duration=0.2:sample_rate=48000', '-ac', '2', '-c:a', 'pcm_s24le', file]);
    const measured = await measureStem(ffmpeg, file, new AbortController().signal);
    assert.equal(measured.lufs, null);
    assert.equal(stemGain(measured, -16, true, -4), -4);
    assert.ok(stemGain(measured, -16, true, 40) + measured.peak <= -1.79);
    assert.ok(stemGain({ lufs: -25, peak: -10, momentary: -14 }, -16, true) < 1);
    await promisify(execFile)(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', file]);
    const silent = await measureStem(ffmpeg, file, new AbortController().signal);
    assert.equal(silent.peak, -Infinity);
    assert.equal(stemGain(silent, null, false), 0);
  } finally { await unlink(file).catch(() => undefined); await rmdir(dir); }
});
