import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { museFlowBrief } from './museFlowKnowledge';
import { audibleClips, originalMix, reviseMix } from './studioMix';
import { isStudioCategory, studioCategories } from './studioCategories';
import { planProductionConversation } from './videoProductionConversation';
import { analyzeProductionSignal } from './videoProductionWorkflow';
import { studioEffectFilter } from './videoProductionDelivery';
import type { AiContentRequest } from './aiGateway';

test('quiet action effects receive bounded source gain independently of faders and clip tails', () => {
  const samples = Buffer.alloc(32000 * 3);
  for (let i = 0; i < 48000; i++) samples.writeInt16LE(i === 3500 ? 24000 : Math.round(180 * Math.sin(i / 8)), i * 2);
  const levels = analyzeProductionSignal(samples);
  assert.ok(levels.activeRmsDb < -45);
  const layer = { layerId: 'paws', priority: 'core' as const, trackType: 'sfx' as const, role: '爪步', attack: 1, hit: null,
    actionEnd: 2, tailEnd: 2.1, requirement: '跑动', exclude: [] };
  const { mix } = reviseMix(originalMix('a.mp4', 5, false), { mode: 'auto', message: '', edits: [], plan: {
    schemaVersion: 1, videoDuration: 5, scope: { music: false, soundEffects: true, voiceOver: false, originalAudio: false },
    soundDirection: '动作', timingBasis: '画面', phases: [], events: [{ eventId: 'run', picture: '跑', layers: [layer] }] } }, 'CG', {
    status: 'completed', requestId: 'r', note: '', layers: [{ layerId: 'paws', status: 'completed', assets: [
      { ...levels, method: 'online_search', id: 'a', url: '/uploads/a.wav', name: 'paw' }] }] });
  const [render] = audibleClips(mix);
  assert.equal(render.sourceGainDb, 24);
  assert.equal(render.volume, .68);
  assert.ok(render.startTime + render.duration <= 2.181);
  assert.match(studioEffectFilter(render), /volume=24.00dB,alimiter=.*latency=1/);
  for (const trackType of ['original', 'dubbing', 'bgm']) assert.equal(studioEffectFilter({ ...render, trackType }), '');
  assert.equal(studioEffectFilter({ ...render, loop: true }), '');
  assert.equal(studioEffectFilter({ ...render, sourceGainDb: NaN }), '');
  mix.clips[0].muted = true;
  assert.equal(audibleClips(mix).length, 0);
});

test('local knowledge updates on the next turn and isolates workflow data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-pack-'));
  const previous = process.env.MUSEFLOW_PACK_PATH;
  t.after(async () => {
    if (previous === undefined) delete process.env.MUSEFLOW_PACK_PATH;
    else process.env.MUSEFLOW_PACK_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'sample.zip');
  process.env.MUSEFLOW_PACK_PATH = file;
  const pack = async (method: string) => {
    const zip = new JSZip();
    for (const name of ['memory', 'benchmarks', 'mixing']) zip.file(`MuseFlow/数据/${name}.jsonl`, '');
    zip.file('MuseFlow/数据/rules.jsonl', JSON.stringify({workflow:'video-audio', when:'花朵展开', do:method}));
    zip.file('MuseFlow/skills/museflow-video-audio/SKILL.md', '# 礼物\n\n花瓣舒展时听感柔和。');
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
  };
  await pack('首版技法随花朵开放逐步展开');
  assert.match(await museFlowBrief('礼物', '花朵'), /花瓣舒展.*首版技法/);
  assert.doesNotMatch(await museFlowBrief('CG', '花朵'), /首版技法|花瓣舒展/);
  await pack('更新后的技法保留花朵开放时的柔和质感');
  assert.match(await museFlowBrief('礼物', '花朵'), /更新后的技法/);
  await writeFile(file, 'incomplete');
  assert.match(await museFlowBrief('礼物', '花朵'), /更新后的技法/);
});

test('all five categories reach overview and planning, and advice creates no job', async () => {
  assert.equal(isStudioCategory('other'), false);
  for (const category of studioCategories) {
    let calls = 0;
    const result = await planProductionConversation({ category, duration: 4, instruction: '分析画面', time: 0, history: [], clips: [],
      signal: new AbortController().signal, frames: async () => [{ timestamp: 1, base64: 'image' }], originalAudio: async () => Buffer.alloc(32044),
      generate: async request => {
        assert.ok(JSON.stringify(request.contents).includes(`本次类型为${category}`));
        if (!calls) assert.ok(request.audioWav);
        return { modelVersion: 'test', text: JSON.stringify(calls++ === 0 ? { direction: '花朵展开', focusRanges: [] }
          : { intent: 'advice', message: '花瓣在展开。', edits: [], events: [], mode: 'auto' }) };
      } });
    assert.equal(calls, 2);
    assert.equal(result.plan, undefined);
  }
});

const pop = { layerId: 'UI_Pop', priority: 'core', trackType: 'sfx', role: '气泡弹出', attack: '0', hit: .3,
  actionEnd: .6, tailEnd: .9, requirement: '清脆的弹出声', exclude: null, exportRole: 'effect' };

test('first game request reviews the full video in batches and only repairs the broken layer', async () => {
  const calls: AiContentRequest[] = [];
  const result = await planProductionConversation({ category: '游戏', duration: 15.04, instruction: '卡通游戏音效', time: 0, history: [], clips: [],
    signal: new AbortController().signal, frames: async count => Array.from({ length: count }, (_, i) => ({ timestamp: i * .6, base64: 'test-frame' })),
    generate: async request => {
      calls.push(request);
      const schema = request.config?.responseSchema;
      const value = !schema ? '气泡出现' : schema.properties.creation ? { direction: '卡通游戏', focusRanges: [], creation: 'effects' }
        : schema.properties.layers ? { layers: [] }
        : { events: [{ eventId: 'open', picture: '气泡出现', layers: [pop, { ...pop, layerId: 'bell', role: '铃声', hit: 9 }] }] };
      return { text: JSON.stringify(value), modelVersion: 'test' };
    } });
  assert.equal(calls.length, 5);
  assert.equal(calls.filter(c => !c.config?.responseSchema).length, 2);
  assert.deepEqual(calls[3].config?.responseSchema.properties.events.items.properties.layers.items.properties.trackType.enum, ['sfx']);
  assert.doesNotMatch(String(calls[4].contents), /test-frame|气泡弹出/);
  assert.match(String(calls[4].contents), /bell/);
  assert.equal(result.mode, 'auto');
  assert.match(result.message, /已跳过：铃声/);
  assert.deepEqual(result.plan?.events[0].layers, [{ ...pop, layerId: 'ui-pop', attack: 0, exclude: [] }]);
});

test('music and effects together respect the main hit and never derive music from an effect', async () => {
  const result = await planProductionConversation({ category: '礼物', duration: 4, instruction: '制作配乐和音效', time: 0, history: [], clips: [],
    signal: new AbortController().signal, frames: async () => [{ timestamp: .3, base64: 'frame' }],
    generate: async request => {
      const schema = request.config?.responseSchema;
      const value = !schema ? '气泡出现' : schema.properties.creation ? { direction: '礼物揭晓', focusRanges: [], creation: 'both' }
        : { events: [{ eventId: 'open', picture: '气泡出现', layers: [pop, { ...pop, layerId: 'music', role: '配乐', trackType: 'bgm',
          sourceLayerId: 'UI_Pop', requirement: '拨弦轻奏', exportRole: 'score', hit: null, tailEnd: 4 }] }] };
      return { text: JSON.stringify(value), modelVersion: 'test' };
    } });
  const music = result.plan!.events.flatMap(e => e.layers).find(l => l.trackType === 'bgm')!;
  assert.equal(result.plan!.events.flatMap(e => e.layers).length, 2);
  assert.equal(music.sourceLayerId, undefined);
  assert.match(music.requirement, /0\.30 秒 气泡弹出/);
  assert.equal(music.exportRole, 'score');
});

test('subsequent edits cannot implicitly opt out of search-first', async () => {
  for (const [instruction, expected] of [['重新制作气泡音效', 'auto'], ['只搜索气泡音效', 'search']]) {
    const result = await planProductionConversation({ category: '游戏', duration: 4, instruction, time: 0, history: [], priorDirection: '气泡弹出',
      clips: [{ id: 'bell', type: 'sfx', name: '气泡', start: 0, duration: 1, volume: 1, muted: false, selected: true }],
      signal: new AbortController().signal, frames: async () => [{ timestamp: .3, base64: 'frame' }],
      generate: async request => ({ modelVersion: 'test', text: JSON.stringify(request.config?.responseSchema.properties.direction
        ? { direction: '卡通游戏', focusRanges: [] }
        : { intent: 'execute', message: '更新气泡声', edits: [], events: [], remakes: [{ clipIds: ['bell'] }], mode: 'generate' }) }) });
    assert.equal(result.mode, expected);
    assert.equal(result.plan?.events[0].layers[0].targetClipId, 'bell');
  }
});

test('dense Japanese cues and the last line fit within picture boundaries without dropping a voice', () => {
  const duration = 33.273991;
  const layers = [28.25, 30.75].map((attack, i) => ({ layerId: `line-${i}`, trackType: 'dubbing' as const, priority: 'core' as const,
    role: '字幕配音', attack, actionEnd: i ? duration : 30.75, tailEnd: i ? duration : 30.75, hit: null, requirement: '日语', exclude: [] }));
  const { mix, issues } = reviseMix(originalMix('movie.mp4', duration, false), { mode: 'auto', message: '配音', edits: [], plan: {
    schemaVersion: 1, videoDuration: duration, scope: { music: false, soundEffects: false, voiceOver: true, originalAudio: false },
    timingBasis: '字幕', phases: [], soundDirection: '日语', events: [{ eventId: 'lines', picture: '字幕', layers }] } }, '游戏', {
    requestId: 'tts', note: '', status: 'completed', layers: layers.map(({ layerId }, i) => ({ layerId, status: 'completed', assets: [{
      id: layerId, name: layerId, url: `/uploads/${layerId}.wav`, duration: i ? 3.04 : 4, onset: 0, peak: 1, decayEnd: i ? 2.64 : 3.67, method: 'ai_generation' }] })) });
  assert.deepEqual(issues, []);
  assert.equal(mix.clips.length, 2);
  for (const [i, clip] of mix.clips.entries()) {
    assert.equal(clip.start, layers[i].attack);
    assert.ok(clip.start + clip.duration <= layers[i].tailEnd + 1e-6);
    assert.ok(clip.speed! <= 1.6);
  }
});

test('revising one layer preserves the original, prior mix and untouched layers', () => {
  const original = originalMix('movie.mp4', 6, true);
  original.clips.push({ ...original.clips[0], id: 'bell', trackId: 'sfx', type: 'sfx', name: '钟声', audioUrl: '/uploads/bell.wav' });
  const revised = reviseMix(original, { message: '钟声加重', mode: 'auto', edits: [{ clipId: 'bell', gainDb: 3, fadeOut: .6, trimStart: .15 }] }, 'CG');
  assert.equal(original.clips[1].sourceOffset, 0);
  assert.equal(revised.mix.clips[1].sourceOffset, .15);
  assert.equal(revised.mix.clips[1].fadeOut, .6);
  assert.ok(revised.mix.clips[1].volume > original.clips[1].volume);
  assert.deepEqual(audibleClips(revised.mix)[0], audibleClips(original)[0]);
  const solo = reviseMix(revised.mix, { message: '独听钟声', mode: 'auto', edits: [], trackEdits: [{trackId:'sfx', solo:true, pan:.25}] }, 'CG');
  assert.deepEqual(audibleClips(solo.mix).map(clip => clip.trackPan), [.25]);
  assert.equal(audibleClips(originalMix('mute.mp4', 6, false)).length, 0);
});
