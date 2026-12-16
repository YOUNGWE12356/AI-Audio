import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVideoProductionPlan, planSampledProduction } from './videoProductionPlanner';
import { verifyVideoProductionTiming } from './videoProductionPlan';
import { inspectPlan } from './videoPlanRecovery';
import type { AiContentRequest } from './aiGateway';

const scope = { music: false, soundEffects: true, voiceOver: false, originalAudio: true };
const pop = { layerId: 'pop', priority: 'core', trackType: 'sfx', role: '图标弹出', attack: 0, hit: .3,
  actionEnd: .6, tailEnd: .9, requirement: '小气泡轻弹', exclude: [] };
const bad = { ...pop, layerId: 'bell', role: '铃声', requirement: '清脆音', hit: 8 };
const plan = (...layers: unknown[]) => ({ soundDirection: '游戏活动', timingBasis: '画面',
  phases: [{ start: 3, end: 15.05, focus: '展开' }, { start: 0, end: 3.01, focus: '起始' }],
  events: [{ eventId: 'OPEN_1', picture: '图标出现', layers }] });

test('studio retries just the timed-out effects window once in halves and does not duplicate boundary hits', async () => {
  const frames = [0, 8, 16, 24].map(timestamp => ({ timestamp, base64: 'picture' }));
  const picture = { frames, spottingFrames: frames, direction: '移动', creation: undefined, reviewClipId: undefined,
    voiceGender: undefined, voiceTraits: undefined, languageCode: undefined, emotion: undefined };
  for (const partial of [false, true]) {
    const calls: string[] = [];
    const result = await planSampledProduction({ duration: 32, scope, picture, context: '', category: 'CG', detailed: true,
      splitTracks: true, signal: new AbortController().signal, generate: async request => {
        if (!request.config?.responseSchema) return { text: '画面中连续跑动', modelVersion: 'test' };
        const range = JSON.stringify(request.contents).match(/attack 必须在 \[(\d+), (\d+)\)/);
        assert.ok(range);
        const key = `${range[1]}-${range[2]}`;
        calls.push(key);
        if (key === '0-16' || (partial && key === '0-8')) throw Object.assign(new Error(), { status: 504 });
        const cues = [1, 8, 20].map(attack => ({ ...pop, layerId: `hit-${attack}`, attack, hit: null, actionEnd: attack + .2, tailEnd: attack + .4 }));
        return { modelVersion: 'test', text: JSON.stringify({ ...plan(...cues), phases: [{ start: 0, end: 32, focus: '移动' }] }) };
      } });
    assert.deepEqual(calls.sort(), ['0-16','0-8','16-32','8-16']);
    assert.deepEqual(result.events.flatMap(e => e.layers.map(l => l.attack)), partial ? [8, 20] : [1, 8, 20]);
    assert.deepEqual(result.recovery?.skipped, partial ? ['音效（0–8 秒，分析超时）'] : undefined);
  }
});

function simulate(result: unknown, repair?: () => unknown, selected = scope, controller = new AbortController()) {
  const calls: AiContentRequest[] = [];
  const promise = createVideoProductionPlan({ duration: 15.04, scope: selected, requirements: '', preset: 'gift', signal: controller.signal,
    frames: async () => [{ timestamp: 0, base64: 'mock-frame' }], generate: async request => {
      calls.push(request);
      const value = calls.length === 1 ? { direction: '活动页', focusRanges: [] } : calls.length === 2 ? '图标出现'
        : calls.length === 3 ? result : repair?.();
      return { text: JSON.stringify(value), modelVersion: 'test' };
    } });
  return { calls, promise };
}

test('effects-only prompts and schema exclude music, harmless errors are fixed locally', async () => {
  const { calls, promise } = simulate(plan({ ...pop, layerId: 'UI_Pop', attack: '0', hit: -.02, exclude: null },
    { ...pop, layerId: 'UI_Pop', attack: 12, hit: null, actionEnd: '15.05', tailEnd: 16 },
    { ...pop, layerId: 'tail', sourceLayerId: 'UI_Pop' }, { ...pop, trackType: 'bgm' }));
  const result = await promise;
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(calls.map(c => c.contents)), /配乐|音乐走势|配器|乐句|配音/);
  assert.deepEqual(calls[2].config?.responseSchema.properties.events.items.properties.layers.items.properties.trackType.enum, ['sfx']);
  assert.deepEqual(result.phases.map(p => [p.start, p.end]), [[0, 3], [3, 15.04]]);
  const layers = result.events[0].layers;
  assert.deepEqual(layers.map(l => l.layerId), ['ui-pop', 'ui-pop-2', 'tail']);
  assert.equal(layers[2].sourceLayerId, 'ui-pop');
  assert.equal(layers[0].hit, 0);
  assert.equal(layers[1].tailEnd, 15.04);
  assert.equal(result.recovery, undefined);
  verifyVideoProductionTiming(result);
});

test('music-only planning keeps score direction and drops effects instructions', async () => {
  const { calls, promise } = simulate(plan({ ...pop, trackType: 'bgm', searchQuery: 'long '.repeat(80) }), undefined, { ...scope, music: true, soundEffects: false });
  const score = (await promise).events[0].layers[0];
  assert.equal(score.trackType, 'bgm');
  assert.equal(score.searchQuery, undefined);
  assert.equal(calls.length, 3);
  assert.match(JSON.stringify(calls[2].contents), /主配器/);
  assert.doesNotMatch(JSON.stringify(calls.map(c => c.contents)), /铁链|英文核心搜索词/);
});

test('one text-only repair can only edit flagged IDs and preserves valid siblings', async () => {
  const { calls, promise } = simulate(plan(pop, bad), () => ({ layers: [{ ...bad, hit: .4 }, { ...pop, role: '覆盖' }, { ...pop, layerId: 'extra' }] }));
  const result = await promise;
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify(calls[3].contents), /小气泡轻弹|mock-frame/);
  assert.equal(calls[3].audioWav, undefined);
  assert.deepEqual(result.events[0].layers, [pop, { ...bad, hit: .4 }]);
});

test('repair timeout retains valid layers and skips dependent tails', async () => {
  const { promise } = simulate(plan(pop, bad, { ...pop, layerId: 'tail', role: '尾声', sourceLayerId: 'bell' }),
    () => { throw Object.assign(new Error(), { status: 504 }); });
  const result = await promise;
  assert.deepEqual(result.events[0].layers, [pop]);
  assert.deepEqual(result.recovery, { reason: 'timeout', skipped: ['铃声', '尾声'] });
});

test('cyclic and orphaned references are excluded without dropping independent events', () => {
  const draft = inspectPlan(JSON.stringify(plan(pop, { ...pop, layerId: 'a', sourceLayerId: 'b' },
    { ...pop, layerId: 'b', sourceLayerId: 'a' }, { ...pop, layerId: 'c', sourceLayerId: 'missing' })), 15.04, scope, [0], '');
  assert.equal(draft.problems.length, 3);
  assert.deepEqual(draft.finish('invalid').events[0].layers, [pop]);
});

test('studio effects recover sound metadata but never guess an onset or turn an empty ID into audio', () => {
  const draft = inspectPlan(JSON.stringify(plan(
    { layerId: 'paws', attack: 0, tailEnd: 2, description: '爪子轻踩，草叶摩擦', searchQuery: 'paws '.repeat(24) },
    { layerId: 'wool', actionEnd: 3, searchQuery: 'wool rub' },
    { layerId: 'empty', attack: 1, tailEnd: 2 },
    { layerId: 'outside', attack: 16, tailEnd: 18, role: '越界' },
  )), 15, scope, [0], '', undefined, 'CG');
  assert.match(draft.problems[0].issue!, /attack/);
  assert.equal(draft.problems.length, 3);
  draft.applyRepairs(JSON.stringify({ layers: [{ layerId: 'wool', attack: 1 }] }));
  const result = draft.finish('invalid');
  assert.deepEqual(result.events[0].layers.map(l => [l.role, l.attack, l.actionEnd, l.tailEnd, l.searchQuery]),
    [['爪子轻踩', 0, 2, 2, undefined], ['wool rub', 1, 3, 3, 'wool rub']]);
  assert.equal(result.recovery?.skipped.length, 2);
});

test('all-invalid plans distinguish format, timeout, gateway and hard stops', async () => {
  await assert.rejects(simulate(plan(bad), () => ({ layers: [bad] })).promise, { status: 422, code: 'VIDEO_PLAN_INVALID_RESULT' });
  for (const [status, code] of [[504, 'VIDEO_PLAN_REPAIR_TIMEOUT'], [502, 'VIDEO_PLAN_REPAIR_UNAVAILABLE']] as const) {
    await assert.rejects(simulate(plan(bad), () => { throw Object.assign(new Error(), { status }); }).promise, { status, code });
  }
  await assert.rejects(simulate(plan(pop, bad), () => { throw Object.assign(new Error(), { status: 429 }); }).promise, { status: 429 });
  const controller = new AbortController();
  await assert.rejects(simulate(plan(pop, bad), () => controller.abort(), scope, controller).promise, { name: 'AbortError' });
});

test('invalid envelope gets one reconstruction from existing observations, silent footage stays silent', async () => {
  const { calls, promise } = simulate({}, () => plan(pop));
  assert.deepEqual((await promise).events[0].layers, [pop]);
  assert.equal(calls.length, 4);
  assert.match(String(calls[3].contents), /图标出现/);
  const silent = simulate({ ...plan(), events: [] });
  assert.deepEqual((await silent.promise).events, []);
  assert.equal(silent.calls.length, 3);
});
