import type { VideoProductionPlan, VideoSoundLayer } from './videoProductionPlan';

export type ProductionMode = 'auto' | 'search' | 'generate';
export type ProductionAsset = {
  id: string;
  url: string;
  name: string;
  method: 'online_search' | 'ai_generation' | 'derived';
  duration: number;
  onset: number;
  peak: number;
  decayEnd: number;
  activeRmsDb?: number;
  sourceUrl?: string;
  sourceName?: string;
  license?: string;
  preview?: boolean;
  sourceAssetId?: string;
  loop?: boolean;
};

export type ProductionPlacement = {
  startTime: number;
  sourceOffset: number;
  duration: number;
  fadeIn: number;
  fadeOut: number;
  tailTrimmed: boolean;
  volume?: number;
  speed?: number;
};

export type ProductionVersion = {
  id: string;
  asset: ProductionAsset;
  placement: ProductionPlacement;
  review: 'pending' | 'confirmed' | 'rejected';
  note: string;
  voiceId?: string;
  dubbing?: ProductionDubbingSettings;
};

export type ProductionDubbingSettings = Pick<VideoSoundLayer, 'dialogue' | 'dubbingEmotion' | 'languageCode'> & {
  voiceId?: string;
  speed?: number;
};

export type ProductionLayerRun = {
  layerId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  assets?: ProductionAsset[];
  message?: string;
  code?: string;
};

export type ProductionRun = {
  requestId: string;
  attempt?: number;
  status: 'running' | 'completed' | 'failed';
  layers: ProductionLayerRun[];
  note: string;
};

export type ProductionMeasurement = {
  lufs: number | null;
  truePeak: number | null;
  duration: number;
  sampleRate: number;
  channels: number;
  bitrate: number;
};

export type ProductionDelivery = {
  audioUrl: string;
  videoUrl: string;
  targetLufs: number;
  audio: ProductionMeasurement;
  video: ProductionMeasurement;
};

/** Keep onset, the strongest signal window and decay as estimates separate from the plan. */
export function analyzeProductionSignal(samples: Buffer, rate = 16000) {
  const count = Math.floor(samples.length / 2);
  const window = Math.round(rate / 100);
  const levels: number[] = [];
  let max = 0;
  let peakIndex = 0;
  for (let start = 0; start < count; start += window) {
    let power = 0;
    const length = Math.min(window, count - start);
    for (let offset = 0; offset < length; offset++) {
      const value = samples.readInt16LE((start + offset) * 2) / 32768;
      power += value * value;
    }
    const rms = Math.sqrt(power / length);
    if (rms > max) { max = rms; peakIndex = levels.length; }
    levels.push(rms);
  }
  if (max < 0.0003) throw new Error('素材没有可检测的声音信号。');
  const onset = levels.findIndex(level => level >= Math.max(0.0003, max * .035)) / 100;
  let end = levels.length;
  while (end > peakIndex + 1 && levels[end - 1] < Math.max(0.0002, max * .006)) end--;
  const duration = count / rate;
  // A short transient is useful for sync but a poor guide to the level of a run of footsteps.
  // Measure 100 ms blocks within the active region, ignoring gaps between events.
  const blocks: number[] = [];
  for (let start = Math.round(onset * 100); start < end; start += 10) {
    const block = levels.slice(start, Math.min(end, start + 10));
    const rms = Math.sqrt(block.reduce((sum, value) => sum + value * value, 0) / block.length);
    if (rms >= max * .035) blocks.push(rms);
  }
  blocks.sort((a, b) => a - b);
  const activeRmsDb = 20 * Math.log10(blocks[Math.floor(blocks.length * .85)] ?? max);
  return { duration, onset, peak: peakIndex / 100, decayEnd: Math.min(duration, end / 100), activeRmsDb };
}

export function placeProductionAsset(layer: VideoSoundLayer, asset: ProductionAsset, videoDuration: number, speechSpeed?: number): ProductionPlacement {
  const speech = layer.trackType === 'dubbing';
  if (speech && speechSpeed !== undefined) {
    const startTime = layer.attack;
    const sourceOffset = Math.max(0, asset.onset);
    const speechDuration = Math.min(asset.duration, Math.max(asset.decayEnd + .06, asset.onset)) - sourceOffset;
    const available = Math.min(videoDuration, layer.actionEnd) - startTime;
    const speed = Math.max(.5, speechSpeed, speechDuration / available);
    if (!(speechDuration > 0 && available > 0) || !Number.isFinite(speed) || speed > 2) {
      throw new Error('这句配音放不进字幕时间。请缩短台词后重新生成。');
    }
    const duration = Math.min(available, speechDuration / speed);
    return { startTime, sourceOffset, duration, speed, fadeIn: Math.min(.008, duration / 4),
      fadeOut: Math.min(.035, duration / 4), tailTrimmed: false };
  }
  const alignPeak = layer.hit !== null && !speech && asset.method !== 'derived';
  const padding = speech ? 0 : .045;
  const anchor = alignPeak ? asset.peak : asset.onset;
  const target = alignPeak ? layer.hit! : layer.attack;
  const isolateFootstep = layer.singleFootstep === true && alignPeak;
  const initialOffset = Math.max(0, asset.onset - padding, isolateFootstep ? anchor - .08 : 0);
  const startTime = Math.max(0, target - (anchor - initialOffset));
  const sourceOffset = Math.max(0, initialOffset, anchor - target);
  const available = videoDuration - startTime;
  const naturalEnd = Math.min(asset.duration, Math.max(asset.decayEnd + .06, sourceOffset + .08));
  const isolatedEnd = anchor + Math.max(.12, Math.min(.32, layer.tailEnd - target));
  const desiredEnd = speech ? asset.duration : isolateFootstep ? Math.min(naturalEnd, isolatedEnd) : naturalEnd;
  const duration = Math.min(available, desiredEnd - sourceOffset);
  if (duration <= 0 || (speech && startTime + asset.duration > Math.min(videoDuration, layer.actionEnd) + .03)) {
    throw new Error(speech ? '配音超出对白窗口，请调整台词或在时间线上安排。' : '素材无法在画面内完整放入。');
  }
  const tailTrimmed = sourceOffset + duration + .02 < Math.min(asset.decayEnd, desiredEnd);
  return { startTime, sourceOffset, duration, fadeIn: Math.min(.008, duration / 4), fadeOut: Math.min(tailTrimmed ? .12 : .035, duration / 4), tailTrimmed };
}

function placeMusicWithCues(layer: VideoSoundLayer, asset: ProductionAsset, videoDuration: number): ProductionPlacement {
  // Music cues are relative to the first sample, so keep the introduction and its timing intact.
  const startTime = layer.attack;
  const duration = Math.min(asset.duration, Math.min(layer.tailEnd, videoDuration) - startTime);
  if (!(duration > 0)) throw new Error('配乐无法放入指定画面范围。');
  const tailTrimmed = duration + .02 < asset.decayEnd;
  return { startTime, duration, sourceOffset: 0, fadeIn: 0, fadeOut: Math.min(tailTrimmed ? .18 : .035, duration / 4), tailTrimmed };
}

export function fitProductionCandidates(layer: VideoSoundLayer, assets: ProductionAsset[], videoDuration: number,
  options: { speechSpeed?: number; preserveMusicTiming?: boolean } = {}) {
  const choices: { asset: ProductionAsset; placement: ProductionPlacement }[] = [];
  let error: string | undefined;
  for (const asset of assets) {
    try {
      const placement = asset.loop || (layer.trackType === 'bgm' && options.preserveMusicTiming)
        ? placeMusicWithCues(layer, asset, videoDuration)
        : placeProductionAsset(layer, asset, videoDuration, options.speechSpeed);
      choices.push({ asset, placement });
    }
    catch (cause) { error = (cause as Error).message; }
  }
  if ((layer.trackType ?? 'sfx') === 'sfx' && layer.hit !== null) {
    const fits = ({ asset, placement }: typeof choices[number]) => !placement.tailTrimmed
      && placement.startTime + placement.duration <= layer.tailEnd + Math.max(.2, (layer.tailEnd - layer.attack) * .35)
      && (!layer.singleFootstep || asset.decayEnd - asset.onset <= .55);
    // Keep search relevance order within each group. Prefer a naturally short
    // one-shot when a highly ranked preview extends well past the action.
    choices.sort((a, b) => Number(fits(b)) - Number(fits(a)));
  }
  return { choices, error };
}

export function productionLayers(plan: VideoProductionPlan, ids: string[], includeDependents = false) {
  const layers = plan.events.flatMap(event => event.layers);
  const known = new Set(layers.map(layer => layer.layerId));
  if (!ids.length || ids.some(id => !known.has(id))) throw new Error('请选择有效的声音层。');
  const selected = new Set(ids);
  if (includeDependents) {
    for (let step = 0; step < layers.length; step++) {
      const before = selected.size;
      for (const layer of layers) if (layer.sourceLayerId && selected.has(layer.sourceLayerId)) selected.add(layer.layerId);
      if (selected.size === before) break;
    }
  }
  const ordered: VideoSoundLayer[] = [];
  const visited = new Set<string>();
  const byId = new Map(layers.map(layer => [layer.layerId, layer]));
  const visit = (layer: VideoSoundLayer) => {
    if (visited.has(layer.layerId)) return;
    visited.add(layer.layerId);
    if (layer.sourceLayerId && selected.has(layer.sourceLayerId)) visit(byId.get(layer.sourceLayerId)!);
    ordered.push(layer);
  };
  layers.filter(layer => selected.has(layer.layerId)).forEach(visit);
  return ordered;
}
