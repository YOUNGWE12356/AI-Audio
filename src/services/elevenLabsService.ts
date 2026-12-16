import { logEvent } from './safeLogging';
import { readMediaBlob } from './mediaClient';
import { soundEffectProviderError } from './elevenLabsErrors';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getElevenLabsQualityMode,
  isElevenLabsProQualityMode,
} from '../utils/elevenLabsQuality';
import type { ElevenLabsQualityMode } from '../utils/elevenLabsQuality';
import { recordElevenLabsResponseUsage } from './usageTracking';
import { AUDIO_PROCESSING_POINTS_PER_SECOND, MUSIC_POINTS_PER_SECOND, SOUND_EFFECT_POINTS_PER_SECOND } from './companyPointRates';
import { prepareSoundEffectPrompt } from './sfxPromptService';
import { withAudioRequestTimeout } from '../utils/audioRequestTimeout';
import { getSoundEffectPcmDuration, SOUND_EFFECT_CHANNELS, SOUND_EFFECT_SAMPLE_RATE } from '../utils/soundEffectAudio';
import { normalizeTtsLanguageCode, supportsTtsLanguage } from '../utils/elevenLabsTtsLanguage';

const isBrowser = typeof window !== 'undefined';

interface ElevenLabsGenerationOptions {
  languageCode?: string;
  qualityMode?: ElevenLabsQualityMode;
  fallbackText?: string;
  seed?: number;
  voiceSource?: 'my_voices' | 'voice_library';
  publicOwnerId?: string;
  voiceName?: string;
}

export interface TranslateDubbingOptions extends ElevenLabsGenerationOptions {
  sourceLanguage?: string;
  targetLanguage: string;
  voiceId: string;
  timingMode: 'natural' | 'match' | 'strict';
}

export interface TranslateDubbingResult {
  audioUrl: string;
  sourceText: string;
  translatedText: string;
  detectedLanguage?: string;
  sourceDuration?: number;
  generatedDuration?: number;
  outputDuration?: number;
  timingMode: 'natural' | 'match' | 'strict';
  speedRatio?: number;
  qualityMode?: ElevenLabsQualityMode;
  dubbingModel?: 'dubbing_v2' | 'manual_tts' | 'local_chatterbox' | 'local_cosyvoice3' | 'local_qwen3_tts' | 'local_multispeaker' | 'local_seed_vc';
  cloningStrength?: number;
  /** Diagnostic cosine similarity from the local speaker encoder (0..1). */
  speakerSimilarity?: number;
  outputFormat?: 'mp3' | 'mp4' | 'wav';
}

export interface ElevenLabsDubbingV2Options {
  sourceLanguage?: string;
  targetLanguage: string;
  cloningStrength?: number;
  outputFormat?: 'mp3' | 'mp4';
}

const resolveQualityMode = (options?: ElevenLabsGenerationOptions): ElevenLabsQualityMode => (
  options?.qualityMode || (isBrowser ? getElevenLabsQualityMode() : 'pro')
);

const ELEVENLABS_PROMPT_POLICY_ERROR = /violated our Terms of Service|prompt appears to have violated|policy|safety/i;
const MUSIC_PROMPT_POLICY_MESSAGE = '音乐提示词被 ElevenLabs 安全策略拦截了。我已经会在生成前自动改写成更音乐化的英文描述；如果仍失败，请避开“恐怖、惊吓、暴力、血腥、武器、模仿某歌手”等直白词，改写成“阴暗悬疑、紧张弦乐、诡异氛围、无鼓点”等配乐语言。';
export const ELEVENLABS_MUSIC_MODEL = 'music_v2_5';
export const ELEVENLABS_MUSIC_FALLBACK_MODEL = 'music_v2';
export const ELEVENLABS_MUSIC_MODELS = [ELEVENLABS_MUSIC_MODEL, ELEVENLABS_MUSIC_FALLBACK_MODEL] as const;
export type ElevenLabsMusicModel = typeof ELEVENLABS_MUSIC_MODELS[number];
interface ElevenLabsMusicOptions extends ElevenLabsGenerationOptions {
  onModelUsed?: (model: ElevenLabsMusicModel) => void;
  preserveArrangement?: boolean;
}
// Officially documented high-quality v2 output format.
export const ELEVENLABS_MUSIC_OUTPUT_FORMAT = 'mp3_48000_192';
// Use the current Sound Effects model and request the highest-quality
// uncompressed format, then wrap the raw PCM response as WAV for playback.
export const ELEVENLABS_SOUND_MODEL = 'eleven_text_to_sound_v3';
export const ELEVENLABS_SOUND_OUTPUT_FORMAT = 'pcm_48000';
// Sound Effects returns interleaved stereo PCM, unlike mono TTS PCM.
export const ELEVENLABS_SOUND_CHANNELS = SOUND_EFFECT_CHANNELS;
const SOUND_EFFECT_GENERATION_TIMEOUT_MS = 120_000;
// Direct callers may also need up to 90 seconds for server-side translation.
const SOUND_EFFECT_REQUEST_TIMEOUT_MS = 225_000;
export const ELEVENLABS_TTS_MODELS = [
  'eleven_v4',
  'eleven_v3',
  'eleven_multilingual_v2',
  'eleven_flash_v2_5',
] as const;

export const ELEVENLABS_MUSIC_CREDITS_PER_MINUTE = 900;
export const ELEVENLABS_SOUND_EFFECT_CREDITS_PER_GENERATION = 200;
export const ELEVENLABS_SPEECH_TO_TEXT_CREDITS_PER_MINUTE = 330;
export const ELEVENLABS_AUDIO_PROCESSING_CREDITS_PER_MINUTE = 1000;

export const COMPANY_POINTS_PRICING_VERSION = 'company-v1';
export const COMPANY_POINTS = {
  standardTtsPerThousandCharacters: 100,
  flashTtsPerThousandCharacters: 50,
  musicPerSecond: MUSIC_POINTS_PER_SECOND,
  soundEffectPerSecond: SOUND_EFFECT_POINTS_PER_SECOND,
  audioProcessingPerSecond: AUDIO_PROCESSING_POINTS_PER_SECOND,
  speechToTextPerSecond: 36 / 60,
  dubbingV2PerSecond: 2200 / 60,
} as const;

const countBillableCharacters = (text: string) => Array.from(text.trim()).length;

export const estimateTextGenerationCredits = (text: string) => (
  Math.max(1, countBillableCharacters(text))
);

export const estimateTtsCompanyPoints = (text: string, model: string = ELEVENLABS_TTS_MODELS[0]) => {
  const rate = /flash|turbo/i.test(model)
    ? COMPANY_POINTS.flashTtsPerThousandCharacters
    : COMPANY_POINTS.standardTtsPerThousandCharacters;
  return Math.max(0.1, countBillableCharacters(text) / 1000 * rate);
};

export const buildElevenLabsTtsVoiceSettings = (
  modelId: string,
  stability: number,
  similarity: number,
  style: number,
) => modelId === 'eleven_v4'
  ? {
      stability,
      similarity_boost: similarity,
    }
  : {
      stability,
      similarity_boost: similarity,
      style,
      use_speaker_boost: true,
    };

export const estimateTimedCompanyPoints = (
  durationSeconds: number | undefined,
  pointsPerSecond: number,
) => Math.max(0.1, (durationSeconds && Number.isFinite(durationSeconds) ? durationSeconds : 1) * pointsPerSecond);

export const estimateTimedCredits = (
  durationSeconds: number | undefined,
  creditsPerMinute: number,
  minimumCredits = 1,
) => {
  const safeDuration = typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0
    ? durationSeconds
    : 1;
  return Math.max(minimumCredits, Math.ceil((safeDuration / 60) * creditsPerMinute));
};

// The server injects its media probe; Node/FFmpeg code never enters the browser bundle.
let measureBillableAudioDuration: (audio: Blob) => Promise<number> = async () => {
  throw Object.assign(new Error('音频计费时长检测服务尚未初始化。'), { status: 503 });
};
export const setBillableAudioDurationMeasurer = (measure: (audio: Blob) => Promise<number>) => {
  measureBillableAudioDuration = measure;
};

export const wrapElevenLabsPcmAsWav = (pcm: ArrayBuffer | Uint8Array, sampleRate = 48000, channels = 1): Blob => {
  const pcmBytes = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const wav = new ArrayBuffer(44 + pcmBytes.byteLength);
  const view = new DataView(wav);
  const writeAscii = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes.byteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, pcmBytes.byteLength, true);
  new Uint8Array(wav, 44).set(pcmBytes);
  return new Blob([wav], { type: 'audio/wav' });
};

const makeMusicPromptPolicyFriendly = (value: string) => {
  const replacements: Array<[RegExp, string]> = [
    [/\bterrifying\b/gi, 'dark intense'],
    [/\bterror\b/gi, 'tense suspense'],
    [/\bhorrifying\b/gi, 'dark suspenseful'],
    [/\bhorror\b/gi, 'dark suspense'],
    [/\bscary\b/gi, 'eerie suspenseful'],
    [/\bfrightening\b/gi, 'eerie tense'],
    [/\bfright\b/gi, 'sudden tension'],
    [/\bpanic\b/gi, 'urgent tension'],
    [/\bthreatening\b/gi, 'ominous'],
    [/\bviolent\b/gi, 'intense dramatic'],
    [/\bviolence\b/gi, 'dramatic conflict'],
    [/\bblood\b/gi, 'dark dramatic'],
    [/\bgore\b/gi, 'dark dramatic'],
    [/\bweapon\b/gi, 'metallic dramatic accent'],
    [/\bgun\b/gi, 'sharp cinematic accent'],
    [/\bkill(?:ing)?\b/gi, 'dramatic climax'],
  ];

  return replacements.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    value,
  );
};

async function requestBlob(path: string, init: RequestInit, timeoutMs?: number): Promise<Blob> {
  const readResponse = async (signal?: AbortSignal) => {
    const response = await fetch(path, { ...init, ...(signal ? { signal } : {}) });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      const message = String(errorBody.error || `音频服务请求失败 (${response.status})`);
      if (/Multiple voice additions\/deletions for the same voice/i.test(message)) {
        throw new Error('声音库正在同步这个声音，请稍等几秒后重试。');
      }
      if (path.includes('/music') && ELEVENLABS_PROMPT_POLICY_ERROR.test(message)) {
        throw new Error(MUSIC_PROMPT_POLICY_MESSAGE);
      }
      throw new Error(formatElevenLabsErrorMessage(message));
    }
    return await readMediaBlob(response);
  };
  return timeoutMs
    ? withAudioRequestTimeout(readResponse, timeoutMs, '音效请求超时，已停止等待，请稍后重试。')
    : readResponse();
}

async function requestJson<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(formatElevenLabsErrorMessage(String(body.error || `AI 服务请求失败 (${response.status})`)));
  }
  return body as T;
}

export const getElevenLabsApiKeys = () => {
  const rawValues = [
    process.env.ELEVENLABS_API_KEY,
    process.env.ELEVENLABS_FALLBACK_API_KEY,
    process.env.ELEVENLABS_API_KEYS,
  ];
  const seen = new Set<string>();
  return rawValues
    .flatMap(value => String(value || '').split(/[\s,;]+/))
    .map(value => value.trim())
    .filter(value => {
      if (!value || seen.has(value)) return false;
      seen.add(value);
      return true;
    });
};

const ELEVENLABS_QUOTA_ERROR = /exceeds your quota|credits? remaining|credits? (?:are|is) required|insufficient credits|not enough credits|quota exceeded/i;

const isElevenLabsQuotaErrorMessage = (message: string) => ELEVENLABS_QUOTA_ERROR.test(message);
const isElevenLabsVoiceNotFoundMessage = (message: string) => /not found|voice_id|voice id|voice does not exist/i.test(message);

const formatElevenLabsErrorMessage = (message: string) => {
  const text = message.trim() || '未知错误';
  if (!isElevenLabsQuotaErrorMessage(text)) return text;
  const remainingMatch = text.match(/you have\s+([\d,.]+)\s+credits?\s+remaining/i);
  const requiredMatch = text.match(/while\s+([\d,.]+)\s+credits?\s+(?:are|is)\s+required/i);
  const detail = remainingMatch && requiredMatch
    ? `当前 key 剩余 ${remainingMatch[1]} credits，本次需要 ${requiredMatch[1]} credits。`
    : '当前 ElevenLabs key 的 credits 不足。';
  return `ElevenLabs 额度不足：${detail}系统已尝试可用备用 API；请充值或在 .env 配置 ELEVENLABS_FALLBACK_API_KEY / ELEVENLABS_API_KEYS。`;
};

export const getElevenLabsErrorMessage = async (response: Response, fallback = response.statusText) => {
  const errorData = await response.json().catch(() => ({ detail: { message: fallback } }));
  const detail = errorData.detail;
  return String(
    typeof detail === 'string'
      ? detail
      : detail?.message || errorData.message || fallback,
  );
};

export const withElevenLabsApiKey = async <T,>(
  operationLabel: string,
  task: (apiKey: string, keyIndex: number) => Promise<T>,
) => {
  const apiKeys = getElevenLabsApiKeys();
  if (apiKeys.length === 0) {
    throw new Error("ElevenLabs API Key is not configured. Please add it in the Secrets panel.");
  }

  let lastError: unknown = null;
  for (let index = 0; index < apiKeys.length; index += 1) {
    try {
      if (index > 0) {
        logEvent('src/services/elevenLabsService.ts:297', 'warn');
      }
      return await task(apiKeys[index], index);
    } catch (error: any) {
      lastError = error;
      const message = String(error?.message || error || '');
      if ((error?.code === 'ELEVENLABS_QUOTA' || isElevenLabsQuotaErrorMessage(message) || isElevenLabsVoiceNotFoundMessage(message)) && index < apiKeys.length - 1) {
        logEvent('src/services/elevenLabsService.ts:304', 'warn');
        continue;
      }
      // Preserve the safe sound-effect category and upstream HTTP status.
      if (typeof error?.code === 'string' && error.code.startsWith('ELEVENLABS_')) throw error;
      throw new Error(formatElevenLabsErrorMessage(message));
    }
  }

  throw new Error(formatElevenLabsErrorMessage(String((lastError as any)?.message || lastError || 'ElevenLabs 请求失败。')));
};

const ensureSharedVoiceAvailableForKey = async (
  apiKey: string,
  voiceId?: string,
  ownerId?: string,
  voiceName?: string,
) => {
  if (!voiceId || !ownerId) return;
  const response = await fetch(
    `https://api.elevenlabs.io/v1/voices/add/${encodeURIComponent(ownerId)}/${encodeURIComponent(voiceId)}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ new_name: voiceName || undefined }),
    },
  );
  if (response.ok || response.status === 409) return;
  const message = await getElevenLabsErrorMessage(response);
  if (/already exists|already added|voice already/i.test(message)) return;
  throw new Error(message);
};

export async function generateSoundEffect(text: string, duration?: number, options?: ElevenLabsGenerationOptions): Promise<Blob> {
  const qualityMode = resolveQualityMode(options);
  const normalizedDuration = typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : undefined;
  if (isBrowser) {
    return requestBlob('/api/ai/elevenlabs/sound-effect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        ...(normalizedDuration ? { duration: normalizedDuration } : {}),
        qualityMode,
      }),
    }, SOUND_EFFECT_REQUEST_TIMEOUT_MS);
  }

  // Both standalone and timeline generation pass through this server-side gate.
  // Keep the complete description, including its final constraints and sequence.
  const sfxPrompt = await prepareSoundEffectPrompt(text);
  const isProQuality = isElevenLabsProQualityMode(qualityMode);

  logEvent('src/services/elevenLabsService.ts:360', 'info');

  const requestBody = {
    model_id: ELEVENLABS_SOUND_MODEL,
    text: sfxPrompt,
    ...(normalizedDuration ? { duration_seconds: normalizedDuration } : {}),
    prompt_influence: isProQuality ? 0.45 : 0.3,
  };

  return withElevenLabsApiKey('ElevenLabs sound effect generation', async (apiKey) => {
    const { response, pcm } = await withAudioRequestTimeout(async signal => {
      const response = await fetch(
        `https://api.elevenlabs.io/v1/sound-generation?output_format=${ELEVENLABS_SOUND_OUTPUT_FORMAT}`,
        {
          method: "POST",
          signal,
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
        },
      );

      if (!response.ok) {
        const failure = await soundEffectProviderError(response);
        if (failure.code === 'ELEVENLABS_INVALID_INPUT') {
          for (const field of failure.validationFields) {
            logEvent('elevenlabs.sound.invalid_parameter', 'warn', { code: field.toUpperCase() });
          }
          if (!failure.validationFields.length) logEvent('elevenlabs.sound.invalid_parameter', 'warn', { code: 'UNSPECIFIED' });
        }
        throw failure;
      }
      const pcm = await response.arrayBuffer();
      return { response, pcm };
    }, SOUND_EFFECT_GENERATION_TIMEOUT_MS, '音效生成超过 120 秒，已停止等待，请稍后重试。');
    const actualDuration = getSoundEffectPcmDuration(pcm.byteLength);

    recordElevenLabsResponseUsage(response, ELEVENLABS_SOUND_MODEL, {
      fallbackCredits: ELEVENLABS_SOUND_EFFECT_CREDITS_PER_GENERATION,
      companyPoints: estimateTimedCompanyPoints(actualDuration, COMPANY_POINTS.soundEffectPerSecond),
      billingQuantity: actualDuration,
      billingUnit: 'second',
    });
    return wrapElevenLabsPcmAsWav(pcm, SOUND_EFFECT_SAMPLE_RATE, ELEVENLABS_SOUND_CHANNELS);
  });
}

export async function generateMusic(
  text: string,
  duration?: number,
  isInstrumental: boolean = true,
  lyrics?: string,
  options?: ElevenLabsMusicOptions,
): Promise<Blob> {
  const qualityMode = resolveQualityMode(options);
  if (isBrowser) {
    return requestBlob('/api/ai/elevenlabs/music', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, duration, isInstrumental, lyrics, qualityMode }),
    });
  }

  // Clean all Chinese and non-English characters from the style prompt to keep the music model prompt focused.
  // Lyrics are preserved below because vocal tracks may intentionally use Chinese lyrics.
  let cleanText = text;
  if (!options?.preserveArrangement && /[\u4e00-\u9fa5]/.test(text)) {
    cleanText = text.replace(/[\u4e00-\u9fa5]/g, '').trim();
    cleanText = cleanText.replace(/[，。；：！？（）“”‘’【】():-]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  if (!cleanText) {
    cleanText = "orchestral game theme music background";
  }

  cleanText = makeMusicPromptPolicyFriendly(cleanText);

  // Video scores carry scene-specific arrangement and cue notes beyond a short style prompt.
  if (!options?.preserveArrangement) cleanText = cleanText.split(/\s+/).slice(0, 45).join(" ");

  const normalizedDurationSeconds = Math.min(600, Math.max(3, duration || 30));
  const musicLengthMs = Math.round(normalizedDurationSeconds * 1000);
  const normalizedLyrics = lyrics?.trim();
  const isProQuality = isElevenLabsProQualityMode(qualityMode);
  const proQualityPrefix = isProQuality
    ? 'Broadcast-ready professional mix, high fidelity, polished arrangement, clear low end, wide stereo image, clean dynamics. '
    : '';
  const musicPrompt = isInstrumental
    ? `${proQualityPrefix}Full-length background instrumental music, no vocals, no speech, no lyrics. Style: ${cleanText}`
    : (normalizedLyrics
        ? `${proQualityPrefix}Complete vocal song with expressive vocals and a full music mix. Style: ${cleanText}. Lyrics:\n${normalizedLyrics}`
        : `${proQualityPrefix}AI Music, complete song with expressive vocals and lyrics, vocal track, full mix: ${cleanText}`);
  const limitedMusicPrompt = musicPrompt.slice(0, 4100);

  logEvent('src/services/elevenLabsService.ts:449', 'info');

  return withElevenLabsApiKey('ElevenLabs music generation', async (apiKey) => {
    for (const model of ELEVENLABS_MUSIC_MODELS) {
      const response = await fetch(
        `https://api.elevenlabs.io/v1/music?output_format=${ELEVENLABS_MUSIC_OUTPUT_FORMAT}`,
        {
          method: "POST",
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            prompt: limitedMusicPrompt,
            music_length_ms: musicLengthMs,
            model_id: model,
            force_instrumental: isInstrumental,
          }),
        },
      );

      if (!response.ok) {
        const message = await getElevenLabsErrorMessage(response);
        if (ELEVENLABS_PROMPT_POLICY_ERROR.test(message)) {
          throw new Error(MUSIC_PROMPT_POLICY_MESSAGE);
        }
        // Only retry explicit provider/model failures. Transport failures and body
        // read failures may have already generated audio, so never retry those.
        const modelUnavailable = /model[_ -]?(?:not[_ -]?found|unavailable|not[_ -]?available|not[_ -]?supported)|model.*(?:not found|does not exist|unavailable|not available|not supported|unsupported|no access|not have access|disabled)|(?:unsupported|unknown|invalid) model/i.test(message);
        const canUseFallback = model === ELEVENLABS_MUSIC_MODEL
          && !isElevenLabsQuotaErrorMessage(message)
          && response.status !== 401 && response.status !== 429
          && (response.status >= 500 || modelUnavailable && [400, 403, 404, 422].includes(response.status));
        if (canUseFallback) {
          logEvent('elevenlabs.music.fallback.music_v2', 'warn');
          continue;
        }
        throw new Error(message);
      }

      recordElevenLabsResponseUsage(response, model, {
        fallbackCredits: estimateTimedCredits(
          normalizedDurationSeconds,
          ELEVENLABS_MUSIC_CREDITS_PER_MINUTE,
        ),
        companyPoints: estimateTimedCompanyPoints(normalizedDurationSeconds, COMPANY_POINTS.musicPerSecond),
        billingQuantity: normalizedDurationSeconds,
        billingUnit: 'second',
      });
      const audio = await response.blob();
      options?.onModelUsed?.(model);
      return audio;
    }
    throw new Error('音乐主模型和备用模型均不可用，请稍后重试。');
  });
}

export async function generateVoice(
  text: string, 
  voiceId: string, 
  stability: number = 0.5, 
  similarity: number = 0.75,
  style: number = 0.05,
  options?: ElevenLabsGenerationOptions,
): Promise<Blob> {
  const qualityMode = resolveQualityMode(options);
  const languageCode = normalizeTtsLanguageCode(options?.languageCode);
  const fallbackText = options?.fallbackText?.trim() || text;
  if (isBrowser) {
    return requestBlob('/api/ai/elevenlabs/voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        fallbackText,
        voiceId,
        stability,
        similarity,
        style,
        qualityMode,
        seed: options?.seed,
        voiceSource: options?.voiceSource,
        publicOwnerId: options?.publicOwnerId,
        voiceName: options?.voiceName,
        ...(languageCode ? { languageCode } : {}),
      }),
    });
  }

  logEvent('src/services/elevenLabsService.ts:523', 'info');

  // Prefer Eleven v4 for quality, while keeping the established models as automatic fallbacks.
  const modelsToTry = ELEVENLABS_TTS_MODELS.filter(modelId => supportsTtsLanguage(modelId, languageCode));
  let lastError: any = null;

  try {
    return await withElevenLabsApiKey('ElevenLabs TTS generation', async (apiKey) => {
      if (options?.voiceSource === 'voice_library') {
        await ensureSharedVoiceAvailableForKey(apiKey, voiceId, options.publicOwnerId, options.voiceName);
      }

      for (const modelId of modelsToTry) {
        try {
          console.log(`Attempting voice generation using model: ${modelId}`);
          const supportsAudioTags = modelId === 'eleven_v4' || modelId === 'eleven_v3';
          const textForModel = supportsAudioTags ? text : fallbackText;
          const voiceSettings = buildElevenLabsTtsVoiceSettings(modelId, stability, similarity, style);
          const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
            method: "POST",
            headers: {
              "xi-api-key": apiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              text: textForModel,
              model_id: modelId,
              ...(languageCode ? { language_code: languageCode } : {}),
              ...(typeof options?.seed === 'number' ? { seed: options.seed } : {}),
              voice_settings: voiceSettings,
            }),
          });

          if (response.ok) {
            recordElevenLabsResponseUsage(response, modelId, {
              fallbackCredits: estimateTextGenerationCredits(textForModel),
              companyPoints: estimateTtsCompanyPoints(textForModel, modelId),
              billingQuantity: countBillableCharacters(textForModel),
              billingUnit: 'character',
            });
            return await response.blob();
          }

          const errorMessage = await getElevenLabsErrorMessage(response);
          logEvent('src/services/elevenLabsService.ts:566', 'warn');
          lastError = new Error(errorMessage);

          if (isElevenLabsQuotaErrorMessage(errorMessage)) {
            throw lastError;
          }

          // If it's a voice not found error (404), don't waste time trying next model on the same key.
          if (response.status === 404 || errorMessage.toLowerCase().includes("not found") || errorMessage.toLowerCase().includes("voice_id")) {
            break;
          }
        } catch (err: any) {
          logEvent('src/services/elevenLabsService.ts:578', 'warn', err);
          lastError = err;
          if (isElevenLabsQuotaErrorMessage(String(err?.message || err || ''))) {
            throw err;
          }
        }
      }

      throw lastError || new Error("Failed to generate voiceover with the selected configuration.");
    });
  } catch (error: any) {
    lastError = error;
  }

  // Fallback if voice ID was not found: try with a configured guaranteed default voice and stable v2 model
  const isVoiceNotFoundError = lastError && (lastError.message.toLowerCase().includes("not found") || lastError.message.toLowerCase().includes("voice_id"));
  const guaranteedFallbackVoiceId: string = '';
  if (!languageCode && isVoiceNotFoundError && guaranteedFallbackVoiceId && voiceId !== guaranteedFallbackVoiceId) {
    logEvent('src/services/elevenLabsService.ts:596', 'warn');
    
    try {
      return await withElevenLabsApiKey('ElevenLabs TTS fallback voice generation', async (apiKey) => {
        const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${guaranteedFallbackVoiceId}`, {
          method: "POST",
          headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            text: fallbackText,
            model_id: "eleven_multilingual_v2",
            voice_settings: {
              stability: stability,
              similarity_boost: similarity,
              style: style,
              use_speaker_boost: true,
            },
          }),
        });

        if (response.ok) {
          recordElevenLabsResponseUsage(response, 'eleven_multilingual_v2', {
            fallbackCredits: estimateTextGenerationCredits(fallbackText),
            companyPoints: estimateTtsCompanyPoints(fallbackText, 'eleven_multilingual_v2'),
            billingQuantity: countBillableCharacters(fallbackText),
            billingUnit: 'character',
          });
          return await response.blob();
        }

        throw new Error(await getElevenLabsErrorMessage(response));
      });
    } catch (fallbackErr: any) {
      throw new Error(`ElevenLabs API fallback failed: ${fallbackErr.message || fallbackErr}`);
    }
  }

  throw lastError || new Error("Failed to generate voiceover with the selected configuration.");
}

export interface ElevenLabsVoice {
  voice_id: string;
  name: string;
  category: string;
  preview_url?: string;
  public_owner_id?: string;
  source?: 'my_voices' | 'voice_library';
  usage_character_count_1y?: number;
  cloned_by_count?: number;
  featured?: boolean;
  language?: string;
  labels?: {
    gender?: string;
    description?: string;
    accent?: string;
    age?: string;
    use_case?: string;
    descriptive?: string;
    language?: string;
    [key: string]: string | undefined;
  };
}

interface ElevenLabsSharedVoice {
  public_owner_id?: string;
  voice_id: string;
  name: string;
  category?: string;
  preview_url?: string;
  gender?: string;
  accent?: string;
  age?: string;
  descriptive?: string;
  use_case?: string;
  description?: string;
  language?: string;
  usage_character_count_1y?: number;
  cloned_by_count?: number;
  featured?: boolean;
}

const normalizeSharedVoice = (voice: ElevenLabsSharedVoice): ElevenLabsVoice => ({
  voice_id: voice.voice_id,
  name: voice.name,
  category: voice.category || 'professional',
  preview_url: voice.preview_url,
  public_owner_id: voice.public_owner_id,
  source: 'voice_library',
  usage_character_count_1y: voice.usage_character_count_1y,
  cloned_by_count: voice.cloned_by_count,
  featured: voice.featured,
  language: voice.language,
  labels: {
    gender: voice.gender,
    description: voice.description || voice.descriptive,
    accent: voice.accent,
    age: voice.age,
    use_case: voice.use_case,
    descriptive: voice.descriptive,
    language: voice.language,
  },
});

const normalizeMyVoice = (voice: ElevenLabsVoice): ElevenLabsVoice => ({
  ...voice,
  source: 'my_voices',
});

const dedupeVoicesById = (voices: ElevenLabsVoice[]) => {
  const seen = new Set<string>();
  return voices.filter(voice => {
    if (!voice.voice_id || seen.has(voice.voice_id)) return false;
    seen.add(voice.voice_id);
    return true;
  });
};

async function fetchSharedVoiceLibrary(apiKey: string): Promise<ElevenLabsVoice[]> {
  const requests = [
    { category: 'high_quality', sort: 'trending' },
    { category: 'professional', sort: 'trending' },
    { category: 'professional', sort: 'usage_character_count_1y' },
  ];

  const voiceLists = await Promise.all(requests.map(async ({ category, sort }) => {
    const params = new URLSearchParams({
      page_size: '100',
      category,
      sort,
      include_live_moderated: 'false',
    });

    const response = await fetch(`https://api.elevenlabs.io/v1/shared-voices?${params.toString()}`, {
      method: 'GET',
      headers: {
        'xi-api-key': apiKey,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      logEvent('src/services/elevenLabsService.ts:739', 'warn');
      return [];
    }

    const data = await response.json();
    return Array.isArray(data.voices)
      ? data.voices.map((voice: ElevenLabsSharedVoice) => normalizeSharedVoice(voice))
      : [];
  }));

  return dedupeVoicesById(voiceLists.flat());
}

export async function fetchAvailableVoices(): Promise<ElevenLabsVoice[]> {
  if (isBrowser) {
    const response = await fetch('/api/ai/elevenlabs/voices', {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      return [];
    }
    const data = await response.json();
    return data.voices || [];
  }

  const apiKeys = getElevenLabsApiKeys();
  if (apiKeys.length === 0) {
    return [];
  }

  const voiceGroups = await Promise.all(apiKeys.map(async (apiKey, index) => {
    try {
      const [libraryVoices, myVoicesResponse] = await Promise.all([
        fetchSharedVoiceLibrary(apiKey),
        fetch("https://api.elevenlabs.io/v2/voices?page_size=100&voice_type=non-default&include_total_count=false", {
          method: "GET",
          headers: {
            "xi-api-key": apiKey,
            Accept: 'application/json',
          }
        }),
      ]);

      let myVoices: ElevenLabsVoice[] = [];
      if (myVoicesResponse.ok) {
        const data = await myVoicesResponse.json();
        myVoices = Array.isArray(data.voices) ? data.voices.map(normalizeMyVoice) : [];
      } else {
        logEvent('src/services/elevenLabsService.ts:787', 'warn');
      }

      if (libraryVoices.length > 0 || myVoices.length > 0) {
        return [...libraryVoices, ...myVoices];
      }

      const response = await fetch("https://api.elevenlabs.io/v1/voices", {
        method: "GET",
        headers: {
          "xi-api-key": apiKey,
          Accept: 'application/json',
        }
      });
      if (!response.ok) {
        logEvent('src/services/elevenLabsService.ts:802', 'warn');
        return [];
      }
      const data = await response.json();
      return Array.isArray(data.voices) ? data.voices.map(normalizeMyVoice) : [];
    } catch (err) {
      logEvent('src/services/elevenLabsService.ts:808', 'error', err);
      return [];
    }
  }));

  return dedupeVoicesById(voiceGroups.flat());
}

export async function generateSpeechToSpeech(
  audioFile: File | Blob,
  voiceId: string,
  stability: number = 0.5,
  similarity: number = 0.75,
  style: number = 0.05,
  options?: Pick<ElevenLabsGenerationOptions, 'voiceSource' | 'publicOwnerId' | 'voiceName'>
): Promise<Blob> {
  if (isBrowser) {
    const proxyFormData = new FormData();
    proxyFormData.append('audio', audioFile);
    proxyFormData.append('voiceId', voiceId);
    proxyFormData.append('stability', String(stability));
    proxyFormData.append('similarity', String(similarity));
    proxyFormData.append('style', String(style));
    if (options?.voiceSource) proxyFormData.append('voiceSource', options.voiceSource);
    if (options?.publicOwnerId) proxyFormData.append('publicOwnerId', options.publicOwnerId);
    if (options?.voiceName) proxyFormData.append('voiceName', options.voiceName);
    return requestBlob('/api/ai/elevenlabs/speech-to-speech', {
      method: 'POST',
      body: proxyFormData,
    });
  }

  console.log(`Generating Speech to Speech with voice ID ${voiceId}`);

  const durationSeconds = await measureBillableAudioDuration(audioFile);

  const formData = new FormData();
  formData.append("audio", audioFile);
  formData.append("model_id", "eleven_multilingual_sts_v2");
  formData.append(
    "voice_settings",
    JSON.stringify({
      stability: stability,
      similarity_boost: similarity,
      style: style,
      use_speaker_boost: true,
    })
  );

  return withElevenLabsApiKey('ElevenLabs speech-to-speech generation', async (apiKey) => {
    if (options?.voiceSource === 'voice_library') {
      await ensureSharedVoiceAvailableForKey(apiKey, voiceId, options.publicOwnerId, options.voiceName);
    }

    const response = await fetch(`https://api.elevenlabs.io/v1/speech-to-speech/${voiceId}`, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
      },
      body: formData,
    });

    if (!response.ok) {
      throw new Error(await getElevenLabsErrorMessage(response));
    }

    recordElevenLabsResponseUsage(response, 'eleven_multilingual_sts_v2', {
      fallbackCredits: estimateTimedCredits(
        durationSeconds,
        ELEVENLABS_AUDIO_PROCESSING_CREDITS_PER_MINUTE,
      ),
      companyPoints: estimateTimedCompanyPoints(
        durationSeconds,
        COMPANY_POINTS.audioProcessingPerSecond,
      ),
      billingQuantity: durationSeconds,
      billingUnit: 'second',
    });
    return await response.blob();
  });
}

export async function translateDubbingAudio(
  audioFile: File | Blob,
  options: TranslateDubbingOptions,
): Promise<TranslateDubbingResult> {
  if (!isBrowser) {
    throw new Error("translateDubbingAudio is only available through the browser API proxy.");
  }

  const proxyFormData = new FormData();
  proxyFormData.append('audio', audioFile, audioFile instanceof File ? audioFile.name : 'source.wav');
  proxyFormData.append('sourceLanguage', options.sourceLanguage || 'auto');
  proxyFormData.append('targetLanguage', options.targetLanguage);
  proxyFormData.append('voiceId', options.voiceId);
  proxyFormData.append('timingMode', options.timingMode);
  proxyFormData.append('qualityMode', options.qualityMode || getElevenLabsQualityMode());

  return requestJson<TranslateDubbingResult>('/api/ai/elevenlabs/translate-dubbing', {
    method: 'POST',
    body: proxyFormData,
  });
}

/**
 * Uses ElevenLabs Automatic Dubbing (Dubbing v2) so speaker identity,
 * emotion, timing, and the original background mix are handled by ElevenLabs.
 */
export async function translateDubbingV2Audio(
  audioFile: File | Blob,
  options: ElevenLabsDubbingV2Options,
): Promise<TranslateDubbingResult> {
  if (!isBrowser) {
    throw new Error('translateDubbingV2Audio is only available through the browser API proxy.');
  }

  const proxyFormData = new FormData();
  proxyFormData.append('audio', audioFile, audioFile instanceof File ? audioFile.name : 'source.wav');
  proxyFormData.append('sourceLanguage', options.sourceLanguage || 'auto');
  proxyFormData.append('targetLanguage', options.targetLanguage);
  proxyFormData.append(
    'cloningStrength',
    String(Math.min(10, Math.max(0, Math.round(options.cloningStrength ?? 7)))),
  );
  proxyFormData.append('outputFormat', options.outputFormat || 'mp3');

  return requestJson<TranslateDubbingResult>('/api/ai/elevenlabs/translate-dubbing-v2', {
    method: 'POST',
    body: proxyFormData,
  });
}

/**
 * Isolates vocals from an audio file (removes background noise, music, etc.)
 * using ElevenLabs Audio Isolation API.
 */
export async function isolateAudio(audioFile: File | Blob): Promise<Blob> {
  if (isBrowser) {
    const proxyFormData = new FormData();
    proxyFormData.append('audio', audioFile);
    return requestBlob('/api/ai/elevenlabs/audio-isolation', {
      method: 'POST',
      body: proxyFormData,
    });
  }

  console.log(`Isolating audio / vocals...`);

  const durationSeconds = await measureBillableAudioDuration(audioFile);

  const formData = new FormData();
  formData.append("audio", audioFile);

  return withElevenLabsApiKey('ElevenLabs audio isolation', async (apiKey) => {
    const response = await fetch("https://api.elevenlabs.io/v1/audio-isolation", {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
      },
      body: formData,
    });

    if (!response.ok) {
      throw new Error(await getElevenLabsErrorMessage(response));
    }

    recordElevenLabsResponseUsage(response, 'audio-isolation', {
      fallbackCredits: estimateTimedCredits(
        durationSeconds,
        ELEVENLABS_AUDIO_PROCESSING_CREDITS_PER_MINUTE,
      ),
      companyPoints: estimateTimedCompanyPoints(
        durationSeconds,
        COMPANY_POINTS.audioProcessingPerSecond,
      ),
      billingQuantity: durationSeconds,
      billingUnit: 'second',
    });
    return await response.blob();
  });
}

/**
 * Transcribes speech from an audio file to text
 * using ElevenLabs Speech to Text API (Scribe model).
 */
export interface SpeechTranscriptionOptions {
  diarize?: boolean;
  numSpeakers?: number;
  signal?: AbortSignal;
}

export interface SpeechTranscriptionResult {
  text: string;
  language_code?: string;
  language_probability?: number;
  words?: Array<{
    text?: string;
    word?: string;
    start?: number;
    end?: number;
    type?: string;
    speaker_id?: string;
    speakerId?: string;
  }>;
  segments?: Array<{
    text?: string;
    start?: number;
    end?: number;
    speaker_id?: string;
    speakerId?: string;
  }>;
}

export async function transcribeSpeech(
  audioFile: File | Blob,
  languageCode?: string,
  tagAudioEvents: boolean = true,
  options: SpeechTranscriptionOptions = {},
): Promise<SpeechTranscriptionResult> {
  if (isBrowser) {
    const proxyFormData = new FormData();
    proxyFormData.append('audio', audioFile, audioFile instanceof File ? audioFile.name : 'audio.wav');
    if (languageCode) {
      proxyFormData.append('languageCode', languageCode);
    }
    proxyFormData.append('tagAudioEvents', String(tagAudioEvents));
    if (options.diarize) proxyFormData.append('diarize', 'true');
    if (typeof options.numSpeakers === 'number' && Number.isFinite(options.numSpeakers)) {
      proxyFormData.append('numSpeakers', String(Math.round(options.numSpeakers)));
    }

    const response = await fetch('/api/ai/elevenlabs/speech-to-text', {
      method: 'POST',
      body: proxyFormData,
      signal: options.signal,
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      throw new Error(formatElevenLabsErrorMessage(String(errorBody.error || `转录服务请求失败 (${response.status})`)));
    }
    return response.json();
  }

  console.log("Transcribing speech to text...");

  const durationSeconds = await measureBillableAudioDuration(audioFile);

  const formData = new FormData();
  formData.append("file", audioFile, audioFile instanceof File ? audioFile.name : "audio.wav");
  formData.append("model_id", "scribe_v2");
  if (languageCode && languageCode !== "auto") {
    formData.append("language_code", languageCode);
  }
  formData.append("tag_audio_events", String(tagAudioEvents));
  if (options.diarize) formData.append("diarize", "true");
  if (typeof options.numSpeakers === 'number' && Number.isFinite(options.numSpeakers)) {
    formData.append("num_speakers", String(Math.round(options.numSpeakers)));
  }

  return withElevenLabsApiKey('ElevenLabs speech-to-text transcription', async (apiKey) => {
    const response = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
      },
      body: formData,
    });

    if (!response.ok) {
      throw new Error(await getElevenLabsErrorMessage(response));
    }

    recordElevenLabsResponseUsage(response, 'scribe_v2', {
      fallbackCredits: estimateTimedCredits(
        durationSeconds,
        ELEVENLABS_SPEECH_TO_TEXT_CREDITS_PER_MINUTE,
      ),
      companyPoints: estimateTimedCompanyPoints(
        durationSeconds,
        COMPANY_POINTS.speechToTextPerSecond,
      ),
      billingQuantity: durationSeconds,
      billingUnit: 'second',
    });
    return await response.json();
  });
}
