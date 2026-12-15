import catalog from '../data/ucs-v8.2.1.json';

type UcsCategory = { catId: string; category: string; subcategory: string };
const categories = catalog as UcsCategory[];
const catIdByLowercase = new Map(categories.map(({ catId }) => [catId.toLowerCase(), catId]));

export const UCS_CATALOG_VERSION = '8.2.1';
export const UCS_CAT_IDS = categories.map(({ catId }) => catId);

export const UCS_CATALOG_PROMPT = categories
  .map(({ catId, category, subcategory }) => `${catId}:${category}/${subcategory}`)
  .join(', ');

export const normalizeUcsSfxFilename = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const filename = value.trim().replace(/\.(?:wav|mp3|ogg|flac)$/i, '');
  const blocks = filename.split('_');
  if (blocks.length !== 2 && blocks.length !== 4 && blocks.length !== 5) return null;
  const catId = catIdByLowercase.get(blocks[0].toLowerCase());
  const fxName = blocks[1].trim();
  if (!catId || !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(fxName)) return null;
  if (blocks.length > 2 && blocks.slice(2).some(block => !/^[A-Za-z0-9-]+$/.test(block))) return null;
  return [catId, fxName, ...blocks.slice(2)].join('_');
};

const AUDIO_EXTENSION = /\.(wav|mp3|ogg|flac|m4a|aac)$/i;

// Library engineering names use one separator between words, including sample numbers.
export const normalizeLibrarySpacing = (value: string) => value.trim()
  .replace(/[\s_]+/gu, '_')
  .replace(/_(\.[a-z0-9]+)$/i, '$1');

function libraryPrefix(category: string) {
  if (category === '全部音乐') return 'Bgm';
  if (category === '环境与声景') return 'Amb';
  return 'Sfx';
}

// Both callers use the classified type, even when a model returns a legacy CatID.
export function normalizeLibraryFileName(value: string, originalName: string, category?: string) {
  const extension = originalName.match(AUDIO_EXTENSION)?.[0];
  const candidate = normalizeLibrarySpacing(value);
  if (!extension || !candidate.toLowerCase().endsWith(extension.toLowerCase())) return null;
  const words = candidate.slice(0, -extension.length).split('_');
  const prefix = category === undefined ? words[0] : libraryPrefix(category);
  if (!/^(Sfx|Bgm|Amb)$/.test(prefix)) return null;
  // Mixed-case CatIDs are distinctive. Keep ordinary terms such as Rain, Wind and Beep.
  while (words.length) {
    const legacy = catIdByLowercase.get(words[0].toLowerCase());
    if (!/^(?:sfx|bgm|amb)$/i.test(words[0]) && !(legacy && /[a-z]/.test(legacy))) break;
    words.shift();
  }
  if (!words.length || words.some(word => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(word))
    || /^(?:asset|audio|sound|unknown|untitled)$/i.test(words[0])) return null;
  return [prefix, ...words].join('_') + extension;
}

export const normalizeUcsImportFileName = (value: unknown, originalName: string): string | null => {
  const extension = originalName.match(AUDIO_EXTENSION)?.[0];
  if (!extension || typeof value !== 'string') return null;
  const candidate = normalizeLibrarySpacing(value);
  if (candidate.match(AUDIO_EXTENSION)?.[0].toLowerCase() !== extension.toLowerCase()) return null;
  const [category, ...words] = candidate.slice(0, -extension.length).split('_');
  const catId = catIdByLowercase.get(category.toLowerCase());
  if (!catId || !words.length || words.some(word => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(word))
    || /^(?:asset|audio|sound|unknown|untitled)$/i.test(words[0])) return null;
  return [catId, ...words].join('_') + extension;
};

export const isUcsImportFileName = (value: string, originalName: string) => (
  normalizeUcsImportFileName(value, originalName) === value
);

export const isBgmImportFileName = (value: string, originalName: string) => {
  const extension = originalName.match(AUDIO_EXTENSION)?.[0].toLowerCase();
  if (!extension || !value.toLowerCase().endsWith(extension)) return false;
  const stem = value.slice(0, -extension.length);
  return /^bgm_[A-Za-z0-9][A-Za-z0-9_-]*$/i.test(stem)
    && !/(?:^|_)asset(?:_|$)/i.test(stem);
};

export const isUcsSfxRow = (item: Record<string, unknown>, templateType: string): boolean => {
  if (templateType === 'game_sfx_general') {
    const explicit = String(item.audio_type || '').trim().toUpperCase();
    if (explicit === 'BGM' || explicit === 'VO') return false;
    if (explicit === 'SFX') return true;
  }
  const filename = String(item.filename || '').trim();
  return !/^(?:bgm|vo)_/i.test(filename);
};

// Engineering identifiers in requirements tables must not contain whitespace.
// Descriptions, dialogue and other prose fields retain their original spacing.
export const normalizeRequirementEngineeringNames = <T extends Record<string, unknown>>(items: T[]): T[] => (
  items.map(item => {
    const normalized = { ...item };
    for (const key of ['filename', 'event_name'] as const) {
      const value = item[key];
      if (typeof value === 'string') {
        Object.assign(normalized, { [key]: value.replace(/\s+/gu, '_') });
      }
    }
    return normalized;
  })
);

export const normalizeUcsRequirementItems = (items: Record<string, unknown>[], templateType: string) => {
  const invalid: number[] = [];
  const normalized = items.map((item, index) => {
    if (!isUcsSfxRow(item, templateType)) return item;
    // The requirements table uses an engineering prefix around the UCS name.
    // Keep bare UCS validation unchanged for sound-library imports.
    const candidate = typeof item.filename === 'string'
      ? item.filename.trim().replace(/^(?:sfx_)+/i, '').replace(/\.(?:wav|mp3|ogg|flac)$/i, '')
      : '';
    const [category, ...description] = candidate.split('_');
    const catId = catIdByLowercase.get(category.toLowerCase());
    const fxName = description.join('_').trim().replace(/\s+/gu, '_');
    if (!catId || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9-]+)*$/.test(fxName)) {
      invalid.push(index + 1);
      return item;
    }
    return { ...item, filename: `Sfx_${catId}_${fxName}` };
  });
  return { items: normalizeRequirementEngineeringNames(normalized), invalid };
};
