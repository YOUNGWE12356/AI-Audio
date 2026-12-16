import type { VoiceItem } from '../data/voices';

const VOICE_SEARCH_SYNONYMS: Array<{ triggers: string[]; terms: string[] }> = [
  { triggers: ['女', '女性', '女声', '女生', '女孩', '少女', 'female', 'woman', 'girl', 'feminine', '女性的', '女性声', '여성', '여자', '女声優', 'femme', 'féminine', 'mujer', 'femenina', 'weiblich', 'frau', 'mulher', 'feminina'], terms: ['female', 'woman', 'girl', 'young female', 'feminine'] },
  { triggers: ['男', '男性', '男声', '男生', '男孩', '大叔', 'male', 'man', 'boy', 'masculine', '男性的', '男性声', '남성', '남자', '男声優', 'homme', 'masculin', 'hombre', 'masculina', 'männlich', 'mann', 'masculino'], terms: ['male', 'man', 'boy', 'masculine'] },
  { triggers: ['温柔', '柔和', '治愈', '亲切', '舒服', '暖', '暖心', 'gentle', 'soft', 'warm', 'soothing', 'calm', '優しい', 'やさしい', '穏やか', '柔らかい', '따뜻한', '부드러운', '차분한', 'douce', 'doux', 'calme', 'suave', 'cálida', 'calido', 'ruhig', 'sanft', 'warmherzig', 'gentil', 'suave'], terms: ['gentle', 'soft', 'warm', 'soothing', 'comforting', 'calm', 'kind'] },
  { triggers: ['开心', '高兴', '快乐', '兴奋', '激动', '活泼', '元气', 'happy', 'excited', 'cheerful', 'playful', '楽しい', '明るい', '元気', '嬉しい', '신나는', '밝은', '활발한', 'joyeux', 'joyeuse', 'heureux', 'animé', 'alegre', 'emocionado', 'divertido', 'fröhlich', 'lebhaft', 'aufgeregt', 'animada'], terms: ['happy', 'excited', 'energetic', 'upbeat', 'cheerful', 'playful', 'lively'] },
  { triggers: ['严肃', '正式', '专业', '商务', '稳重', '沉稳', 'serious', 'professional', 'formal', 'business', '信頼', 'プロ', '真面目', '전문적인', '진지한', '차분한', 'professionnel', 'sérieux', 'formel', 'profesional', 'serio', 'formal', 'professionell', 'seriös', 'geschäftlich'], terms: ['serious', 'professional', 'formal', 'corporate', 'confident', 'trustworthy', 'authoritative'] },
  { triggers: ['低沉', '磁性', '厚', '深沉', '成熟', 'deep', 'low', 'rich', 'mature', '低い', '渋い', '深い', '낮은', '깊은', '성숙한', 'grave', 'profond', 'profonde', 'maduro', 'madura', 'tief', 'reif', 'baixo', 'profundo'], terms: ['deep', 'low', 'resonant', 'rich', 'mature', 'bass'] },
  { triggers: ['年轻', '青春', '少年', '少女', '学生', 'young', 'youthful', 'teen', '若い', '青春', '若者', '젊은', '청춘', 'jeune', 'joven', 'juvenil', 'jung', 'jugendlich'], terms: ['young', 'youthful', 'teen', 'fresh'] },
  { triggers: ['老人', '老年', '年长', '爷爷', '奶奶', 'old', 'elderly', 'senior', 'お年寄り', '老人', '高齢', '노인', '어르신', 'âgé', 'âgée', 'senior', 'mayor', 'anciano', 'älter', 'idoso'], terms: ['old', 'elderly', 'senior', 'aged', 'mature'] },
  { triggers: ['旁白', '解说', '叙述', '纪录片', '讲述', 'narration', 'narrator', 'voiceover', 'ナレーション', '語り', '解説', '내레이션', '해설', 'narrateur', 'narratrice', 'voix off', 'narrador', 'narradora', 'erzähler', 'sprecher'], terms: ['narration', 'narrator', 'storytelling', 'documentary', 'voiceover', 'deep engaging'] },
  { triggers: ['牧师', '神父', '传教士', '牧师角色', 'priest', 'pastor', 'preacher', 'reverend'], terms: ['priest', 'pastor', 'preacher', 'reverend', 'authoritative', 'warm'] },
  { triggers: ['广告', '宣传', '品牌', '产品', 'commercial', 'promo', 'brand', '広告', '宣伝', '브랜드', '광고', 'publicité', 'marque', 'promoción', 'marca', 'werbung', 'marke'], terms: ['commercial', 'promo', 'advertising', 'brand', 'clear', 'professional'] },
  { triggers: ['角色', '动画', '游戏', '卡通', '可爱', 'q版', 'character', 'animation', 'game', 'cartoon', 'cute', 'キャラ', 'アニメ', 'ゲーム', 'かわいい', '캐릭터', '애니', '게임', '귀여운', 'personnage', 'dessin animé', 'jeu', 'mignon', 'personaje', 'animación', 'juego', 'lindo', 'figur', 'spiel', 'süß'], terms: ['character', 'animation', 'game', 'cartoon', 'cute', 'playful'] },
  { triggers: ['害怕', '紧张', '恐惧', '惊悚', '悬疑', 'nervous', 'tense', 'scared', 'suspense', '怖い', '緊張', '不安', '무서운', '긴장', '불안', 'nerveux', 'tendu', 'peur', 'suspense', 'nervioso', 'tenso', 'miedo', 'suspenso', 'nervös', 'angespannt', 'unheimlich'], terms: ['nervous', 'tense', 'scared', 'suspense', 'dramatic'] },
  { triggers: ['悲伤', '难过', '哭', '失落', '遗憾', 'sad', 'melancholy', 'emotional', '悲しい', '泣く', '切ない', '슬픈', '감성적인', 'triste', 'mélancolique', 'émotionnel', 'emocional', 'melancólico', 'traurig', 'emotional', 'melancholisch'], terms: ['sad', 'melancholy', 'emotional', 'soft'] },
  { triggers: ['中文', '普通话', '国语', '华语', 'mandarin', 'chinese', '中国語', '중국어'], terms: ['chinese', 'mandarin', 'zh'] },
  { triggers: ['英文', '英语', '美式', '英式', 'english', 'american', 'british', '英語', '영어'], terms: ['english', 'american', 'british', 'en'] },
  { triggers: ['日文', '日语', 'japanese', '日本語', '일본어'], terms: ['japanese', 'ja'] },
  { triggers: ['韩文', '韩语', 'korean', '韓国語', '한국어'], terms: ['korean', 'ko'] },
];

const DEFAULT_SMART_VOICE_SEARCH_TERMS = ['voice', 'narration', 'natural', 'expressive', 'character'];

export const normalizeVoiceSearchText = (value: unknown) => (
  String(value || '')
    .toLowerCase()
    .replace(/[_#/·|()[\]{}，。！？、；：:;,.!?'"“”‘’+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
);

const stripVoiceSearchDiacritics = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const voiceSearchMatchesTrigger = (normalizedText: string, trigger: string) => {
  const normalizedTrigger = normalizeVoiceSearchText(trigger);
  if (!normalizedTrigger) return false;
  return normalizedText.includes(normalizedTrigger)
    || stripVoiceSearchDiacritics(normalizedText).includes(stripVoiceSearchDiacritics(normalizedTrigger));
};

const getVoiceSearchTerms = (query: string) => {
  const normalized = normalizeVoiceSearchText(query);
  if (!normalized) return [];

  const terms = new Set<string>();
  terms.add(normalized);
  normalized.split(/\s+/).filter(Boolean).forEach(term => terms.add(term));

  VOICE_SEARCH_SYNONYMS.forEach(({ triggers, terms: expandedTerms }) => {
    if (triggers.some(trigger => voiceSearchMatchesTrigger(normalized, trigger))) {
      triggers.forEach(trigger => terms.add(trigger.toLowerCase()));
      expandedTerms.forEach(term => terms.add(term.toLowerCase()));
    }
  });

  return Array.from(terms).filter(term => term.length > 0);
};

export const buildSmartVoiceSearchQuery = (input: string) => {
  const normalized = normalizeVoiceSearchText(input);
  if (!normalized) return '';

  const terms = new Set<string>();
  const searchableNormalized = stripVoiceSearchDiacritics(normalized);
  const asciiWords = searchableNormalized.match(/[a-z0-9-]+/gi) || [];
  asciiWords.forEach(word => {
    if (word.length > 1) terms.add(word.toLowerCase());
  });

  VOICE_SEARCH_SYNONYMS.forEach(({ triggers, terms: expandedTerms }) => {
    if (triggers.some(trigger => voiceSearchMatchesTrigger(normalized, trigger))) {
      expandedTerms.forEach(term => terms.add(term.toLowerCase()));
    }
  });

  if (terms.size === 0) {
    return DEFAULT_SMART_VOICE_SEARCH_TERMS.join(' ');
  }

  return Array.from(terms).slice(0, 18).join(' ');
};

const getVoiceSearchHaystack = (voice: VoiceItem) => normalizeVoiceSearchText([
  voice.name,
  voice.englishName,
  voice.gender === 'male' ? '男声 male masculine man' : '女声 female feminine woman',
  voice.category,
  voice.description,
  ...(voice.tags || []),
].join(' '));

const escapeVoiceSearchRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const voiceSearchTextIncludesTerm = (text: string, term: string) => {
  if (!term) return false;
  if (/^[a-z0-9][a-z0-9\s-]*$/i.test(term)) {
    const compactTerm = term.replace(/\s+/g, ' ').trim();
    return new RegExp(`(^|\\s)${escapeVoiceSearchRegex(compactTerm)}(?=\\s|$)`, 'i').test(text);
  }
  return text.includes(term);
};

const getVoiceSearchScore = (voice: VoiceItem, query: string) => {
  const normalizedQuery = normalizeVoiceSearchText(query);
  if (!normalizedQuery) return 1;

  const haystack = getVoiceSearchHaystack(voice);
  const voiceName = normalizeVoiceSearchText(`${voice.name} ${voice.englishName}`);
  const terms = getVoiceSearchTerms(query);
  let score = 0;

  if (voiceSearchTextIncludesTerm(voiceName, normalizedQuery)) score += 80;
  if (voiceSearchTextIncludesTerm(haystack, normalizedQuery)) score += 40;
  terms.forEach(term => {
    if (voiceSearchTextIncludesTerm(voiceName, term)) score += 18;
    if (voiceSearchTextIncludesTerm(haystack, term)) score += 8;
  });

  return score;
};

export function getFilteredVoiceOptions(voices: VoiceItem[], query: string, category: string, gender: 'all' | 'male' | 'female') {
  const hasQuery = Boolean(normalizeVoiceSearchText(query));
  return voices
    .filter(voice => (category === '全部' || voice.category === category) && (gender === 'all' || voice.gender === gender))
    .map(voice => ({ voice, score: getVoiceSearchScore(voice, query) }))
    .filter(({ score }) => !hasQuery || score > 0)
    .sort((left, right) => right.score - left.score || left.voice.name.localeCompare(right.voice.name, 'zh-CN'))
    .map(({ voice }) => voice);
}

export const shouldHideDubbingVoice = (voice: VoiceItem) => {
  const category = String(voice.category || '').toLowerCase();
  const tags = (voice.tags || []).map(tag => String(tag).toLowerCase());
  const searchable = [category, ...tags].join(' ');
  return (
    searchable.includes('premade') ||
    searchable.includes('default') ||
    searchable.includes('legacy')
  );
};
