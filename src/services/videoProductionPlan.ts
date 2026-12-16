export const VIDEO_PRODUCTION_PLAN_ENDPOINT = '/api/video/analyze/production-plan';
export const VIDEO_PRODUCTION_WORKFLOW_ENDPOINT = '/api/video/production';
export const PRODUCTION_CONVERSATION_ENDPOINT = `${VIDEO_PRODUCTION_WORKFLOW_ENDPOINT}/conversation`;

export interface VideoProductionScope {
  music: boolean;
  soundEffects: boolean;
  voiceOver: boolean;
  originalAudio: boolean;
}

export type VideoProductionTracks = Pick<VideoProductionScope, 'music' | 'soundEffects' | 'voiceOver'>;
export const DEFAULT_VIDEO_PRODUCTION_TRACKS: VideoProductionTracks = { music: true, soundEffects: true, voiceOver: false };

export const GIFT_PRODUCTION_RULE_VERSION = 'museflow-2026-12-14';
const giftOverview = `按礼物动效的制作方法设计，执行 MuseFlow 制作规则。先完整看一遍，用一句话交代角色、场景、动作及结尾观感。按实际镜头找进入、推进、重点、回落，缺少阶段时不补造。全片只设一个主要听觉高潮，标明给主动作留的空间。材质、体量、距离和空间跟随实际场景。`;
const giftEffects = `
环境、行进和持续动力有画面依据时，可从片头或镜头内持续，起伏随画面推进，静态装饰可留白。主动作之后复看转身、衣料、接触、画边与回切，只添有依据且承担独立职责的声音。画面依据、合理推断和待复核落点分开记。先粗看，在快动作、接触、切镜和停止前后密取帧，证据不足时记录区间。每层完整写出动作、材质、重量、速度、距离、起伏、结束方式及排除项。
链条画面只在有对应动作时区分拖拽成形、链节受力收紧、门体受力与停住后的余响。重型铁链应排除轻小饰链。空间余响按需关联主体层，声音停止后只留衰减，避免添加新的起音。
音效：典型 4–12 秒短片以 3–5 个真实的主要触发点为参考，动作更少就少做。用关键帧对齐接触、撞击、落脚或揭晓。同一动作的连续变化归为一个事件，只有预备、主体、材质或尾响承担不同功能时才分层。高潮突出一个主体，辅助层服务它，收尾留出余响。按可见材质制作，不添加画面里没有的金币、奖励或配饰声。
`;
const giftMusic = `配乐：作为一条连贯的纯配乐，用配器和力度形成出场、铺垫、高潮与收尾。典型短片最多两个乐句阶段，不足 5 秒优先一个完整乐句。质感跟画面走，挑一套最合适的音乐方向自动制作。BGM 优先规划成一段，起点及自然收尾覆盖所需画面区间。在主体击点、揭晓或奖励反馈的瞬间收低鼓点和密度，让音效出头。乐句可在击点前蓄势、击点后释放，避免音乐自己再加一个重击或模拟动作音效。`;
export const giftProductionRequirements = (scope: VideoProductionScope) =>
  [giftOverview, scope.soundEffects && giftEffects.trim(), scope.music && giftMusic].filter(Boolean).join('\n');

export interface VideoSoundLayer {
  layerId: string;
  priority: 'core' | 'support';
  trackType?: 'bgm' | 'sfx' | 'dubbing';
  exportRole?: 'background' | 'score' | 'ambience' | 'effect';
  role: string;
  attack: number;
  hit: number | null;
  actionEnd: number;
  tailEnd: number;
  searchQuery?: string;
  sourceLayerId?: string;
  requirement: string;
  exclude: string[];
  dialogue?: string;
  dubbingEmotion?: import('./videoDubbingEmotion').VideoDubbingEmotion;
  languageCode?: string;
  fallback?: string;
  targetClipId?: string;
  singleFootstep?: boolean;
}

export interface VideoSoundEvent {
  eventId: string;
  picture: string;
  evidenceTimes?: number[];
  timingUncertainty?: string;
  layers: VideoSoundLayer[];
}

export interface VideoProductionPlan {
  recovery?: { skipped: string[]; reason: 'invalid' | 'timeout' | 'unavailable' };
  ruleVersion?: string;
  schemaVersion: 1;
  exampleOnly?: boolean;
  videoDuration: number;
  scope: VideoProductionScope;
  soundDirection: string;
  timingBasis: string;
  phases: { start: number; end: number; focus: string }[];
  events: VideoSoundEvent[];
}

/** Feed the music model the same visual beats and sound-effect hit points used by the timeline. */
export function withGiftMusicCues(plan: VideoProductionPlan, loopBeds = false): VideoProductionPlan {
  if (!plan.scope.music) return plan;
  const coreEvents = plan.events.flatMap(event => {
    const coreEffects = event.layers.filter(layer => (layer.trackType ?? 'sfx') === 'sfx' && layer.priority === 'core' && !layer.sourceLayerId);
    const main = coreEffects.find(layer => layer.hit !== null) ?? coreEffects[0];
    return main ? [{ time: main.hit ?? main.attack, role: main.role }] : [];
  }).sort((a, b) => a.time - b.time);

  return { ...plan, events: plan.events.map(event => ({ ...event, layers: event.layers.map(layer => {
    if (layer.trackType !== 'bgm' || (loopBeds && layer.exportRole !== 'score')) return layer;
    const localTime = (time: number) => `${(time - layer.attack).toFixed(2)} 秒`;
    const end = Math.min(layer.tailEnd, plan.videoDuration);
    const phases = plan.phases.filter(phase => phase.start < end && phase.end > layer.attack).slice(0, 8).map(phase =>
      `${localTime(Math.max(phase.start, layer.attack))}至${localTime(Math.min(phase.end, end))} ${phase.focus.slice(0, 60)}`);
    const hits = coreEvents.filter(cue => cue.time >= layer.attack && cue.time < end).slice(0, 8).map(cue =>
      `${localTime(cue.time)} ${cue.role.slice(0, 32)}`);
    const arrangement = [
      '按一条连贯的纯配乐制作，按画面发展铺垫和释放，末尾自然收束。以下时间从这段配乐开头计算。',
      phases.length ? `画面段落 ${phases.join('、')}。` : '',
      hits.length ? `主音效落点 ${hits.join('、')}。在这些时刻给主体音效留空间，降低鼓点和配器密度，避免叠加相似重击。` : '',
    ].filter(Boolean).join('\n');
    return { ...layer, requirement: `${layer.requirement.slice(0, 1800 - arrangement.length - 1)}\n${arrangement}` };
  }) })) };
}

const text = { type: 'string', minLength: 1, maxLength: 1800 };
const number = { type: 'number', minimum: 0 };
const id = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' };
const object = <T extends Record<string, object>>(properties: T, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const list = <T extends object>(items: T, maxItems: number) => ({ type: 'array', items, maxItems });
const EVENT_LIMIT = 60;
export const LAYERS_PER_EVENT = 12;
export const MAX_PRODUCTION_LAYERS = 100;

const layerProperties = {
  layerId: id, priority: { enum: ['core', 'support'] }, trackType: { enum: ['bgm', 'sfx', 'dubbing'] },
  exportRole: { enum: ['background', 'score', 'ambience', 'effect'] },
  role: text, attack: number, hit: { type: ['number', 'null'], minimum: 0 }, actionEnd: number, tailEnd: number,
  searchQuery: { ...text, maxLength: 80 }, sourceLayerId: id, requirement: text, exclude: list(text, 8),
  dialogue: text, dubbingEmotion: { type: 'string', maxLength: 24 }, languageCode: { type: 'string', maxLength: 16 }, fallback: text, targetClipId: { type: 'string', maxLength: 150 },
  singleFootstep: { type: 'boolean' },
};

export const videoProductionPlanSchema = object({
  soundDirection: text,
  timingBasis: text,
  phases: { ...list(object({ start: number, end: number, focus: text }), 12), minItems: 1 },
  events: list(object({ eventId: id, picture: text, evidenceTimes: list(number, 12), timingUncertainty: text,
    layers: { ...list(object(layerProperties, ['layerId', 'priority', 'role', 'attack', 'hit', 'actionEnd', 'tailEnd', 'requirement', 'exclude']), LAYERS_PER_EVENT), minItems: 1 },
  }, ['eventId', 'picture', 'layers']), EVENT_LIMIT),
});

type RecognizedSubtitle = { text?: unknown; subtitleStartTime?: unknown; subtitleEndTime?: unknown; speaker?: unknown };

export function withSubtitleDubbing(plan: VideoProductionPlan, subtitles: readonly RecognizedSubtitle[], previous = plan) {
  const wasRecognized = (layer: VideoSoundLayer) => layer.trackType === 'dubbing' && layer.layerId.startsWith('subtitle-cue-');
  const previousCues = previous.events.flatMap(event => event.layers.filter(wasRecognized));
  const events = plan.events.map(event => ({ ...event, layers: event.layers.filter(layer => !wasRecognized(layer)) }))
    .filter(event => event.layers.length);
  const knownIds = new Set(events.flatMap(event => [event.eventId, ...event.layers.map(layer => layer.layerId)]));
  const layers: VideoSoundLayer[] = [];
  const recognized = new Set<string>();
  for (const cue of subtitles) {
    const { subtitleStartTime: start, subtitleEndTime: end } = cue;
    const dialogue = typeof cue.text === 'string' ? cue.text.trim() : '';
    if (!dialogue || typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)
      || start < 0 || end <= start || end > plan.videoDuration + .001) continue;
    const actionEnd = Math.min(end, plan.videoDuration);
    if (actionEnd <= start) continue;
    const timingId = `subtitle-cue-${Math.round(start * 1000)}-${Math.round(actionEnd * 1000)}`;
    if (recognized.has(timingId)) continue;
    recognized.add(timingId);
    const exact = previousCues.find(layer => layer.layerId === timingId);
    const overlapping = exact ?? previousCues.find(layer => layer.dialogue === dialogue && !knownIds.has(layer.layerId)
      && Math.min(actionEnd, layer.actionEnd) - Math.max(start, layer.attack) >= .5 * Math.max(actionEnd - start, layer.actionEnd - layer.attack));
    const layerId = overlapping?.layerId ?? timingId;
    if (knownIds.has(layerId)) continue;
    knownIds.add(layerId);
    const speaker = typeof cue.speaker === 'string' && cue.speaker !== 'unknown' ? cue.speaker.trim() : '';
    layers.push({ layerId, trackType: 'dubbing', priority: 'core', role: `字幕配音 ${layers.length + 1}`,
      attack: start, hit: null, actionEnd, tailEnd: actionEnd, dialogue,
      requirement: speaker ? `按字幕时间朗读。角色：${speaker}` : '按字幕时间朗读。', exclude: [] });
  }
  if (!layers.length) return plan;
  for (let index = 0; index < layers.length; index += LAYERS_PER_EVENT) {
    const group = layers.slice(index, index + LAYERS_PER_EVENT);
    let eventId = `subtitle-group-${index}`;
    while (knownIds.has(eventId)) eventId += '-dub';
    knownIds.add(eventId);
    events.push({ eventId, picture: '画面字幕', layers: group });
  }
  return verifyDubbingPlan({ ...plan, events });
}

export function verifyDubbingPlan(plan: VideoProductionPlan) {
  const { events } = plan;
  if (events.length > EVENT_LIMIT || events.reduce((count, event) => count + event.layers.length, 0) > MAX_PRODUCTION_LAYERS) {
    throw Object.assign(new Error('声音层超过单个计划的容量，请分段制作。'), { status: 422, code: 'VIDEO_CONVERSATION_LAYER_LIMIT' });
  }
  events.sort((a, b) => Math.min(...a.layers.map(layer => layer.attack)) - Math.min(...b.layers.map(layer => layer.attack)));
  return verifyVideoProductionTiming({ ...plan, scope: { ...plan.scope, voiceOver: true }, events });
}

export function validSoundTiming(layer: VideoSoundLayer, duration: number) {
  const inRange = (value: number) => Number.isFinite(value) && value >= 0 && value <= duration;
  return inRange(layer.attack) && inRange(layer.actionEnd) && inRange(layer.tailEnd)
    && layer.attack <= layer.actionEnd && layer.actionEnd <= layer.tailEnd && layer.attack < layer.tailEnd
    && (layer.hit === null || (inRange(layer.hit) && layer.hit >= layer.attack && layer.hit <= layer.actionEnd));
}

export function verifyVideoProductionTiming(plan: VideoProductionPlan) {
  const duration = plan.videoDuration;
  const inRange = (value: number) => Number.isFinite(value) && value >= 0 && value <= duration;
  const eventIds = new Set<string>();
  const layerIds = new Set<string>();
  const allowed = { bgm: plan.scope.music, sfx: plan.scope.soundEffects, dubbing: plan.scope.voiceOver };
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('视频时长无效。');
  if (plan.phases.some((phase, index) => !inRange(phase.start) || !inRange(phase.end) || phase.end <= phase.start
    || (index > 0 && phase.start < plan.phases[index - 1].end))) throw new Error('声音阶段的时间范围无效。');
  for (const event of plan.events) {
    if (eventIds.has(event.eventId) || event.evidenceTimes?.some(time => !inRange(time))) throw new Error('动作标识或证据时间无效。');
    eventIds.add(event.eventId);
    for (const layer of event.layers) {
      if (layerIds.has(layer.layerId) || !allowed[layer.trackType ?? 'sfx'] || !validSoundTiming(layer, duration)) {
        throw new Error(`声音层「${layer.role}」的范围或对点无效。`);
      }
      layerIds.add(layer.layerId);
    }
  }
  const layers = new Map(plan.events.flatMap(event => event.layers.map(layer => [layer.layerId, layer] as const)));
  for (const layer of layers.values()) {
    const visited = new Set([layer.layerId]);
    let source = layer.sourceLayerId;
    while (source) {
      if (visited.has(source) || !layers.has(source)) throw new Error(`声音层「${layer.role}」的派生来源无效。`);
      visited.add(source);
      source = layers.get(source)?.sourceLayerId;
    }
  }
  return plan;
}
