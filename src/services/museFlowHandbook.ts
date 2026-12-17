import references from './museFlowReferences.json';
import type { StudioCategory } from './studioCategories';

// MuseFlow 2026-12-14. These are server-side design choices. Rendering, levels,
// duration and allowed operations remain the responsibility of the studio.
export const handbook: Record<StudioCategory, { observe: string; design: string; score: string }> = {
  游戏: {
    observe: '区分玩家操作、录屏噪声、状态切换与结果反馈。核对可重复的触发点、短时间连点、打断和重新进入。',
    design: '按触发对象和状态区分界面与场景声。高频操作短而清楚，允许中断，变体只改变力度和质感。胜负反馈语义对比，拾取与普通点击分清信息强度。需求中未展示的事件列为待核实，不虚构时间。',
    score: '按玩法状态选择律动和动机。稳定节拍上保留细微变化，为关键提示和语音留频段。可循环段按完整小节衔接和声、低音、节拍与残响。',
  },
  CG: {
    observe: '用一句话概括人物动机、冲突和结局。沿镜头标出听觉视角、焦点交接、景别变化、受力和停顿，分清运镜与主体运动。',
    design: '先排对白、环境和主动作，再按重心补呼吸、衣料、脚步和道具。区分持续受力与各次接触，跨镜延续同一材质和空间，转景时判断下一场是否先入声。',
    score: '按叙事转折改变配器、动机和张力。区分动作前铺垫与人物反应后进乐，避开对白词尾和主击点。动作仍在发展时保持乐句支撑，最终状态决定落句和释放。',
  },
  影视: {
    observe: '跟随人物表演和听觉视点，核对同期对白、气口、遮挡、画外声和镜头反打处的空间连续性。标出应保留的静默。',
    design: '优先对白清晰和真实环境底声。按景别、距离和遮挡选择干声与反射比例，跨镜用同一房间底色或合理声桥连接。衣料和道具贴合表演，避免重复已保留的同期动作。',
    score: '克制配器和节奏，依据表演和潜台词推进，在气口、停顿和对白词尾减薄织体。让环境承接转景，避免每次切镜都换乐句。',
  },
  礼物: {
    observe: '先找主题、情绪和贯穿的空间介质，再找显现、推进、主动作与回落。检查画面边缘、持续运动、定格和尾部。',
    design: '先核实主场景、首个焦点和片尾。持续介质独立于点状装饰，主动作留出唯一焦点，次重音错开退出。光效音高与音乐协调，静态装饰允许留白。完整礼物音乐约 -17、音效约 -16、全混约 -15 LUFS，单条短音效不套全片值。',
    score: '优先单首连续乐句，以主题音色贯穿出场、发展和回落。给主体揭示让出重音，主动作结束后保留原始释放，避免音效与旋律争抢同一高音。',
  },
  活动: {
    observe: '区分集合页与玩法页，按触发、过程、揭晓、退出识别状态。标记重复操作、提前打断和实际结果出现的时刻。',
    design: '过程与结果要能分辨，禁止提前揭晓。单抽、十连、概率提升、升级和普通点亮按信息强度区分，连点时控制累积和尾音。爆开可按受力、主体和散落拆解，避免听成升级。',
    score: '集合页舒展，玩法页增强节奏，给结果提示留出空间。按乐句和小节衔接低音、和声与残响，避免把录屏结束当作循环终点，接缝需连续三轮复听。',
  },
};

const techniques: [RegExp, string][] = [
  [/链条|锁链|铁链|巨链|链节|绞链|\bchains?\b/i, '按可见过程区分重链拖拽、逐次缠绕接触、绷紧及门体受力后的余响。重型动作排除轻饰链，优先换成长度与重量合适的源，避免加速短塞、复制延迟或只拉长淡出。'],
  [/落石|碎石|震动|震颤|崩塌/, '持续震动铺出受力过程，落石按各自接触和滚动衰减单独对点，避免整段只有一声冲击。'],
  [/脚步|迈步|走动|奔跑|落脚|步伐|footstep/i, '从重心和落脚确定步态，区分鞋底、地面、负重和距离。空旷场所分清近处触地和较晚的空间反射，脚部遮挡要注明估算。'],
  [/衣料|衣摆|裙摆|转身|旋转|披风|振翅/, '衣料或翼振跟随转动速度与景别，持续运动覆盖到实际停止。重心确实转移才补地面接触，避免每次摆动都叠相同掠过声。'],
  [/雪地|雪中|风雪|雪光|雪面|飘雪|下雪/, '分开持续冷空气、脚下压雪和稀疏反光，近景才突出细节。仅有雪光时不补造风暴或脚步。'],
  [/太轻|太薄|太弱|力度|重量|厚重|冲击|重击/, '力度不足先查起音和主体的相对位置。缺重量看低部受力，缺材质看中部运动，缺触点看高部细节。只针对缺口补层。'],
  [/尾音|收尾|尾巴|尾响|生硬|截断|余韵/, '保留接触点和主体，停止后留自然衰减。短淡出仅修边界，尾部已截断时换有完整释放的源，不凭空延长或再触发。'],
  [/听不清|遮蔽|盖住|压住|太响|听不到|抢戏/, '核对焦点时段的竞争声，先削减同时争抢的装饰或伴奏，按真实尾部恢复。仅调相关片段，避免整体推高或压低。'],
  [/远近|空间|远景|近景|靠近|远离|穿过|掠过/, '先用直达声、距离和亮度表达远近，再按空间选择早反射与尾部，移动方向结合景别，避免所有声源同样湿。'],
];

// A generic tag alone is insufficient evidence to borrow another scene's method.
const generic = new Set(['人物', '角色', '近景', '远景', '镜头', '画面', '环境', '动作', '运动', '持续运动', '音乐', '音效', '配乐', '展示', '转场', '结尾', '余韵', '待听评', '结构对照']);
const tagFrequency = new Map<string, number>();
for (const { tags } of references) for (const tag of tags) tagFrequency.set(tag, (tagFrequency.get(tag) ?? 0) + 1);

function giftExamples(query: string) {
  return references.map(({ id, tags, method }) => {
    const matches = tags.filter(tag => tag.length > 1 && query.includes(tag));
    const specific = matches.filter(tag => !generic.has(tag));
    const score = matches.length > 1 || specific.some(tag => method.includes(tag))
      ? specific.reduce((sum, tag) => sum + Math.min(4, tag.length) / Math.sqrt(tagFrequency.get(tag)!), 0) : 0;
    return { id, method, matches, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 2)
    .map(({ id, method, matches }) => `${id}（${matches.join('、')}）${method.length > 180 ? method.split(/[。；]/)[0].slice(0, 180) : method}`);
}

export function productionMethods(category: StudioCategory, query: string) {
  const selected = techniques.map(([pattern, text]) => ({ index: query.search(pattern), text }))
    .filter(item => item.index >= 0).sort((a, b) => a.index - b.index).slice(0, 5).map(item => item.text);
  return [...selected, ...(category === '礼物' ? giftExamples(query) : [])];
}
