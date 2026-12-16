import Ajv from 'ajv';
import { usesLoopBeds, type StudioCategory } from './studioCategories';
import { isStudioLoop } from './studioLoop';
import { GIFT_PRODUCTION_RULE_VERSION, MAX_PRODUCTION_LAYERS, validSoundTiming, verifyVideoProductionTiming,
  videoProductionPlanSchema, type VideoProductionPlan, type VideoProductionScope, type VideoSoundEvent, type VideoSoundLayer } from './videoProductionPlan';

const ajv = new Ajv({ strict: false, removeAdditional: true });
const validatePlan = ajv.compile(videoProductionPlanSchema);
const events = videoProductionPlanSchema.properties.events;
const layers = events.items.properties.layers;
const validateLayer = ajv.compile<VideoSoundLayer>(layers.items);
const validatePhase = ajv.compile<VideoProductionPlan['phases'][number]>(videoProductionPlanSchema.properties.phases.items);
type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {};
const text = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 1800) : fallback;
const seconds = (value: unknown) => typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;

export function planningSchema(scope: VideoProductionScope) {
  const types = [...(scope.soundEffects ? ['sfx'] : []), ...(scope.music ? ['bgm'] : []), ...(scope.voiceOver ? ['dubbing'] : [])];
  const schema = structuredClone(videoProductionPlanSchema);
  const item = schema.properties.events.items.properties.layers.items;
  item.properties.trackType.enum = types;
  item.required.push('trackType');
  return { schema, types, item };
}

function uniqueId(value: unknown, fallback: string, used: Set<string>) {
  const base = (typeof value === 'string' && value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 64)) || fallback;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base.slice(0, 58)}-${n}`;
  used.add(id);
  return id;
}

// The renderer joins exclusions with this same separator. Pack overflow without
// dropping a late constraint or coercing malformed values into valid text.
function normalizeExclusions(value: unknown) {
  if (value == null) return [];
  if (typeof value === 'string') value = [value];
  if (!Array.isArray(value)) return value;
  const words = [...new Set(value.map(v => typeof v === 'string' ? v.trim() : v).filter(v => v !== '' && v != null))];
  const { maxItems, items } = layers.items.properties.exclude;
  if (words.length <= maxItems || !words.every(word => typeof word === 'string')) return words;
  const groups: string[] = [];
  for (const word of words) {
    const last = groups.length - 1;
    if (last >= 0 && groups[last].length + 1 + word.length <= items.maxLength) groups[last] += `、${word}`;
    else groups.push(word);
  }
  return groups;
}

// Edit drafts may refer to one another, including forward references. Only
// rewrite local IDs. IDs of existing clips and tracks must remain exact.
export function normalizeRevisionEvents(draft: VideoSoundEvent[]) {
  const eventIds = new Set<string>(), layerIds = new Set<string>();
  const aliases = new Map<string, string>();
  const pending: VideoSoundLayer[] = [];
  for (const [index, event] of draft.entries()) {
    if (!Array.isArray(event?.layers)) continue;
    event.eventId = uniqueId(event.eventId, `event-${index + 1}`, eventIds);
    for (const layer of event.layers) {
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
      const original = layer.layerId;
      layer.layerId = uniqueId(original, `layer-${pending.length + 1}`, layerIds);
      if (typeof original === 'string' && original.trim()) {
        if (aliases.has(original)) aliases.set(original, ''); // ambiguous references must fail validation
        else aliases.set(original, layer.layerId);
      }
      layer.hit ??= null;
      layer.exclude = normalizeExclusions(layer.exclude) as string[];
      pending.push(layer);
    }
  }
  for (const layer of pending) if (typeof layer.sourceLayerId === 'string') {
    layer.sourceLayerId = aliases.get(layer.sourceLayerId) ?? '';
  }
}

// These are picture coordinates. Loop length belongs only to the asset renderer.
export function fitStudioTiming(raw: Raw | VideoSoundLayer, duration: number, category: StudioCategory, wholeScore: boolean) {
  if (raw.trackType === 'bgm' && wholeScore && !usesLoopBeds(category)) {
    Object.assign(raw, { attack: 0, hit: null, actionEnd: duration, tailEnd: duration });
    return;
  }
  if (typeof raw.attack !== 'number' || raw.attack < 0 || raw.attack >= duration) return;
  const loop = isStudioLoop(category, raw as VideoSoundLayer);
  if (loop && raw.trackType === 'bgm' && wholeScore) {
    Object.assign(raw, { attack: 0, hit: null, actionEnd: duration, tailEnd: duration });
    return;
  }
  if (loop && typeof raw.actionEnd === 'number' && raw.actionEnd > duration) raw.actionEnd = duration;
  if (loop && typeof raw.tailEnd === 'number' && raw.tailEnd > duration) raw.tailEnd = duration;
  if (loop && typeof raw.hit === 'number' && raw.hit > duration) raw.hit = null;
}

function normalizeLayer(raw: Raw, duration: number, types: string[], category?: StudioCategory, picture = '') {
  for (const key of Object.keys(raw)) if (raw[key] == null || (typeof raw[key] === 'string' && !raw[key].trim())) delete raw[key];
  if (typeof raw.trackType === 'string') raw.trackType = raw.trackType.trim().toLowerCase();
  raw.trackType ??= types.length === 1 ? types[0] : undefined;
  // Full-film planning only adds material. Replacement IDs belong to the edit planner.
  if (category) delete raw.targetClipId;
  if (category && raw.trackType === 'bgm' && text(raw.requirement, '')) {
    raw.role ??= '全片配乐';
    raw.priority ??= 'core';
    raw.attack ??= 0;
  }
  if (category && raw.trackType === 'sfx') {
    // Recover metadata only from the model's sound brief. A picture or an ID alone
    // is not evidence of a sound, and a missing attack must still be reviewed.
    const description = text(raw.requirement, text(raw.description, text(raw.soundDescription, '')));
    const query = text(raw.searchQuery, '');
    const role = text(raw.role, text(raw.name, text(raw.sound, '')));
    const label = role || description.split(/[，。；、\n]/)[0].slice(0, 48) || query.slice(0, 48);
    if (label) {
      raw.role = label;
      raw.requirement = description || [role || query, picture].filter(Boolean).join('，').slice(0, 1800);
      raw.priority ??= raw.sourceLayerId || raw.exportRole === 'ambience' ? 'support' : 'core';
    }
    if (!query || query.length > 80) delete raw.searchQuery;
    raw.actionEnd ??= raw.tailEnd;
    raw.tailEnd ??= raw.actionEnd;
  }
  if (raw.trackType === 'bgm' || raw.trackType === 'dubbing') {
    delete raw.sourceLayerId;
    delete raw.searchQuery;
  }
  raw.hit ??= null;
  raw.exclude = normalizeExclusions(raw.exclude);
  for (const key of ['attack', 'hit', 'actionEnd', 'tailEnd']) {
    const t = seconds(raw[key]);
    if (typeof t === 'number') raw[key] = t < 0 && t >= -.05 ? 0 : t;
  }
  if (category) fitStudioTiming(raw, duration, category, true);
  // A natural decay can extend beyond the cut. Never relocate an off-screen attack.
  if (typeof raw.tailEnd === 'number') raw.tailEnd = Math.min(raw.tailEnd, duration);
  if (typeof raw.actionEnd === 'number' && raw.actionEnd > duration && raw.actionEnd <= duration + .05) raw.actionEnd = duration;
  if (typeof raw.actionEnd === 'number' && typeof raw.attack === 'number') {
    if (typeof raw.hit === 'number' && raw.hit >= raw.attack - .05 && raw.hit <= raw.actionEnd + .05)
      raw.hit = Math.max(raw.attack, Math.min(raw.hit, raw.actionEnd));
    if (typeof raw.tailEnd === 'number' && raw.tailEnd < raw.actionEnd && raw.tailEnd >= raw.actionEnd - .05) raw.tailEnd = raw.actionEnd;
  }
  return raw;
}

type Slot = { event: VideoSoundEvent; id: string; raw: Raw; issue?: string };
export class PlanStructureError extends Error {}

/** Isolate bad layers before asking for corrections. Only server-assigned IDs can be patched. */
export function inspectPlan(textResult: string, duration: number, scope: VideoProductionScope, frameTimes: number[], direction: string, preset?: 'gift', category?: StudioCategory) {
  const input = record(JSON.parse(textResult));
  if (!Array.isArray(input.events) || input.events.length > events.maxItems) throw new PlanStructureError('events');
  const { types, item } = planningSchema(scope);
  const soundDirection = text(input.soundDirection, text(direction, '按画面动作安排声音'));
  const phases = (Array.isArray(input.phases) ? input.phases : []).flatMap(value => {
    const phase = record(value);
    phase.start = seconds(phase.start);
    phase.end = seconds(phase.end);
    if (!validatePhase(phase) || phase.start >= duration || phase.end <= phase.start) return [];
    phase.end = Math.min(phase.end, duration);
    return [phase];
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < phases.length; i++) phases[i - 1].end = Math.min(phases[i - 1].end, phases[i].start);
  const usablePhases = phases.filter(p => p.end > p.start);
  const eventIds = new Set<string>(), layerIds = new Set<string>();
  const aliases = new Map<string, string>();
  const slots: Slot[] = [];
  const plannedEvents: VideoSoundEvent[] = [];
  for (const [index, value] of input.events.entries()) {
    const entry = record(value);
    const event: VideoSoundEvent = { eventId: uniqueId(entry.eventId, `event-${index + 1}`, eventIds),
      picture: text(entry.picture, text(direction, '待复核画面')), layers: [] };
    if (entry.timingUncertainty) event.timingUncertainty = text(entry.timingUncertainty, '落点待复核');
    if (Array.isArray(entry.evidenceTimes) && entry.evidenceTimes.length) {
      const observed = new Set<number>();
      for (const raw of entry.evidenceTimes) {
        const time = seconds(raw);
        const nearest = typeof time === 'number' && frameTimes.length
          ? frameTimes.reduce((a, b) => Math.abs(b - time) < Math.abs(a - time) ? b : a) : undefined;
        if (nearest !== undefined && nearest >= 0 && nearest <= duration && Math.abs(nearest - Number(time)) <= .035) observed.add(nearest);
        else event.timingUncertainty ||= '部分时间未对应实测帧，落点需对画确认。';
      }
      event.evidenceTimes = [...observed].sort((a, b) => a - b).slice(0, 12);
    }
    plannedEvents.push(event);
    const group = Array.isArray(entry.layers) && entry.layers.length ? entry.layers : [{}];
    if (group.length > layers.maxItems) throw new PlanStructureError('layers');
    for (const value of group) {
      const raw = normalizeLayer(record(value), duration, types, category, text(entry.picture, ''));
      if (['sfx', 'bgm', 'dubbing'].includes(String(raw.trackType)) && !types.includes(String(raw.trackType))) continue;
      const id = uniqueId(raw.layerId, `layer-${slots.length + 1}`, layerIds);
      if (typeof raw.layerId === 'string' && !aliases.has(raw.layerId)) aliases.set(raw.layerId, id);
      raw.layerId = id;
      slots.push({ event, id, raw });
    }
  }
  if (slots.length > MAX_PRODUCTION_LAYERS || (!slots.length && input.events.length)) throw new PlanStructureError('scope-or-limit');
  for (const { raw } of slots) if (typeof raw.sourceLayerId === 'string') raw.sourceLayerId = aliases.get(raw.sourceLayerId) ?? raw.sourceLayerId;
  function check() {
    const valid = new Map<string, VideoSoundLayer>();
    for (const slot of slots) {
      const { raw, id } = slot;
      slot.issue = undefined;
      if (!validateLayer(raw)) {
        const error = validateLayer.errors?.[0];
        slot.issue = error?.keyword === 'required' ? `缺少必填字段 ${error.params.missingProperty}`
          : `格式 ${error?.instancePath || '/'} ${error?.keyword}`;
      }
      else if (!types.includes(raw.trackType!)) slot.issue = '轨型无效';
      else if (!validSoundTiming(raw, duration)) slot.issue = '时间越界或顺序错误';
      else valid.set(id, raw);
    }
    for (const slot of slots) {
      const seen = new Set([slot.id]);
      let source = valid.get(slot.id)?.sourceLayerId;
      while (source) {
        if (seen.has(source) || !layerIds.has(source)) { slot.issue = '来源不存在或循环引用'; break; }
        seen.add(source);
        source = valid.get(source)?.sourceLayerId;
      }
    }
    return slots.filter(slot => slot.issue);
  }
  const bad = check();
  const repairSchema = { type: 'object', additionalProperties: false, required: ['layers'],
    properties: { layers: { type: 'array', maxItems: bad.length, items: item } } };
  function applyRepairs(result: string) {
    const fixes = record(JSON.parse(result)).layers;
    if (!Array.isArray(fixes)) return;
    const byId = new Map(bad.map(slot => [slot.id, slot]));
    for (const value of fixes) {
      const fix = record(value);
      const slot = typeof fix.layerId === 'string' && byId.get(fix.layerId);
      if (!slot) continue;
      if (types.includes(String(slot.raw.trackType))) fix.trackType = slot.raw.trackType;
      const merged = { ...slot.raw, ...fix };
      if (slot.issue === '来源不存在或循环引用' && !('sourceLayerId' in fix) && validateLayer({ ...fix })) delete merged.sourceLayerId;
      slot.raw = normalizeLayer(merged, duration, types, category, slot.event.picture);
      byId.delete(slot.id);
    }
  }
  function finish(reason: NonNullable<VideoProductionPlan['recovery']>['reason']) {
    check();
    const remaining = new Set(slots.filter(s => !s.issue).map(s => s.id));
    // Dependents of an unrepaired layer cannot be produced independently.
    let changed = true;
    while (changed) {
      changed = false;
      for (const { raw, id } of slots) if (raw.sourceLayerId && !remaining.has(String(raw.sourceLayerId)) && remaining.delete(id)) changed = true;
    }
    const skipped: string[] = [];
    for (const event of plannedEvents) event.layers = [];
    for (const { event, raw, id } of slots) {
      if (remaining.has(id) && validateLayer(raw)) event.layers.push(raw);
      else skipped.push(describe(raw, id));
    }
    const payload = { soundDirection, timingBasis: text(input.timingBasis, '原视频帧时间'),
      phases: usablePhases.length && usablePhases.length <= 12 ? usablePhases : [{ start: 0, end: duration, focus: soundDirection }],
      events: plannedEvents.filter(event => event.layers.length) };
    if ((!remaining.size && skipped.length) || !validatePlan(payload)) throw new PlanStructureError('invalid-plan');
    return verifyVideoProductionTiming({ ...payload, schemaVersion: 1, videoDuration: duration, scope,
      ...(preset === 'gift' ? { ruleVersion: GIFT_PRODUCTION_RULE_VERSION } : {}),
      ...(skipped.length ? { recovery: { skipped, reason } } : {}) });
  }
  function describe(raw: Raw, id: string) {
    const role = text(raw.role, id).slice(0, 48);
    if (!category) return role;
    const time = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? String(+v.toFixed(3)) : '?';
    const issue = slots.find(s => s.id === id)?.issue ?? '来源层不可用';
    return `${role}（${time(raw.attack)}–${time(raw.tailEnd)} 秒，${issue}）`;
  }
  return { repairSchema, applyRepairs, finish, ids: [...layerIds],
    rejected: () => slots.filter(s => s.issue).map(s => describe(s.raw, s.id)),
    problems: bad.map(s => ({ picture: s.event.picture, evidenceTimes: s.event.evidenceTimes, issue: s.issue, layer: s.raw })) };
}
