import { studioLoopSeconds, usesLoopBeds } from './studioCategories';
import type { VideoProductionPlan, VideoSoundLayer } from './videoProductionPlan';

// Older projects retained only the role and time span of a rejected score. Rebuild
// that brief on explicit retry, keeping the picture observations for the music model.
export function restoreSkippedScore(plan: VideoProductionPlan, category: unknown) {
  if (!plan.scope.music || !plan.recovery || plan.events.some(e => e.layers.some(l => l.trackType === 'bgm'))) return plan;
  const rejected = plan.recovery.skipped.find(line => /配乐|音乐|\bbgm\b/i.test(line) && line.includes('/searchQuery maxLength'));
  if (!rejected) return plan;
  const role = rejected.split('（')[0].trim() || '全片配乐';
  const remaining = plan.recovery.skipped.filter(line => line !== rejected);
  const id = 'recovered-score';
  if (plan.events.some(e => e.eventId === id || e.layers.some(l => l.layerId === id))) return plan;
  const layer: VideoSoundLayer = { layerId: id, trackType: 'bgm', priority: 'core', role,
    exportRole: usesLoopBeds(category) ? 'background' : 'score', attack: 0, hit: null,
    actionEnd: plan.videoDuration, tailEnd: plan.videoDuration, requirement: `${role}，按画面氛围、节奏和动作安排纯音乐，给对白及音效留位。`, exclude: ['人声'] };
  return arrangeStudioMusic({ ...plan, recovery: remaining.length ? { ...plan.recovery, skipped: remaining } : undefined,
    events: [...plan.events, { eventId: id, picture: plan.soundDirection, layers: [layer] }] }, category);
}

export function isStudioLoop(category: unknown, layer: VideoSoundLayer) {
  if (!usesLoopBeds(category) || layer.sourceLayerId || layer.singleFootstep) return false;
  if (layer.trackType === 'bgm') return layer.exportRole !== 'score';
  return (layer.trackType ?? 'sfx') === 'sfx' && (layer.exportRole === 'ambience' ||
    (!layer.exportRole && /环境声|环境音|环境氛围|底噪|\bambien(?:ce|t)\b/i.test(layer.role)));
}

// Whole-film scoring is one cue, even if the model described several musical phases.
// Only split at the music endpoint's limit, with evenly sized parts to avoid a tiny last cue.
export function arrangeStudioMusic(plan: VideoProductionPlan, category: unknown) {
  const music = plan.events.flatMap(e => e.layers.filter(l => l.trackType === 'bgm' && !l.targetClipId));
  if (!music.length) return plan;
  const beds = usesLoopBeds(category) ? music.filter(l => isStudioLoop(category, l)) : music;
  const used = new Set(plan.events.flatMap(e => e.layers.map(l => l.layerId)));
  const events = plan.events.map(event => ({ ...event, layers: event.layers.flatMap(layer => {
    if (!music.includes(layer)) return [layer];
    if (beds.includes(layer)) {
      if (layer !== beds[0]) return [];
      layer = { ...layer, attack: 0, hit: null, actionEnd: plan.videoDuration, tailEnd: plan.videoDuration,
        requirement: [...new Set(beds.map(l => l.requirement))].join('；').slice(0, 1800) };
    }
    if (isStudioLoop(category, layer)) return [layer];
    const length = layer.tailEnd - layer.attack;
    const parts = Math.ceil(length / 600);
    if (parts <= 1) return [layer];
    return Array.from({ length: parts }, (_, i) => {
      const attack = layer.attack + length * i / parts;
      const end = i === parts - 1 ? layer.tailEnd : layer.attack + length * (i + 1) / parts;
      let layerId = layer.layerId;
      if (i) {
        let n = i;
        do { layerId = `${layer.layerId.slice(0, 52)}-cue-${n++}`; } while (used.has(layerId));
        used.add(layerId);
      }
      return { ...layer, layerId, attack, hit: null, actionEnd: end, tailEnd: end,
        requirement: `全片第 ${i + 1}/${parts} 段，保持配器和节奏连贯，${i === parts - 1 ? '片尾收束' : '自然衔接后段'}。${layer.requirement}`.slice(0, 1800) };
    });
  }) })).filter(event => event.layers.length);
  return { ...plan, events };
}

export function studioScoreFilter(actual: number, target: number) {
  if (!(target > 0) || actual < target * .95) throw new Error('配乐长度不足。');
  const samples = Math.round(target * 48000);
  // Correct small shortfalls without changing pitch. Only pad the encoder's rounding remainder.
  const stretch = actual + .025 < target ? `atempo=${actual / target},` : '';
  const fade = actual > target + .025 ? `,afade=t=out:st=${Math.max(0, target - .15)}:d=${Math.min(.15, target)}` : '';
  return `aresample=48000,${stretch}apad=whole_len=${samples},atrim=end_sample=${samples}${fade}`;
}

// Wrap the tail over the head inside the file. At the actual file boundary the
// two samples are consecutive in the source, even when repeating a short bed.
export function studioLoopFilter(onset: number, decayEnd: number, music: boolean) {
  const rate = 48000;
  const available = Math.floor((decayEnd - onset) * rate) - 480;
  const total = studioLoopSeconds * rate;
  const overlap = Math.min(music ? 38400 : 72000, Math.floor(available / 6));
  const repeats = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16].find(n => total / n + overlap <= available);
  if (!repeats || (music && repeats > 2)) throw Object.assign(new Error('素材持续时间不足，无法制作循环。'), { status: 422 });
  const period = total / repeats;
  const start = Math.round(onset * rate) + Math.min(rate, Math.floor((available - period - overlap) / 2));
  return `[0:a:0]aresample=${rate},aformat=channel_layouts=stereo,atrim=start_sample=${start}:end_sample=${start + period + overlap},asetpts=PTS-STARTPTS,asplit=3[h][m][t];` +
    `[h]atrim=end_sample=${overlap},asetpts=PTS-STARTPTS,afade=t=in:ns=${overlap}:curve=qsin[head];` +
    `[m]atrim=start_sample=${overlap}:end_sample=${period},asetpts=PTS-STARTPTS[body];` +
    `[t]atrim=start_sample=${period},asetpts=PTS-STARTPTS,afade=t=out:ns=${overlap}:curve=qsin[tail];` +
    `[tail][head]amix=inputs=2:normalize=0[seam];` +
    `[body][seam]concat=n=2:v=0:a=1,volume=0.7,aloop=loop=${repeats - 1}:size=${period},atrim=end_sample=${total},asetpts=N/SR/TB[bed]`;
}
