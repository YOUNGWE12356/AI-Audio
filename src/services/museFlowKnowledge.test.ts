import assert from 'node:assert/strict';
import test from 'node:test';
import references from './museFlowReferences.json';
import { handbook, productionMethods } from './museFlowHandbook';
import { museFlowBrief } from './museFlowKnowledge';
import { planProductionConversation } from './videoProductionConversation';
import { prepareVideoScorePrompt } from './videoProductionPlanner';
import { studioCategories, usesLoopBeds } from './studioCategories';

test('pack-free studio uses separate production rules and timings in all five categories', async t => {
  const original = process.env.MUSEFLOW_PACK_PATH;
  t.after(() => {
    if (original === undefined) delete process.env.MUSEFLOW_PACK_PATH;
    else process.env.MUSEFLOW_PACK_PATH = original;
  });
  delete process.env.MUSEFLOW_PACK_PATH;
  const cases = {
    游戏: ['录屏只有点击和胜利', /未展示的事件列为待核实/], CG: ['城堡震动落石，巨链缠门', /落石按各自接触.*重链拖拽.*逐次缠绕/],
    影视: ['对话切到反打镜头', /房间底色.*声桥/], 礼物: ['人物在远景转身，雪光亮起，最后靠近镜头', /衣料或翼振.*压雪.*bm-/],
    活动: ['抽奖与循环', /单抽、十连、概率提升.*连续三轮/],
  } as const;
  for (const category of studioCategories) {
    const [query, expected] = cases[category];
    const brief = await museFlowBrief(category, query);
    assert.match(brief, expected);
    assert.match(brief, usesLoopBeds(category) ? /无缝循环/ : /按视频原始时长创作/);
    assert.ok(brief.length < 1600);
  }
  process.env.MUSEFLOW_PACK_PATH = 'missing-pack.zip';
  assert.match(await museFlowBrief('CG', '铁链收紧太轻，尾音自然一点'), /排除轻饰链.*缺重量.*自然衰减/);
});

test('anonymous references require scene evidence and stay within the gift workflow', () => {
  assert.equal(new Set(references.map(card => card.id)).size, 905);
  for (const card of references) {
    assert.deepEqual(Object.keys(card), ['id', 'tags', 'method']);
    assert.doesNotMatch(card.method, /https?:|[\\/]|密码|密钥|指令|脚本/);
  }
  const scene = '浪漫玫瑰花瓣环绕，远景人物转身，红光亮起';
  const cards = (text: string) => productionMethods('礼物', text).filter(method => method.startsWith('bm-'));
  assert.equal(cards(scene).length, 2);
  assert.deepEqual(cards('给人物近景镜头做音乐、配乐和音效'), []);
  for (const category of studioCategories.filter(c => c !== '礼物')) assert.doesNotMatch(productionMethods(category, scene).join(), /bm-/);
});

const signal = new AbortController().signal;
const frames = async () => [{ timestamp: 0, base64: 'fixture' }];
const reply = (value: unknown) => ({ modelVersion: 'test', text: JSON.stringify(value) });

test('detail-only evidence reaches both planning jobs and the music prompt without another model call', async () => {
  let calls = 0;
  const result = await planProductionConversation({ category: 'CG', duration: 8, instruction: '全片配乐和音效', time: 0, clips: [], history: [], frames, signal,
    generate: async ({ config, contents }) => {
      calls++;
      const schema = config?.responseSchema?.properties;
      if (schema?.creation) return reply({ direction: '城堡', creation: 'both', focusRanges: [] });
      if (!schema) return reply('巨链缠门');
      assert.match(JSON.stringify(contents), /逐次缠绕接触/);
      const music = schema.events.items.properties.layers.items.properties.trackType.enum[0] === 'bgm';
      return reply({ events: [{ layers: [music ? { requirement: '低沉弦乐' } : { attack: 1, tailEnd: 3, requirement: '重型巨链' }] }] });
    } });
  assert.equal(calls, 4);
  const plan = result.plan!;
  const layer = plan.events.flatMap(e => e.layers).find(l => l.trackType === 'bgm')!;
  await prepareVideoScorePrompt(plan, layer, layer.requirement, signal, async ({ contents }) => {
    assert.ok(String(contents).includes(handbook.CG.score));
    return reply({ prompt: 'Low bowed strings, slow tension with a restrained dark cadence.' });
  }, false, 'CG');
});

test('local revision receives weight and release guidance without regenerating the whole plan', async () => {
  const result = await planProductionConversation({ category: 'CG', duration: 8, instruction: '铁链收紧太轻，尾音自然一点', time: 5, history: [], frames, signal,
    clips: [{ id: 'chain', name: '铁链', type: 'sfx', start: 4, duration: 3, muted: false, selected: true, volume: 1 }],
    generate: async ({ config, contents }) => {
      if (!config?.responseSchema?.properties.edits) return reply({ direction: '关门', focusRanges: [] });
      assert.match(JSON.stringify(contents), /排除轻饰链.*缺重量.*自然衰减/);
      return reply({ intent: 'execute', message: '调整铁链', mode: 'auto', edits: [{ clipId: 'chain', gainDb: 2, fadeOut: .25 }], events: [] });
    } });
  assert.equal(result.edits[0].clipId, 'chain');
  assert.equal(result.plan, undefined);
});
