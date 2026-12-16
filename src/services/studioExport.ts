import { findFactoryLoudnessPreset } from './audioFactoryPresets';
import { studioLoopSeconds, type StudioCategory } from './studioCategories';
import { audibleClips, type Clip, type Mix } from './studioMix';
import { simplifyRequirementNames } from './requirementNames';
import { normalizeUcsImportFileName, UCS_CAT_IDS } from './ucsNaming';

export const stemLabels = { effect: '音效', ambience: '环境声', background: '背景音乐', score: '配乐', dubbing: '配音', original: '视频原声' };
export type Stem = keyof typeof stemLabels;
export type ClipCut = { start: number; end: number; fadeIn: number; fadeOut: number; gainDb?: number };
export const minEditorDb = -60, maxEditorDb = 6;
export type RenderClip = ReturnType<typeof audibleClips>[number];
export function fullCut(c: RenderClip): ClipCut {
  return { start: 0, end: c.loop ? studioLoopSeconds : c.duration,
    fadeIn: c.loop ? 0 : c.fadeIn ?? 0, fadeOut: c.loop ? 0 : c.fadeOut ?? 0 };
}
export function validCut(c: RenderClip, cut: ClipCut) {
  if (!cut || ![cut.start,cut.end,cut.fadeIn,cut.fadeOut].every(Number.isFinite)) return false;
  if (cut.gainDb !== undefined && (!Number.isFinite(cut.gainDb) || cut.gainDb < minEditorDb || cut.gainDb > maxEditorDb)) return false;
  const length = cut.end - cut.start;
  return cut.start >= 0 && cut.end <= fullCut(c).end && length >= .009999 && cut.fadeIn >= 0 && cut.fadeOut >= 0
    && Math.max(cut.fadeIn, cut.fadeOut) <= Math.min(5, length / 2 + 1e-6);
}
export function cutClip(c: RenderClip, cut?: ClipCut): RenderClip {
  if (!cut || (c.loop && !cut.start && cut.end === studioLoopSeconds && !cut.fadeIn && !cut.fadeOut)) return c;
  const speed = c.loop ? 1 : c.speed ?? 1;
  return { ...c, speed, loop: false, duration: cut.end - cut.start, sourceOffset: (c.loop ? 0 : c.sourceOffset) + cut.start * speed,
    fadeIn: cut.fadeIn, fadeOut: cut.fadeOut };
}
export type ExportGroup = {
  kind: Stem; preset?: string; stem: boolean; clips: ReturnType<typeof audibleClips>;
  cuts?: (ClipCut | null)[];
  singles: { index: number; name: string; cut?: ClipCut }[];
};
export type ExportRequest = { category: StudioCategory; duration: number; version: number; groups: ExportGroup[]; zip?: boolean };

export function classifyClip(clip: Clip, category: StudioCategory): Stem {
  const role = clip.exportRole;
  if (clip.type === 'bgm') {
    if (role === 'background' || role === 'score') return role;
    if (/背景音乐|铺底|循环|\bbgm\b/i.test(clip.name)) return 'background';
    if (/配乐|剧情|转场|卡点|\bscore\b/i.test(clip.name)) return 'score';
    return category === '游戏' || category === '活动' ? 'background' : 'score';
  }
  if (clip.type === 'sfx') return role === 'ambience' || (!role && /环境声|环境音|环境氛围|底噪|\bambien(?:ce|t)\b/i.test(clip.name)) ? 'ambience' : 'effect';
  return clip.type;
}

export function exportRows(mix: Mix, category: StudioCategory) {
  return mix.clips.flatMap(clip => {
    const [render] = audibleClips({ tracks: mix.tracks, clips: [clip] });
    return render?.volume > 0 ? [{ clip, render, kind: classifyClip(clip, category) }] : [];
  }).sort((a, b) => a.clip.start - b.clip.start);
}

const game = { effect: '游戏音效', ambience: '游戏环境氛围', background: '游戏配乐', score: '游戏配乐', dubbing: '游戏语音' };
export function stemLevel(category: StudioCategory, kind: Stem, preset?: string): number | null {
  if (preset) return findFactoryLoudnessPreset(preset)?.value ?? null;
  if (kind === 'original') return null;
  if (category === '游戏') return findFactoryLoudnessPreset(game[kind])!.value;
  if (kind === 'dubbing') return null;
  const music = kind === 'background' || kind === 'score';
  if (category === '礼物') return music ? -17 : findFactoryLoudnessPreset('礼物')!.value;
  if (category === '活动') return music ? -24 : kind === 'ambience' ? -30 : -19;
  return null;
}

export function stemName(category: StudioCategory, kind: Stem, version: number) {
  const scene = { 游戏: 'Game', 影视: 'Film', CG: 'CG', 礼物: 'Gift', 活动: 'Event' }[category];
  const prefix = { background: `Bgm_${scene}_Background`, score: `Bgm_${scene}_Score`, effect: `Sfx_${scene}_Mix`,
    ambience: `Sfx_${scene}_Ambience`, dubbing: `VO_${scene}_Mix`, original: `${scene}_Original` }[kind];
  return `${prefix}_V${version}.wav`;
}

// Exclude composite UCS codes but allow ordinary words that are also categories (Wind, Rain…).
const codes = new Set(UCS_CAT_IDS.filter(id => /[a-z]/.test(id) || id === 'WHSH').map(id => id.toLowerCase()));
export function effectName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 184) return null;
  const stem = value.trim().replace(/\.wav$/i, '');
  if (!/^sfx[ _-]+[a-z][a-z0-9]*(?:[ _-]+[a-z0-9]+)*$/i.test(stem)) return null;
  const words = stem.split(/[ _-]+/).slice(1);
  if (codes.has(words[0].toLowerCase()) || /^(?:sfx|bgm|vo|asset|audio|sound|unknown|untitled)$/i.test(words[0])) return null;
  const name = 'Sfx_' + words.map(word => word[0].toUpperCase() + word.slice(1).toLowerCase()).join('_');
  return name.length <= 180 ? `${name}.wav` : null;
}

// An already-open preview may submit names cached by the former library exporter.
export function exportEffectName(value: string) {
  const name = effectName(value);
  if (name || value.length > 184 || !normalizeUcsImportFileName(value, 'clip.wav')) return name;
  const [{ filename }] = simplifyRequirementNames([{ filename: value }], 'game_sfx_general');
  return effectName(filename);
}

export function uniqueNames(names: string[], reserved: string[] = []) {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
  const used = new Set(reserved.map(name => name.toLowerCase()));
  const keep = names.map(name => {
    const key = name.toLowerCase();
    if (counts.get(key)! > 1 || used.has(key)) return false;
    used.add(key);
    return true;
  });
  return names.map((name, index) => {
    if (keep[index]) return name;
    const base = name.slice(0, -4).replace(/_\d{2,3}$/, '');
    let number = 1, candidate: string;
    do { candidate = `${base}_${String(number++).padStart(2, '0')}.wav`; } while (used.has(candidate.toLowerCase()));
    used.add(candidate.toLowerCase());
    return candidate;
  });
}
