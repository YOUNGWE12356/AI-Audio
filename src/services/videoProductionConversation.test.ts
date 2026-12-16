import assert from 'node:assert/strict';
import test from 'node:test';
import { planProductionConversation, type ConversationClip, type ConversationTrack } from './videoProductionConversation';
import { studioObservationCache, studioPlanCache } from './videoProductionPlanner';
import { defaultStudioInstruction, studioCategories } from './studioCategories';
import { isStudioLoop } from './studioLoop';
import { audibleClips, originalMix, reviseMix } from './studioMix';

test('44.58s BOMBANANA request uses subtitles without a keyword and repairs only the broken layer, reusing healthy windows', async () => {
  const instruction = '给这个视频配上音乐音效和配音，配音要台湾腔可爱得女声。';
  let reads = 0, repairs = 0, now = 0, music = 0, effects = 0;
  const cache = studioPlanCache(() => now);
  const run = (owner: string) => planProductionConversation({ category: '游戏', duration: 44.58, time: 0, clips: [], history: [], instruction,
    signal: new AbortController().signal, frames: async () => [{ timestamp: 0, base64: 'fixture' }], reusePlan: cache(owner),
    readSubtitles: async () => { reads++; return [{ start: 2, end: 4, text: '出发啦！' }]; },
    generate: async ({ config, contents }) => {
      const schema = config?.responseSchema?.properties;
      const reply = (value: unknown) => ({ modelVersion: 'test', text: JSON.stringify(value) });
      if (!schema) return reply('角色跳跃');
      if (schema.creation) return reply({ direction: '卡通', creation: 'conversation', focusRanges: [], voiceGender: 'female', voiceTraits: ['Taiwanese', 'cute'], languageCode: 'zh-TW', emotion: 'playful' });
      assert.equal(schema.edits, undefined);
      if (schema.layers) { repairs++; assert.doesNotMatch(String(contents), /轻快拨弦/); return reply({ layers: [] }); }
      if (schema.events.items.properties.layers.items.properties.trackType.enum[0] === 'bgm') {
        music++;
        return reply({ events: [{ layers: [{ requirement: '轻快拨弦' }] }] });
      }
      effects++;
      const attack = JSON.stringify(contents).includes('[29.72,') ? 30 : JSON.stringify(contents).includes('[14.86,') ? 15 : 1;
      return reply({ events: [{ layers: [{ attack, tailEnd: attack + 1, requirement: '落地' },
        ...(attack === 15 && !repairs ? [{ layerId: 'bad', tailEnd: 18, requirement: '跳起' }] : [])] }] });
    } });
  const result = await run('owner');
  assert.deepEqual([reads, music, effects, repairs], [1, 1, 3, 1]);
  const layers = result.plan!.events.flatMap(e => e.layers);
  assert.deepEqual(layers.filter(l => l.trackType === 'sfx').map(l => l.attack), [1, 15, 30]);
  const speech = layers.find(l => l.trackType === 'dubbing')!;
  assert.deepEqual([speech.languageCode, result.voiceTraits], ['zh', 'Taiwanese cute']);
  assert.deepEqual([speech.dialogue, speech.attack, speech.actionEnd, speech.dubbingEmotion, result.voiceGender], ['出发啦！', 2, 4, 'playful', 'female']);
  assert.equal(result.plan?.recovery?.skipped.length, 1);
  layers.find(l => l.trackType === 'bgm')!.requirement = '客户端修改';
  const second = await run('owner');
  assert.equal(second.plan?.recovery, undefined);
  assert.deepEqual([music, effects, repairs], [1, 4, 1]);
  assert.doesNotMatch(JSON.stringify(second.plan), /客户端修改/);
  await run('other');
  now += 31 * 60_000;
  await run('owner');
  assert.deepEqual([music, effects], [3, 10]);
});

test('empty first send across all categories makes both beds, only dubbing observed subtitles and separating OCR outages from silence', async () => {
  for (const category of studioCategories) for (const state of ['spoken', 'silent', 'timeout']) {
    let reads = 0;
    const result = await planProductionConversation({ category, duration: 8, time: 0, clips: [], history: [],
      instruction: state === 'silent' ? '   ' : defaultStudioInstruction, signal: new AbortController().signal,
      readSubtitles: async () => {
        reads++;
        if (state === 'timeout') throw Object.assign(new Error(), { status: 504 });
        return state === 'silent' ? [] : [{ text: '一起出发', start: 1, end: 2 }];
      }, frames: async () => [{ timestamp: 0, base64: 'fixture' }], generate: async ({ config, contents }) => {
        const schema = config?.responseSchema?.properties;
        const reply = (value: unknown) => ({ modelVersion: 'test', text: JSON.stringify(value) });
        if (!schema) return reply('卡通');
        if (schema.creation) {
          if (state === 'spoken') assert.match(JSON.stringify(contents), /可见角色/);
          return reply({ direction: '跳跃', focusRanges: [], ...(state === 'spoken' ? { voiceGender: 'male', voiceTraits: 'young playful bright' } : {}) });
        }
        assert.equal(schema.edits, undefined);
        const bgm = schema.events.items.properties.layers.items.properties.trackType.enum[0] === 'bgm';
        return reply({ events: [{ layers: [bgm ? { requirement: '轻快拨弦' } : { requirement: '落地', attack: 1, actionEnd: 2 }] }] });
      } });
    assert.equal(reads, 1);
    assert.deepEqual(result.plan?.events.flatMap(e => e.layers.map(l => l.trackType)).sort(), state === 'spoken' ? ['bgm','dubbing','sfx'] : ['bgm','sfx']);
    assert.equal(result.plan?.scope.voiceOver, state === 'spoken');
    if (state === 'spoken') assert.equal(result.voiceTraits, 'young playful bright');
    if (state === 'silent') { assert.match(result.message, /未识别到/); assert.equal(result.plan?.recovery, undefined); }
    if (state === 'timeout') { assert.match(result.message, /字幕识别超时/); assert.ok(result.plan?.recovery); }
  }
});

test('default scan respects hard stops and avoids implicit scans for exclusions, questions and non-speech instructions', async () => {
  const base = { category: '游戏' as const, duration: 8, time: 0, clips: [], history: [], signal: new AbortController().signal,
    frames: async () => [{ timestamp: 0, base64: 'fixture' }] };
  for (const status of [401,402,403,429]) await assert.rejects(planProductionConversation({ ...base, instruction: '',
    readSubtitles: async () => { throw Object.assign(new Error(), { status }); }, generate: async () => assert.fail('unexpected analysis') }), { status });
  for (const instruction of ['给视频配音乐', '给视频配音效', '这个视频需要配音吗？', '只做音效，不要配音', '不要字幕配音']) {
    await planProductionConversation({ ...base, instruction, readSubtitles: async () => assert.fail('unexpected OCR'),
      generate: async ({ config }) => ({ modelVersion: 'test', text: JSON.stringify(config?.responseSchema?.properties.direction
        ? { direction: '跳跃', focusRanges: [], creation: 'conversation' } : { ...emptyDraft, intent: 'advice' }) }) });
  }
});

test('a full-film effects follow-up adds only the missing layer across categories, including after a gateway error', async () => {
  const duration = 33.273991;
  for (const category of studioCategories) {
    const base = originalMix('film.mp4', duration, true);
    base.clips.push(...Array.from({ length: 10 }, (_, i) => ({ ...base.clips[0], id: `old-${i}`,
      type: i ? 'dubbing' as const : 'bgm' as const, trackId: i ? 'dubbing' : 'bgm', start: i * 3,
      duration: i ? 2 : duration, audioUrl: `/uploads/old-${i}.wav` })));
    let attempts = 0, windows = 0;
    const result = await planProductionConversation({ category, duration, time: 0, instruction: '需要为整个视频制作音效呀。',
      ...base, priorDirection: '牧场\n未通过校验', history: [{ role: 'assistant', text: '格式 / required' }],
      signal: new AbortController().signal, frames: async () => [{ timestamp: 0, base64: 'sample' }],
      originalAudio: async () => Buffer.alloc(32044), generate: async ({ contents, config, audioWav }) => {
        const schema = config?.responseSchema?.properties;
        const reply = (value: unknown) => ({ modelVersion: 'fixture', text: JSON.stringify(value) });
        assert.doesNotMatch(JSON.stringify(contents), /未通过校验|格式 \/ required/);
        if (schema?.direction) {
          if (!attempts++) { assert.ok(audioWav); throw Object.assign(new Error(), { status: 502 }); }
          assert.equal(audioWav, undefined);
          assert.match(JSON.stringify(contents), /只有画面/);
          return reply({ direction: '羊群移动', focusRanges: [] });
        }
        if (!schema) return reply('羊群移动');
        assert.equal(schema.edits, undefined);
        assert.deepEqual(schema.events.items.properties.layers.items.properties.trackType.enum, ['sfx']);
        windows++;
        const attack = JSON.stringify(contents).includes('[16.637,') ? 20 : 1;
        return reply({ events: [{ picture: '草地', layers: [{ layerId: 'steps', attack, tailEnd: attack + 1, requirement: '草地蹄声' }] }] });
      } });
    assert.deepEqual([attempts, windows, result.mode], [2, 2, 'auto']);
    const layers = result.plan!.events.flatMap(e => e.layers);
    assert.deepEqual(layers.map(l => l.attack), [1, 20]);
    assert.ok(layers.every(l => l.trackType === 'sfx' && !l.targetClipId));
    const { mix, issues } = reviseMix(base, result, category, { requestId: 'new', note: '', status: 'completed',
      layers: layers.map(({ layerId }) => ({ layerId, status: 'completed', assets: [{ id: layerId, name: 'steps',
        url: `/uploads/${layerId}.wav`, duration: 1, onset: 0, peak: .1, decayEnd: 1, method: 'online_search' }] })) });
    assert.deepEqual(issues, []);
    assert.deepEqual(mix.clips.slice(0, 11), base.clips);
    assert.equal(audibleClips(mix).filter(c => c.trackType === 'sfx').length, 2);
  }
});

test('an empty effects pass flags the missing track even if the music succeeded', async () => {
  const result = await planProductionConversation({ category: 'CG', duration: 4, time: 0, instruction: '配乐和音效',
    clips: [], history: [], signal: new AbortController().signal, frames: async () => [{ timestamp: 0, base64: 'frame' }],
    generate: async ({ config }) => {
      const schema = config?.responseSchema?.properties;
      const value = !schema ? '草地' : schema.creation ? { direction: '牧场', focusRanges: [], creation: 'both' }
        : schema.events.items.properties.layers.items.properties.trackType.enum[0] === 'sfx' ? { events: [] }
        : { events: [{ picture: '草地', layers: [{ priority: 'core', role: '配乐', requirement: '轻快的拨弦' }] }] };
      return { text: JSON.stringify(value), modelVersion: 'fixture' };
    } });
  assert.match(result.message, /补做全片音效/);
  assert.equal(result.plan?.recovery?.skipped.length, 1);
});

test('overview never retries account, quota or request errors', async () => {
  for (const status of [400, 401, 402, 403, 429]) {
    let attempts = 0;
    await assert.rejects(planProductionConversation({ category: 'CG', duration: 4, time: 0, instruction: '补做全片音效',
      clips: [], history: [], signal: new AbortController().signal, frames: async () => [{ timestamp: 0, base64: 'frame' }],
      generate: async () => { attempts++; throw Object.assign(new Error(), { status }); } }), { status });
    assert.equal(attempts, 1);
  }
});

test('33.274s ad: separate music timing from loop assets and preserve Japanese speech after a failed effect window', async () => {
  const duration = 33.273991;
  for (const category of studioCategories) {
    let repairs = 0;
    const result = await planProductionConversation({ category, duration, instruction: '配上音乐和音效，有字幕时用日本女声配音',
      time: 0, clips: [], history: [], signal: new AbortController().signal,
      readSubtitles: async () => [{ start: 1, end: 3, text: 'こんにちは' }],
      frames: async () => [{ timestamp: 0, base64: 'sample' }], generate: async ({ contents, config }) => {
        const schema = config?.responseSchema?.properties;
        const reply = (value: unknown) => ({ modelVersion: 'fixture', text: JSON.stringify(value) });
        if (!schema) return reply('草地羊群');
        if (schema.creation) return reply({ direction: '羊群移动', creation: 'both', focusRanges: [], languageCode: 'ja', voiceGender: 'female' });
        if (schema.layers) { repairs++; return reply({ layers: [] }); }
        const type = schema.events.items.properties.layers.items.properties.trackType.enum[0];
        const music = type === 'bgm', late = JSON.stringify(contents).includes('[16.637,');
        const end = music ? (category === 'CG' ? 20 : 56) : late ? 21 : 2;
        const layer = { layerId: 'cue', trackType: type, exportRole: music ? 'background' : 'effect', priority: 'core',
          role: music ? '配乐' : late ? '落地' : '脚步', attack: late ? 20 : 1, hit: late ? 25 : null,
          actionEnd: end, tailEnd: end, requirement: '清晰', exclude: [] };
        return reply({ events: [{ eventId: 'e', picture: '草地', layers: [layer] }] });
      } });
    const layers = result.plan!.events.flatMap(e => e.layers);
    const music = layers.find(l => l.trackType === 'bgm')!;
    assert.deepEqual([music.attack, music.actionEnd, music.tailEnd], [0, duration, duration]);
    assert.equal(isStudioLoop(category, music), category === '游戏' || category === '活动');
    assert.equal(repairs, 1);
    assert.match(result.message, /落地.*20–21 秒/);
    assert.equal(layers.find(l => l.trackType === 'dubbing')?.dialogue, 'こんにちは');
    assert.equal(layers.find(l => l.trackType === 'sfx')?.role, '脚步');
  }
});

test('retry reuses observations only for matching inputs and media owner, never caches invalid plans or masks quota stops', async () => {
  let now = 0, observations = 0, attempts = 0;
  const cache = studioObservationCache(() => now);
  const run = (key: string, hardStop = false) => planProductionConversation({ category: 'CG', duration: 8, instruction: '制作配乐',
    time: 0, clips: [], history: [], signal: new AbortController().signal, frames: async () => [{ timestamp: 0, base64: 'image' }],
    generate: cache(key, async ({ config }) => {
      const schema = config?.responseSchema?.properties;
      if (schema?.creation) return { modelVersion: 'test', text: JSON.stringify({ direction: '片头', creation: 'music', focusRanges: [] }) };
      if (!schema) { observations++; return { modelVersion: 'test', text: '片头' }; }
      attempts++;
      if (hardStop) throw Object.assign(new Error('quota'), { status: 429 });
      return { modelVersion: 'test', text: '{}' };
    }) });
  assert.match((await run('owner-video')).planningFailure!, /配乐.*0–8 秒/);
  await run('owner-video');
  assert.deepEqual([observations, attempts], [1, 4]);
  await run('other-video');
  now += 31 * 60_000;
  await assert.rejects(run('owner-video', true), { status: 429 });
  assert.equal(observations, 3);
});

const time = 2;
const duration = 8;
const clips: ConversationClip[] = [
  { id: 'steps', name: '脚步', trackId: 'sfx', type: 'sfx', start: 2, duration: 1, volume: .8, muted: false, selected: true },
  { id: 'gate', name: '铁门', trackId: 'sfx', type: 'sfx', start: 5, duration: 1, volume: .8, muted: false, selected: false },
  { id: 'score', name: '配乐', trackId: 'bgm', type: 'bgm', start: 0, duration: 8, volume: .8, muted: false, selected: false },
];
const tracks: ConversationTrack[] = [
  { id: 'sfx', name: '音效', type: 'sfx', volume: .8, pan: 0, muted: false, solo: false, selected: false },
  { id: 'bgm', name: '配乐', type: 'bgm', volume: .8, pan: 0, muted: false, solo: false, selected: false },
];
const emptyDraft = { intent: 'execute', message: '将更新声音。', mode: 'auto', edits: [], events: [] };

test('BOMBANANA revision normalizes local IDs and keeps late exclusions without changing targets or making another call', async () => {
  const exclude = ['尖叫','说话','卡通','喜剧','夸张','风声','对白','音乐','人声拟音','口技'];
  const sound = { trackType: 'sfx', priority: 'core', role: '片尾爆炸', attack: 44.325, hit: 44.417,
    actionEnd: 44.5, tailEnd: 44.582, requirement: '真实爆炸声', exclude };
  const targetClipId = 'Old_Clip-32';
  const drafts = [{ direction: '结尾烟云', focusRanges: [] }, { ...emptyDraft, events: [{ eventId: '片尾_Explosion!', picture: '烟云', layers: [
    { ...sound, layerId: 'BOOM_01', targetClipId }, { ...sound, layerId: 'boom-01', sourceLayerId: 'BOOM_01', exclude: '人声' },
  ] }] }];
  let calls = 0;
  const result = await planProductionConversation({ category: '游戏', time: 44.582, duration: 44.582,
    clips: [{ ...clips[0], id: targetClipId, start: 44.325, duration: .257 }], history: [], instruction: '更像是人发出来得，我是要一个正真得爆炸音效',
    signal: new AbortController().signal, frames: async () => [{ timestamp: 44.4, base64: 'fixture' }],
    generate: async () => ({ text: JSON.stringify(drafts[calls++]), modelVersion: 'fixture' }) });
  assert.equal(calls, 2);
  const event = result.plan!.events[0];
  assert.match(event.eventId, /^[a-z0-9][a-z0-9-]{0,63}$/);
  const [main, tail] = event.layers;
  assert.notEqual(main.layerId, tail.layerId);
  assert.equal(tail.sourceLayerId, main.layerId);
  assert.equal(main.targetClipId, targetClipId);
  assert.equal(main.exclude.join('、'), exclude.join('、'));
  assert.ok(main.exclude.length <= 8);
  assert.deepEqual(tail.exclude, ['人声']);
});

test('33s ad: share observations, split effects, retry only the timed out window and keep every Japanese line', async () => {
  const cues = Array.from({ length: 14 }, (_, i) => ({ text: `こんにちは${i}`, start: i * 2, end: i * 2 + 1.75 }));
  let reads = 0, observations = 0, music = 0, retries = 0, overview = 0;
  const result = await planProductionConversation({ category: '游戏', duration: 33.27, time: 0, clips: [], history: [],
    instruction: '一个休闲游戏的买量视频，要求给画面配上合适的音乐和音效，在有字幕的位置配上配音，配音需要可爱的日本女性的声音。',
    signal: new AbortController().signal, readSubtitles: async () => { reads++; return cues; },
    frames: async count => Array.from({ length: count }, (_, i) => ({ timestamp: i * 1.4, base64: 'frame' })),
    generate: async ({ contents, config }) => {
      const schema = config?.responseSchema?.properties;
      const reply = (value: unknown) => ({ modelVersion: 'fixture', text: JSON.stringify(value) });
      if (schema?.creation) {
        overview++;
        assert.ok(schema.creation.enum.includes('voice'));
        assert.ok(schema.voiceTraits);
        return reply({ direction: '草地羊群', focusRanges: [], creation: 'both', languageCode: 'ja', voiceGender: 'female', voiceTraits: 'young cute bright animation', emotion: 'playful' });
      }
      if (!schema) { observations++; return reply('羊群移动'); }
      assert.equal(schema.edits, undefined);
      const types = schema.events.items.properties.layers.items.properties.trackType.enum;
      assert.equal(types.length, 1);
      const bgm = types[0] === 'bgm';
      const prompt = JSON.stringify(contents);
      const late = prompt.includes('[16.635, ');
      if (bgm) music++;
      if (prompt.includes('[16.635, 33.27)')) throw Object.assign(new Error('timeout'), { status: 504 });
      if (!bgm && !prompt.includes('[0, 16.635)')) {
        retries++;
        assert.match(prompt, /羊群移动/);
        assert.match(prompt, /frame/);
      }
      const layer = { layerId: 'main', trackType: types[0], priority: 'core', role: bgm ? '配乐' : '草地脚步',
        requirement: '轻快', attack: late ? 16.635 : 0, hit: null, actionEnd: bgm ? 33.27 : 17, tailEnd: bgm ? 33.27 : 17.2, exclude: [] };
      const tail = { ...layer, layerId: 'tail', sourceLayerId: 'main', attack: 17, actionEnd: 17.2, tailEnd: 17.5 };
      const duplicate = { ...layer, attack: 0, layerId: 'outside' };
      return reply({ events: [{ eventId: 'scene', picture: '草地', layers: bgm ? [layer] : late ? [duplicate, layer] : [layer, tail] }] });
    } });
  assert.deepEqual([reads, overview, observations, music, retries], [1, 1, 3, 1, 2]);
  assert.equal(result.voiceGender, 'female');
  assert.equal(result.voiceTraits, 'young cute bright animation');
  const layers = result.plan!.events.flatMap(event => event.layers);
  assert.equal(layers.filter(l => l.trackType === 'bgm').length, 1);
  const effects = layers.filter(l => l.trackType === 'sfx');
  assert.deepEqual(effects.map(l => l.attack), [0, 17, 16.635]);
  assert.equal(effects[1].sourceLayerId, effects[0].layerId);
  assert.equal(new Set(layers.map(l => l.layerId)).size, layers.length);
  assert.deepEqual(layers.filter(l => l.trackType === 'dubbing').map(l => [l.dialogue, l.attack, l.actionEnd, l.languageCode, l.dubbingEmotion]),
    cues.map(c => [c.text, c.start, c.end, 'ja', 'playful']));
});

test('voice-only uses cue timing directly, partial translation remains scoped to one cue', async () => {
  for (const all of [true, false]) {
    let calls = 0;
    const result = await planProductionConversation({ category: '游戏', duration, time, clips: [], history: [],
      instruction: all ? '全片字幕配音' : '只把第二句字幕翻译成英文配音', signal: new AbortController().signal,
      frames: async () => [{ timestamp: 0, base64: 'frame' }],
      readSubtitles: async () => [{ text: '你好', start: 0, end: 1 }, { text: '再见', start: 2, end: 3 }],
      generate: async () => ({ modelVersion: 'test', text: JSON.stringify(calls++ === 0
        ? { direction: '对白', creation: all ? 'voice' : 'conversation', focusRanges: [] }
        : { ...emptyDraft, subtitleDubs: [{ cue: 2, dialogue: 'Bye', languageCode: 'en' }] }) }) });
    assert.equal(calls, all ? 1 : 2);
    assert.deepEqual(result.plan?.events.flatMap(e => e.layers.map(l => l.dialogue)), all ? ['你好','再见'] : ['Bye']);
  }
});

test('a local revision reviews only a known clip and does not re-upload its sound on schema correction', async () => {
  const wav = Buffer.alloc(32044);
  const reads: string[] = [];
  const requests: boolean[] = [];
  for (const reviewClipId of ['gate', 'made-up']) {
    const answers = [{ direction: '铁门收紧', reviewClipId, focusRanges: [] }, emptyDraft,
      { ...emptyDraft, edits: [{ clipId: 'gate', gainDb: 4, fadeOut: .48 }] }];
    const result = await planProductionConversation({ duration, time, clips, tracks, history: [], instruction: '收紧太轻，尾音自然一点',
      signal: new AbortController().signal, frames: async () => [{ timestamp: 5.2, base64: 'frame' }],
      readClip: async clip => { reads.push(clip.id); return wav; },
      generate: async request => {
        requests.push(Boolean(request.audioWav));
        return { text: JSON.stringify(answers.shift()), modelVersion: 'fixture' };
      } });
    assert.deepEqual(result.edits, [{ clipId: 'gate', gainDb: 4, fadeOut: .48 }]);
  }
  assert.deepEqual(reads, ['gate']);
  assert.deepEqual(requests, [false, true, false, false, false, false]);
});

function planWithDrafts(instruction: string, drafts: unknown[]) {
  const answers = [{ direction: '人物在石地走动。', focusRanges: [] }, ...drafts];
  let requests = 0;
  const result = planProductionConversation({ instruction, duration, time, clips, tracks, history: [],
    signal: new AbortController().signal,
    frames: async () => [{ timestamp: 2, base64: 'frame' }],
    generate: async request => {
      assert.match(JSON.stringify(request.contents), /往|换|改|放|上一/);
      assert.ok(requests < answers.length, 'unexpected extra model call');
      return { modelVersion: 'test-model', text: JSON.stringify(answers[requests++]) };
    },
  });
  return { result, count: () => requests };
}

test('model-selected batch remake combines with track edits without relying on an exact phrase', async () => {
  for (const instruction of ['现在这些音效都换个版本，音乐轻一点', '配乐往下调一点，所有效果声重新做一遍']) {
    const { result, count } = planWithDrafts(instruction, [{ ...emptyDraft,
      remakes: [{ trackTypes: ['sfx'], direction: '声音保留大厅的短反射。' }],
      trackEdits: [{ trackId: 'bgm', gainDb: -3 }],
    }]);
    const response = await result;
    assert.equal(count(), 2);
    assert.deepEqual(response.plan?.events.flatMap(event => event.layers.map(layer => layer.targetClipId)), ['steps', 'gate']);
    assert.equal(response.plan?.scope.music, false);
    assert.deepEqual(response.trackEdits, [{ trackId: 'bgm', gainDb: -3 }]);
  }
});

test('an empty execution draft is repaired and can combine trimming, panning, and locating a clip', async () => {
  const { result, count } = planWithDrafts('剪掉前面一点，声音往左，再跳到这里', [emptyDraft, { ...emptyDraft,
    edits: [{ clipId: 'steps', trimStart: .15 }], trackEdits: [{ trackId: 'sfx', pan: -.5 }],
    transport: { action: 'seek', time: 2.15, clipId: 'steps' },
  }]);
  const response = await result;
  assert.equal(count(), 3);
  assert.deepEqual(response.edits, [{ clipId: 'steps', trimStart: .15 }]);
  assert.deepEqual(response.transport, { action: 'seek', time: 2.15, clipId: 'steps' });
});

test('rejects a fabricated track ID and transport mixed with undo', async () => {
  const unknown = { ...emptyDraft, trackEdits: [{ trackId: 'unknown', muted: true }] };
  await assert.rejects(planWithDrafts('把上一条轨道静音', [unknown, unknown]).result, /真实轨道 ID/);
  const combined = { ...emptyDraft, edits: [{ clipId: 'steps', remove: true }], transport: { action: 'undo' } };
  await assert.rejects(planWithDrafts('撤回上一条', [combined, combined]).result, /独立执行/);
});

test('subtitle dubbing follows recognized lines and their timing without touching sound effects', async () => {
  const cues = [
    { text: "Oh no, something's wrong!", start: 3.1, end: 5.6 },
    { text: 'Look at the gate!', start: 5.9, end: 7.8 },
  ];
  const answers = [{ direction: '画面出现两条字幕。', focusRanges: [] }, { ...emptyDraft,
    voiceGender: 'female', subtitleDubs: [{ cue: 1, languageCode: 'en', emotion: 'playful' }, { cue: 2, languageCode: 'en', emotion: 'playful' }],
  }];
  let calls = 0;
  const result = await planProductionConversation({
    instruction: '给两段字幕配上声音，英语，可爱的女生来读', duration, time, clips, history: [],
    signal: new AbortController().signal, frames: async () => [{ timestamp: 3.2, base64: 'frame' }],
    readSubtitles: async () => cues,
    generate: async ({ contents }) => {
      assert.match(JSON.stringify(contents), /Look at the gate!/);
      return { modelVersion: 'test', text: JSON.stringify(answers[calls++]) };
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.voiceGender, 'female');
  assert.equal(result.plan?.scope.soundEffects, false);
  assert.equal(result.plan?.scope.voiceOver, true);
  assert.deepEqual(result.plan?.events.flatMap(event => event.layers).map(layer => [
    layer.dialogue, layer.attack, layer.actionEnd, layer.languageCode, layer.dubbingEmotion,
  ]), cues.map(cue => [cue.text, cue.start, cue.end, 'en', 'playful']));
});
