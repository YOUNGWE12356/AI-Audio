import { createDesignAudioPreview, createSemanticAnalysisClip } from '../utils/audioPreview';
export { createSemanticAnalysisClip } from '../utils/audioPreview';
import { analyzeDecodedAudio, type AnalyzerResult } from '../utils/audioMetrics';
import { createAudioEvidence } from '../utils/audioEvidence';
import { FACTORY_METER_SAMPLE_RATE, measureFactoryLoudness } from './audioFactoryLoudness';

export async function extractLocalAudioEvidence(file: File, signal?: AbortSignal) {
  return (await prepareAudioReference(file, signal)).audioMetrics;
}

export async function prepareAudioReference(file: File, signal?: AbortSignal, includePreview = false) {
  signal?.throwIfAborted();
  if (file.size > 100 * 1024 * 1024) throw new Error('音频超过 100MB，请先压缩或截取后分析。');
  const buffer = await decodeAudioFile(file);
  signal?.throwIfAborted();
  // Keep long files bounded; every caller receives the exact coverage.
  const length = Math.min(buffer.length, Math.floor(buffer.sampleRate * 300));
  const analyzed = {
    duration: length / buffer.sampleRate, sampleRate: buffer.sampleRate,
    numberOfChannels: buffer.numberOfChannels, length,
    getChannelData: (index: number) => buffer.getChannelData(index).subarray(0, length),
  } as AudioBuffer;
  const result = analyzeDecodedAudio(analyzed, file.name);
  signal?.throwIfAborted();
  const audioMetrics = createAudioEvidence(result, buffer.duration);
  const data = includePreview ? await createDesignAudioPreview(analyzed) : undefined;
  signal?.throwIfAborted();
  return { audioMetrics, data };
}

export async function decodeAudioFile(file: File, sampleRate?: number) {
  const arrayBuffer = await file.arrayBuffer();
  const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
  const audioCtx = sampleRate ? new AudioContextClass({ sampleRate }) : new AudioContextClass();
  try {
    return await audioCtx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await audioCtx.close();
  }
}
const requestGlobalMusicAnalysis = async (
  file: File,
  buffer: AudioBuffer,
  localResult: AnalyzerResult,
  signal?: AbortSignal,
) => {
  const formData = new FormData();
  formData.append('metadata', JSON.stringify({
    sourceName: file.name,
    duration: localResult.duration,
    bpm: localResult.bpm.value,
    keyName: localResult.key.name,
    localMode: localResult.musicalMode.name,
    localModeConfidence: localResult.musicalMode.confidence,
    tempo: localResult.bpm,
    key: localResult.key,
    musicalMode: localResult.musicalMode,
    chords: localResult.chords,
    audioProfile: localResult.audioProfile,
  }));
  formData.append(
    'audio',
    createSemanticAnalysisClip(buffer),
    `${file.name.replace(/\.[^/.]+$/, '') || 'music'}-semantic-analysis.wav`,
  );

  const response = await fetch('/api/ai/audio-analysis/semantic', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: formData,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(150_000)]) : AbortSignal.timeout(150_000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || `全球风格与调式分析失败（${response.status}）。`);
  }
  if (!payload?.analysis) throw new Error('全球风格与调式分析未返回有效结果。');
  return {
    ...payload.analysis,
    model: payload.model,
  } as NonNullable<AnalyzerResult['globalAnalysis']>;
};

export async function analyzeAudioFile(file: File, options: { signal?: AbortSignal; semantic?: boolean; onStage?: (stage: string) => void } = {}): Promise<AnalyzerResult> {
  options.signal?.throwIfAborted();
  options.onStage?.('读取和解码音频');
  const buffer = await decodeAudioFile(file, FACTORY_METER_SAMPLE_RATE);
  options.signal?.throwIfAborted();
  options.onStage?.('计算 BPM、调性和音频指标');
  const localResult = analyzeDecodedAudio(buffer, file.name);
  localResult.integratedLufs = measureFactoryLoudness(buffer).lufs;
  options.signal?.throwIfAborted();
  if (options.semantic === false) return { ...localResult, semanticSkipped: true };
  try {
    options.onStage?.('GPT 深度听音与指标分析');
    const globalAnalysis = await requestGlobalMusicAnalysis(file, buffer, localResult, options.signal);
    return {
      ...localResult,
      globalAnalysis,
      instruments: globalAnalysis.analysisBasis === 'audio' && globalAnalysis.instruments?.length
        ? globalAnalysis.instruments : localResult.instruments,
      productionNotes: globalAnalysis.productionNotes?.length ? globalAnalysis.productionNotes : localResult.productionNotes,
    };
  } catch (error: any) {
    options.signal?.throwIfAborted();
    return {
      ...localResult,
      semanticError: error?.name === 'TimeoutError' ? 'GPT 分析超时，请稍后重试。' : error?.message || 'GPT 分析失败，请稍后重试。',
    };
  }
}
