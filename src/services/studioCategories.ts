export const studioCategories = ['游戏', 'CG', '影视', '礼物', '活动'] as const;
export const defaultStudioInstruction = '自动制作全片音乐和音效。有对白或旁白字幕时按原文配音，根据画面匹配音色。';
export type StudioCategory = typeof studioCategories[number];
export const studioLoopSeconds = 56;
export const usesLoopBeds = (category: unknown) => category === '游戏' || category === '活动';
export const isStudioCategory = (value: unknown): value is StudioCategory => studioCategories.some(item => item === value);

export const masterLevels: Record<StudioCategory, number> = { 游戏: -20, CG: -18, 影视: -18, 礼物: -15, 活动: -20 };
