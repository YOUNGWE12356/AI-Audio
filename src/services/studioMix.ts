import type { ConversationClip, ConversationResult, ConversationTrack } from './videoProductionConversation';
import { fitProductionCandidates, type ProductionRun } from './videoProductionWorkflow';
import { paceSubtitleDubbing } from './subtitleDubbingPacing';
import type { StudioCategory } from './studioCategories';
import type { VideoSoundLayer } from './videoProductionPlan';

export type Clip = ConversationClip & { audioUrl: string; sourceOffset: number; exportRole?: VideoSoundLayer['exportRole']; loop?: boolean; sourceGainDb?: number;
  namingHint?: string; preview?: boolean; languageCode?: string; dubbingEmotion?: VideoSoundLayer['dubbingEmotion']; subtitleDuration?: number };
export type Mix = { clips: Clip[]; tracks: ConversationTrack[] };

export function originalMix(file: string, duration: number, hasAudio: boolean): Mix {
  const names = { original: '视频原声', bgm: '配乐', sfx: '音效', dubbing: '配音' };
  const types = Object.keys(names) as Clip['type'][];
  return {
    clips: hasAudio ? [{ id: 'original', trackId: 'original', name: names.original, type: 'original', start: 0, duration,
      volume: .8, muted: false, selected: false, audioUrl: `/uploads/${file}`, sourceOffset: 0 }] : [],
    tracks: types.filter(type => type !== 'original' || hasAudio).map(type => ({ id: type, name: names[type], type,
      volume: 1, pan: 0, muted: false, solo: false, selected: false })),
  };
}

const gain = (volume: number, db = 0) => Math.min(2, volume * 10 ** (db / 20));

export function reviseMix(previous: Mix, result: ConversationResult, category: StudioCategory, run?: ProductionRun) {
  const clips: Clip[] = previous.clips.map(clip => ({ ...clip }));
  const tracks = previous.tracks.map(track => {
    const edit = result.trackEdits?.find(item => item.trackId === track.id);
    if (!edit) return track;
    const { gainDb, trackId, ...changes } = edit;
    return { ...track, ...changes, volume: gain(track.volume, gainDb) };
  });
  const issues: string[] = [];
  const scenes = new Map(result.plan?.events.flatMap(event => event.layers.map(layer => [layer, event.picture] as const)));
  const layers = [...scenes.keys()];
  const duration = result.plan?.videoDuration ?? 0;
  const speechStarts = [...layers.filter(layer => layer.trackType === 'dubbing').map(layer => layer.attack),
    ...clips.filter(clip => clip.type === 'dubbing' && !layers.some(layer => layer.targetClipId === clip.id)).map(clip => clip.start)].sort((a, b) => a - b);
  let added = 0;
  for (const layer of layers) {
    const item = run?.layers.find(row => row.layerId === layer.layerId);
    const type = layer.trackType ?? 'sfx';
    const next = speechStarts.find(start => start > layer.attack);
    const voice = item?.assets?.[0];
    const pacing = type === 'dubbing' && voice ? paceSubtitleDubbing({ start: layer.attack, subtitleEnd: layer.actionEnd,
      nextSubtitleStart: next, videoEnd: duration, sourceDuration: Math.min(voice.decayEnd + .06, voice.duration) - voice.onset,
      manualSpeed: 1, allowSpeechFit: true }) : null;
    const fitted = fitProductionCandidates(pacing ? { ...layer, actionEnd: next ?? duration } : layer,
      item?.assets ?? [], duration, { preserveMusicTiming: true, speechSpeed: pacing?.autoSpeed });
    const choice = fitted.choices[0];
    if (!choice || item?.status !== 'completed' || pacing?.clipped) {
      if (item?.code === 'COMPANY_POINTS_EXCEEDED') {
        const message = '个人积分不足，已暂停后续制作。追加积分后可继续补做未完成的声音。';
        if (!issues.includes(message)) issues.unshift(message);
      } else issues.push(`${layer.role}（${layer.attack.toFixed(3)}–${layer.tailEnd.toFixed(3)} 秒）：${pacing?.clipped ? '请缩短这句台词' : fitted.error || item?.message || '没有可用素材'}`);
      continue;
    }
    const { asset, placement } = choice;
    const index = clips.findIndex(clip => clip.id === layer.targetClipId);
    const old = clips[index];
    const volume = type === 'bgm' ? (category === '礼物' ? .52 : .32) : type === 'dubbing' ? .9 : layer.priority === 'core' ? .68 : .34;
    // Match source level before the user's fader. Leave intentionally quiet beds and derived tails alone.
    const effect = type === 'sfx' && !asset.loop && layer.exportRole !== 'ambience' && asset.method !== 'derived';
    const sourceGainDb = effect && asset.activeRmsDb !== undefined && Number.isFinite(asset.activeRmsDb)
      ? Math.min(24, Math.max(0, -19 - asset.activeRmsDb)) : 0;
    const end = effect ? Math.min(placement.startTime + placement.duration, layer.tailEnd + .08) : undefined;
    const clip: Clip = { id: old?.id ?? asset.id, type, trackId: type, name: layer.role, description: layer.requirement,
      exportRole: asset.loop ? (type === 'bgm' ? 'background' : 'ambience') : layer.exportRole ?? old?.exportRole, namingHint: [
        scenes.get(layer)?.slice(0, 240),
        layer.searchQuery, asset.name,
      ].filter(Boolean).join(' / '), preview: asset.preview,
      text: layer.dialogue, start: placement.startTime, sourceOffset: placement.sourceOffset, duration: placement.duration,
      fadeIn: placement.fadeIn, fadeOut: placement.fadeOut, speed: placement.speed, audioUrl: asset.url,
      ...(sourceGainDb > 0 && { sourceGainDb }),
      ...(end !== undefined && end < placement.startTime + placement.duration && end > placement.startTime && {
        duration: end - placement.startTime, fadeOut: Math.min(.12, (end - placement.startTime) / 4),
      }),
      ...(asset.loop && { loop: true, start: layer.attack, sourceOffset: 0, duration: Math.min(duration, layer.tailEnd) - layer.attack,
        fadeIn: .02, fadeOut: .12 }),
      ...(type === 'dubbing' && { languageCode: layer.languageCode, dubbingEmotion: layer.dubbingEmotion,
        subtitleDuration: layer.actionEnd - layer.attack }),
      volume: old?.volume ?? volume, selected: false, muted: old?.muted ?? false };
    if (old) clips[index] = clip;
    else clips.push(clip);
    added++;
  }
  for (const { clipId, remove, gainDb, trimStart = 0, trimEnd = 0, startTime, ...changes } of result.edits) {
    const index = clips.findIndex(clip => clip.id === clipId);
    const clip = clips[index];
    if (!clip) continue;
    if (remove) { clips.splice(index, 1); continue; }
    if (clip.duration <= trimStart + trimEnd) throw new Error('裁剪长度超过了新素材时长。');
    Object.assign(clip, changes, { start: startTime ?? clip.start + trimStart, volume: gain(clip.volume, gainDb),
      sourceOffset: clip.sourceOffset + trimStart * (clip.speed ?? 1), duration: clip.duration - trimStart - trimEnd });
  }
  const changed = Boolean(added || result.edits.length || result.trackEdits?.length);
  return { mix: { clips, tracks }, issues, changed };
}

export function audibleClips({ tracks, clips }: Mix) {
  const solo = tracks.some(track => track.solo);
  return clips.flatMap(clip => {
    const track = tracks.find(track => track.id === clip.trackId);
    if (!track || clip.muted || track.muted || (solo && !track.solo)) return [];
    return [{ audioUrl: clip.audioUrl, startTime: clip.start, duration: clip.duration, sourceOffset: clip.sourceOffset,
      speed: clip.speed, fadeIn: clip.fadeIn, fadeOut: clip.fadeOut, trackType: clip.type,
      trackPan: track.pan, volume: clip.volume * track.volume, ...(clip.loop ? { loop: true } : {}),
      ...(clip.sourceGainDb ? { sourceGainDb: clip.sourceGainDb } : {}) }];
  });
}
