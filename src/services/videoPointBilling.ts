import { getGptTokenPricing } from './companyPointPricing';
import { ONLINE_SFX_BATCH_COMPANY_POINTS } from './onlineSfxTypes';
import { PRODUCTION_CONVERSATION_ENDPOINT, VIDEO_PRODUCTION_PLAN_ENDPOINT, VIDEO_PRODUCTION_WORKFLOW_ENDPOINT } from './videoProductionPlan';

export const VIDEO_USAGE_HEADER = 'x-video-production-call';
const prefix = '视频生成音频 · ';
export const studioFeature = (step: string) => `${prefix}AI对话模式 · ${step}`;
export const timelineFeature = (step: string) => `${prefix}多轨编辑模式 · ${step}`;
export const isVideoFeature = (label?: string): label is string => typeof label === 'string' && label.startsWith(prefix);

// The internal marker affects reporting only. Shared endpoints still verify the
// session and settle each provider request against its own billing unit.
export function videoUsageFeature(endpoint: string, body: { trackId?: string; trackType?: string; purpose?: string } | undefined,
  studioEnabled: boolean, internal = false) {
  if (studioEnabled) {
    if (endpoint === PRODUCTION_CONVERSATION_ENDPOINT) return studioFeature('对话与画面分析');
    if (endpoint === VIDEO_PRODUCTION_PLAN_ENDPOINT) return studioFeature('画面分析');
    if (endpoint === `${VIDEO_PRODUCTION_WORKFLOW_ENDPOINT}/jobs`) return studioFeature('制作分析');
    if (endpoint === '/api/ai/optimize-metadata' && body?.purpose === 'studio-export') return studioFeature('音效命名');
    if (internal) {
      if (endpoint === '/api/ai/sfx-batch/search-query') return studioFeature('音效关键词');
      if (endpoint === '/api/ai/sfx-batch/search') return studioFeature('联网音效搜索');
      if (endpoint === '/api/ai/elevenlabs/sound-effect') return studioFeature('AI 音效');
      if (endpoint === '/api/ai/elevenlabs/voice') return studioFeature('配音');
      if (endpoint === '/api/video/generate-clip') return studioFeature('配乐');
    }
  }
  if (endpoint.startsWith('/api/video/analyze')) return timelineFeature('画面分析');
  if (endpoint === '/api/video/match-similar-voices') return timelineFeature('声音匹配');
  if (endpoint === '/api/video/separate-original-audio') return timelineFeature('原声分离');
  if (endpoint === '/api/video/generate-clip') {
    const track = body?.trackType || body?.trackId;
    return timelineFeature(track === 'dubbing' ? '配音' : track === 'bgm' ? '配乐' : 'AI 音效');
  }
}

export function videoSettlementFeature(feature: string, provider: string) {
  if (feature === timelineFeature('AI 音效')) {
    if (provider === 'network') return timelineFeature('联网音效搜索');
    if (provider === 'gpt') return timelineFeature('音效关键词');
  }
  if (feature === timelineFeature('配音') && provider === 'gpt') return timelineFeature('台词翻译');
  return feature;
}

export function videoPointRules(rates: { musicPerSecond: number; soundEffectPerSecond: number; standardTtsPerThousandCharacters: number;
  flashTtsPerThousandCharacters: number; audioProcessingPerSecond: number }, studioEnabled: boolean) {
  const tokenRule = (mode: 'text' | 'audio') => {
    const price = getGptTokenPricing(mode);
    return `每千 Token 输入 ${price.inputUsdPerMillionTokens} 分、输出 ${price.outputUsdPerMillionTokens} 分，每次最低 ${price.minimumPointsPerRequest} 分`;
  };
  return [
    ['画面、字幕与文本分析', tokenRule('text')],
    ...(studioEnabled ? [['AI 听音筛选与原声分析', tokenRule('audio')]] : []),
    ['联网音效搜索', `每批成功收 ${ONLINE_SFX_BATCH_COMPANY_POINTS} 分，同批不重复收费。多轨编辑按成功采集计算${studioEnabled ? '，AI 对话按搜到候选计算' : ''}`],
    ['AI 音效', `${rates.soundEffectPerSecond} 分 / 秒，按生成素材的实测时长结算`],
    ['配乐', `${rates.musicPerSecond} 分 / 秒，单段最低 3 秒${studioEnabled ? `。游戏和活动的循环配乐生成 60 秒素材，计 ${60 * rates.musicPerSecond} 分，剪成 56 秒循环播放` : ''}`],
    ['配音', `每千字符标准模型 ${rates.standardTtsPerThousandCharacters} 分，Flash / Turbo ${rates.flashTtsPerThousandCharacters} 分，按实际合成文本计算`],
    ['云端原声分离', `${rates.audioProcessingPerSecond} 分 / 秒`],
  ];
}
