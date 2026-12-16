import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { StudioConversation, type StudioView } from './studioConversation';
import { originalMix } from './studioMix';
import type { StudioInput, Take } from './studioSession';
import { planProductionConversation, type ConversationResult } from './videoProductionConversation';

const original: Take = { videoUrl: 'original', mix: originalMix('file.mp4', 5, true), duration: 5, category: '游戏' };
const prompt = (instruction: string) => ({ instruction, category: original.category, time: 0 });
const result: ConversationResult = { message: '制作完成', mode: 'auto', edits: [] };

test('retry of failed analysis honors current category, resuming production retains its category', async () => {
  const views: StudioView[] = [], analysis: string[] = [], production: string[] = [];
  const queue = new StudioConversation('file.mp4', original, v => views.push(v), () => {}, {
    planTurn: async input => {
      analysis.push(input.category);
      return analysis.length === 1 ? { ...result, planningFailure: '配乐时间越界' } : result;
    },
    produceTurn: async input => {
      production.push(input.category);
      if (production.length === 1) throw new Error('混音超时');
      return { issues: [] };
    },
  });
  queue.send(prompt('配上音乐'));
  await setImmediate();
  const failed = views.at(-1)!.turns[0];
  assert.equal(failed.state, 'failed');
  queue.retry(failed.id, 'CG');
  await setImmediate();
  queue.retry(failed.id, '游戏');
  await setImmediate();
  assert.deepEqual(analysis, ['游戏', 'CG']);
  assert.deepEqual(production, ['CG', 'CG']);
});

test('later analysis can finish first, then commits are ordered and dependent edits use the new mix', async () => {
  const inputs: StudioInput[] = [];
  const produced: string[] = [];
  const views: StudioView[] = [];
  let release!: (value: ConversationResult) => void;
  const queue = new StudioConversation('file.mp4', original, v => views.push(v), () => {}, {
    planTurn: async input => {
      inputs.push(input);
      if (input.instruction === '配乐') return new Promise(resolve => { release = resolve; });
      return { ...result, afterPrevious: input.instruction === '调低' && !!input.pendingInstructions?.length };
    },
    produceTurn: async input => {
      produced.push(input.take.videoUrl);
      return { next: { ...original, videoUrl: input.instruction, audioUrl: 'mix.wav', direction: input.instruction }, issues: [] };
    },
  });
  queue.send(prompt('配乐'));
  queue.send(prompt('海浪声'));
  queue.send(prompt('调低'));
  assert.equal(inputs.length, 2);
  await setImmediate();
  assert.deepEqual(views.at(-1)?.turns.map(t => t.state), ['analyzing', 'waiting', 'waiting']);
  assert.deepEqual(inputs[2].pendingInstructions, ['配乐', '海浪声']);
  assert.deepEqual(produced, []);
  release(result);
  await setImmediate();
  assert.deepEqual(produced, ['original', '配乐', '海浪声']);
  assert.equal(inputs.length, 4);
  assert.equal(inputs[3].take.videoUrl, '海浪声');
  assert.deepEqual(inputs[3].pendingInstructions, []);
  assert.deepEqual(views.at(-1)?.turns.map(t => t.version), [1, 2, 3]);
});

test('failure releases the next request and retry keeps the paid request ID', async () => {
  const ids: string[] = [];
  const views: StudioView[] = [];
  const queue = new StudioConversation('file.mp4', original, v => views.push(v), () => {}, {
    planTurn: async input => {
      if (input.instruction === '失败') throw new Error('分析超时');
      return result;
    },
    produceTurn: async (_, __, id) => {
      ids.push(id);
      if (ids.length === 1) throw new Error('混音超时');
      return { next: { ...original, videoUrl: 'retry', audioUrl: 'retry.wav', direction: '脚步声' }, issues: [] };
    },
  });
  queue.send(prompt('失败'));
  queue.send(prompt('另加脚步声'));
  await setImmediate();
  assert.deepEqual(views.at(-1)?.turns.map(t => t.status), ['分析超时', '混音超时']);
  queue.retry(ids[0]);
  await setImmediate();
  assert.deepEqual(ids, [ids[0], ids[0]]);
  assert.equal(views.at(-1)?.version, 1);
});

const candidates = [
  { voice_id: 'formalJapanese01', name: 'Narrator', category: 'professional', labels: { language: 'ja', gender: 'female', descriptive: 'formal' } },
  { voice_id: 'englishCute00002', name: 'Spark', category: 'professional', language: 'en', labels: { gender: 'female', descriptive: 'cute' } },
  { voice_id: 'maleJapanese0003', name: 'Hero', category: 'professional', labels: { language: 'ja', gender: 'male', descriptive: 'cute' } },
  { voice_id: 'cuteJapanese0004', name: 'Hana', category: 'professional', labels: { language: 'ja-JP', gender: 'female', descriptive: 'cute' } },
];
const speech: ConversationResult = { ...result, voiceTraits: 'young cute bright', voiceGender: 'female', plan: {
  schemaVersion: 1, videoDuration: 5, soundDirection: '配音', timingBasis: '字幕', phases: [],
  events: [{ eventId: 'one', picture: '羊群', layers: [{ trackType: 'dubbing', layerId: 'first', priority: 'core', role: '旁白',
    attack: 1, hit: null, actionEnd: 4, tailEnd: 4, requirement: '字幕', dialogue: 'こんにちは', languageCode: 'ja', exclude: [] }] }],
  scope: { music: false, soundEffects: false, voiceOver: true, originalAudio: true } } };

test('each submission keeps its chosen voice ahead of model traits, while music-only turns do not cast', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected automatic casting'); });
  const voices: (string | undefined)[] = [];
  const queue = new StudioConversation('file.mp4', original, () => {}, () => {}, {
    planTurn: async input => input.instruction === '仅音乐' ? result : speech,
    produceTurn: async (_, __, ___, ____, _____, voice) => { voices.push(voice?.voice_id); return { issues: [] }; },
  });
  queue.send(prompt('配音一'), candidates[2]);
  queue.send(prompt('配音二'), candidates[0]);
  queue.send(prompt('仅音乐'), candidates[1]);
  await setImmediate();
  assert.deepEqual(voices, [candidates[2].voice_id, candidates[0].voice_id, undefined]);
});

test('automatic casting uses visual traits and native language then releases later jobs without user input', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ voices: candidates }));
  const views: StudioView[] = [];
  const voices: (string | undefined)[] = [];
  const queue = new StudioConversation('file.mp4', original, v => views.push(v), () => {}, {
    planTurn: async input => input.instruction === '配音' ? speech : result,
    produceTurn: async (_, __, ___, ____, _____, voice) => { voices.push(voice?.voice_id); return { next: undefined, issues: [] }; },
  });
  queue.send(prompt('配音'));
  queue.send(prompt('加音乐'));
  await setImmediate();
  assert.deepEqual(views.at(-1)?.turns.map(t => t.state), ['done', 'done']);
  assert.deepEqual(voices, ['cuteJapanese0004', undefined]);
  assert.equal(queue.busy, false);
});

test('mixed plan keeps music on a casting outage, then retries the same job with the requested accent', async t => {
  let loads = 0, planned = 0;
  const voices = [
    { ...candidates[0], labels: { gender: 'female', language: 'zh', descriptive: 'cute' } },
    { ...candidates[3], labels: { gender: 'female', language: 'zh-TW', descriptive: 'cute' } },
  ];
  t.mock.method(globalThis, 'fetch', async () => loads++ ? Response.json({ voices }) : Response.json({}, { status: 503 }));
  const plan = structuredClone(speech.plan!);
  plan.scope.music = true;
  Object.assign(plan.events[0].layers[0], { dialogue: '你好', languageCode: 'zh' });
  plan.events[0].layers.push({ layerId: 'music', trackType: 'bgm', priority: 'core', role: '音乐', requirement: '轻快', attack: 0, hit: null, actionEnd: 5, tailEnd: 5, exclude: [] });
  const calls: unknown[] = [], views: StudioView[] = [];
  const queue = new StudioConversation('file.mp4', original, v => views.push(v), () => {}, {
    planTurn: async () => { planned++; return { ...speech, plan }; },
    produceTurn: async (_, res, id, ___, ____, voice, _resume, attempt) => {
      calls.push([id, res.plan?.events[0].layers.map(l => l.trackType), voice?.name, attempt]);
      return { issues: [], next: { ...original } };
    },
  });
  queue.send(prompt('给这个视频配上音乐音效和配音，配音要台湾腔可爱得女声。'));
  await setImmediate();
  const turn = views.at(-1)!.turns[0];
  assert.equal(turn.status, '部分完成');
  assert.equal(turn.retryable, true);
  queue.retry(turn.id);
  await setImmediate();
  assert.equal(planned, 1);
  assert.deepEqual(calls, [[turn.id, ['bgm'], undefined, undefined], [turn.id, ['dubbing', 'bgm'], 'Hana', 1]]);
});

test('empty library can retry, reuse the voice for pickups, and revoice the finished take without replanning', async t => {
  let loads = 0;
  let analysis = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ voices: loads++ ? candidates : [] }));
  const views: StudioView[] = [];
  const plans: ConversationResult[] = [];
  const queue = new StudioConversation('file.mp4', original, v => views.push(v), () => {}, {
    planTurn: async () => { analysis++; return speech; },
    produceTurn: async (_, res, __, ___, ____, voice) => {
      plans.push(res);
      const mix = originalMix('file.mp4', 5, true);
      for (let i = 0; i < 13; i++) mix.clips.push({ ...mix.clips[0], id: `dub-${i}`, type: 'dubbing', trackId: 'dubbing',
        text: 'こんにちは', start: i * .3, duration: .1, subtitleDuration: .25, languageCode: 'ja', dubbingEmotion: 'playful' });
      return { next: { ...original, mix, voice }, issues: [] };
    },
  });
  queue.replaceVoice(candidates[0]);
  assert.equal(plans.length, 0);
  queue.send(prompt('可爱的日本女性配音'));
  await setImmediate();
  assert.equal(views.at(-1)?.turns[0].state, 'failed');
  assert.equal(queue.busy, false);
  queue.retry(views.at(-1)!.turns[0].id);
  await setImmediate();
  queue.send(prompt('补录台词'));
  await setImmediate();
  assert.equal(loads, 2);
  queue.replaceVoice(candidates[0]);
  await setImmediate();
  assert.equal(analysis, 2);
  const plan = plans[2].plan!;
  assert.deepEqual(plan.events.map(e => e.layers.length), [12, 1]);
  const line = plan.events[0].layers[0];
  assert.deepEqual([line.targetClipId, line.dialogue, line.attack, line.actionEnd, line.languageCode, line.dubbingEmotion],
    ['dub-0', 'こんにちは', 0, .25, 'ja', 'playful']);
  assert.ok(plan.events.every(e => e.layers.every(l => l.trackType === 'dubbing')));
  assert.deepEqual(views.at(-1)?.takes.slice(1).map(take => take.voice?.name), ['Hana', 'Hana', 'Narrator']);
});

test('dependent requests defer before detailed analysis and never start speculative generation', async () => {
  let calls = 0;
  const response = await planProductionConversation({ category: '游戏', instruction: '调低刚才的配乐', pendingInstructions: ['制作配乐'],
    duration: 5, time: 0, history: [], clips: [], signal: new AbortController().signal,
    frames: async (_, range) => { assert.equal(range, undefined); return [{ timestamp: 0, base64: 'frame' }]; },
    generate: async request => {
      calls++;
      assert.match(JSON.stringify(request.contents), /制作配乐/);
      return { modelVersion: 'test', text: JSON.stringify({ direction: '配乐', focusRanges: [{ start: 0, end: 2 }], creation: 'afterPrevious' }) };
    } });
  assert.equal(calls, 1);
  assert.equal(response.afterPrevious, true);
  assert.equal(response.plan, undefined);
});
