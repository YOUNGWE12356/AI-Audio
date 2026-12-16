import type { VoiceItem } from '../data/voices';
import { buildSmartVoiceSearchQuery, normalizeVoiceSearchText, shouldHideDubbingVoice } from '../utils/elevenLabsVoiceSearch';
import type { ElevenLabsVoice } from './elevenLabsService';
import type { ConversationResult } from './videoProductionConversation';
import { studioRequest, type StudioInput } from './studioSession';

const languages = new Intl.DisplayNames(['en'], { type: 'language' });
function languageName(value = '') {
  const code = value.toLowerCase().split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(code) ? languages.of(code)?.toLowerCase() : code;
}

export function voiceOption(voice: ElevenLabsVoice): VoiceItem {
  const labels = voice.labels ?? {};
  const language = labels.language || voice.language;
  const tags = [...new Set([language, labels.descriptive, labels.age, labels.use_case, languageName(language), ...Object.values(labels)].filter(Boolean) as string[])];
  return { id: voice.voice_id, name: voice.name, englishName: voice.name, tags,
    gender: labels.gender?.toLowerCase() === 'male' ? 'male' : 'female',
    category: voice.source === 'voice_library' ? 'ElevenLabs 人声库' : voice.category === 'cloned' ? '我的克隆' : '我的音色',
    description: labels.description || [languageName(language), labels.accent, labels.use_case].filter(Boolean).join(' · '),
    previewUrl: voice.preview_url || '', source: voice.source, publicOwnerId: voice.public_owner_id };
}

export async function studioVoices(signal: AbortSignal) {
  const { voices } = await studioRequest<{ voices: ElevenLabsVoice[] }>('/api/ai/elevenlabs/voices', signal);
  return voices.filter(v => /^[a-zA-Z0-9_-]{10,64}$/.test(v.voice_id) && v.name &&
    (v.source === 'voice_library' || ['professional', 'generated', 'cloned'].includes(v.category)) && !shouldHideDubbingVoice(voiceOption(v)));
}

const tokens = (text: string) => new Set(normalizeVoiceSearchText(text).split(' ').filter(word => word.length > 2));

export function castVoice(voices: ElevenLabsVoice[], input: StudioInput, result: ConversationResult) {
  const { instruction, take } = input;
  const lines = result.plan?.events.flatMap(e => e.layers.filter(l => l.trackType === 'dubbing')) ?? [];
  const requested = instruction.replace(/(?:不要|不用|别用|不想要|排除)[^，。；、,\s]{1,12}/g, '');
  const gender = result.voiceGender ?? (/女声|女性|女生|女孩|\bfemale\b/i.test(requested) ? 'female'
    : /男声|男性|男生|男孩|\bmale\b/i.test(requested) ? 'male' : undefined);
  const japaneseVoice = /日本(?:的)?(?:女|男|声优|口音)|日式口音|japanese (?:female|male|voice)/i.test(requested);
  const taiwanVoice = /[台臺][湾灣](?:腔|口音|国语|國語|女|男)|taiwanese|zh[-_]tw/i.test(requested);
  const language = japaneseVoice ? 'japanese' : languageName(lines.find(l => l.languageCode)?.languageCode) ||
    (/日语|日文|日本|japanese/i.test(requested) || lines.some(l => /[ぁ-ヿ]/.test(l.dialogue ?? '')) ? 'japanese'
      : /中文|普通话|mandarin/i.test(requested) ? 'chinese' : /英语|英文|english/i.test(requested) ? 'english' : '');
  const traits = tokens([result.voiceTraits, ...lines.map(l => l.dubbingEmotion), /可爱|萌系|かわいい|\bcute\b/i.test(requested) ? 'cute' : ''].join(' '));
  const context = tokens(buildSmartVoiceSearchQuery(`${requested} ${input.category}`));
  const named = voices.find(v => requested.includes(v.voice_id) || (v.category !== 'cloned' && v.name.length >= 3 && requested.toLowerCase().includes(v.name.toLowerCase())));
  if (named) return named;
  const ranked = voices.filter(v => v.category !== 'cloned' && v.voice_id !== take.voice?.voice_id).map(voice => {
    const labels = voice.labels ?? {};
    const sex = labels.gender?.toLowerCase();
    const native = languageName(labels.language || voice.language);
    const strong = tokens([voice.name, labels.descriptive, labels.age, labels.accent].join(' '));
    const extra = tokens([labels.description, labels.use_case].join(' '));
    let score = gender && sex === gender ? 200 : 0;
    if (language && native === language) score += 100;
    if (taiwanVoice && /[台臺][湾灣]|\btaiwan(?:ese)?\b|zh[-_]tw/i.test([voice.name, voice.language, labels.language, labels.accent, labels.description].join(' '))) score += 125;
    for (const term of traits) score += strong.has(term) ? 12 : extra.has(term) ? 4 : 0;
    for (const term of context) if (strong.has(term) || extra.has(term)) score++;
    return { voice, score, sex };
  }).filter(({ sex }) => !gender || !sex || sex === gender).sort((a, b) => b.score - a.score);
  const selected = ranked[0];
  if (!selected) throw Object.assign(new Error('ElevenLabs 暂无匹配的配音音色，请稍后重试或调整声线要求。'), { code: 'NO_MATCHING_VOICE' });
  return selected.voice;
}
