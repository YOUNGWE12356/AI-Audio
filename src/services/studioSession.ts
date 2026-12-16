import type { ConversationResult, ConversationTurn } from './videoProductionConversation';
import type { ProductionDelivery, ProductionRun } from './videoProductionWorkflow';
import type { ElevenLabsVoice } from './elevenLabsService';
import { VIDEO_PRODUCTION_WORKFLOW_ENDPOINT as api } from './videoProductionPlan';
import { masterLevels, type StudioCategory } from './studioCategories';
import { audibleClips, reviseMix, type Mix } from './studioMix';

export async function studioRequest<T>(url: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(url, { signal, ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Object.assign(new Error(data?.error || `请求失败（${response.status}），请稍后再试。`),
    { status: response.status, code: data?.code });
  return data;
}

export type Take = { mix: Mix; videoUrl: string; audioUrl?: string; direction?: string; category: StudioCategory; duration: number; voice?: ElevenLabsVoice;
  exportCuts?: Record<string, import('./studioExport').ClipCut> };
export type StudioInput = { fileName: string; videoDuration: number; instruction: string; category: StudioCategory;
  time: number; history: ConversationTurn[]; take: Take; pendingInstructions?: string[]; analysisId?: string };

export async function planTurn(input: StudioInput, signal: AbortSignal) {
  const { take, ...params } = input;
  const result = await studioRequest<ConversationResult>(`${api}/conversation`, signal,
    { ...params, ...take.mix, priorDirection: take.direction });
  if (!result.message || !Array.isArray(result.edits)) throw new Error('没有收到有效的分析结果，请重试。');
  return result;
}

// A retry continues with the same job ID, including when the initial response was lost.
export async function produceTurn(input: StudioInput, result: ConversationResult, requestId: string, signal: AbortSignal,
  progress: (text: string) => void, voice?: ElevenLabsVoice, resume = false, retryAttempt?: number): Promise<{ issues: string[]; next?: Take; retryable?: boolean }> {
  const { fileName: videoName, videoDuration: timelineDuration, category, take } = input;
  let run: ProductionRun | undefined;
  const plan = result.plan && { ...result.plan, events: result.plan.events.map(event => ({ ...event, layers: event.layers.map(layer => {
    const prior = layer.targetClipId && take.mix.clips.find(c => c.id === layer.targetClipId);
    return prior && !layer.exportRole && prior.exportRole ? { ...layer, exportRole: prior.exportRole } : layer;
  }) })) };
  if (plan) {
    const layerIds = plan.events.flatMap(event => event.layers.map(layer => layer.layerId));
    progress(retryAttempt || resume ? '正在核对已完成的声音…' : `正在制作声音 0/${layerIds.length}`);
    const readJob = () => recoverRequest<ProductionRun>(`jobs/${requestId}`, signal, progress);
    if (resume) run = await readJob();
    else {
      try {
        run = await studioRequest<ProductionRun>(`${api}/jobs`, signal, { requestId, retryAttempt, videoName, category, plan, layerIds, mode: result.mode,
          note: '', voiceId: voice?.voice_id, voiceName: voice?.name, voiceSource: voice?.source, publicOwnerId: voice?.public_owner_id });
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof TypeError)) throw error;
        // The server may already have accepted this job. Only read its receipt.
        progress('连接中断，正在核对原任务…');
        run = await readJob();
      }
    }
    while (run.status === 'running') {
      const done = run.layers.filter(row => row.status === 'completed' || row.status === 'failed').length;
      progress(`${retryAttempt ? '正在补做缺失的声音' : '正在制作声音'} ${done}/${layerIds.length}`);
      await new Promise<void>(resolve => setTimeout(resolve, 1800));
      signal.throwIfAborted();
      run = await readJob();
    }
    const failed = run.layers.filter(row => row.status === 'failed');
    if (failed.length && (failed.length === run.layers.length || failed.some(row => row.code === 'STORAGE_LIMIT_EXCEEDED'))) {
      const completed = run.layers.filter(row => row.status === 'completed').length;
      const cause = failed.find(row => row.code === 'STORAGE_LIMIT_EXCEEDED' || row.code === 'COMPANY_POINTS_EXCEEDED') ?? failed[0];
      const retained = completed ? `本次已保留 ${completed} 层声音。` : '';
      throw Object.assign(new Error(`${cause.message || '部分声音制作失败。'}${retained}本次还需制作 ${failed.length} 层，已有版本不受影响。`), { code: cause.code });
    }
  }
  const { mix, issues, changed } = reviseMix(take.mix, result, category, run);
  if (!changed) return { issues, next: undefined, retryable: run?.layers.some(row => row.status === 'failed') };
  const delivery = await renderMix(videoName, { mix, duration: timelineDuration, category }, signal, progress);
  const speech = mix.clips.filter(c => c.type === 'dubbing');
  const recast = speech.some(c => !take.mix.clips.some(old => old.audioUrl === c.audioUrl));
  return { issues, retryable: run?.layers.some(row => row.status === 'failed'), next: { mix, videoUrl: delivery.videoUrl, audioUrl: delivery.audioUrl, direction: result.message, category,
    duration: timelineDuration, voice: recast ? voice : speech.length ? take.voice : undefined } };
}

export async function recoverRequest<T>(path: string, signal: AbortSignal, progress?: (text: string) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await fetch(`${api}/${path}`, { signal, cache: 'no-store' });
      if (response.status === 404) throw new Error('未找到上次任务记录，已保留工程。请确认后再重试。');
      if (response.status === 429) {
        const detail = await response.json().catch(() => null);
        if (detail?.code === 'COMPANY_POINTS_EXCEEDED') throw Object.assign(new Error('个人积分不足，请追加积分后继续。'), { code: detail.code });
      }
      if (!response.ok) throw Object.assign(new Error('暂时无法读取上次任务，请稍后重试。'), { status: response.status });
      return await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TypeError) && ![502, 503, 504].includes((error as { status?: number }).status ?? 0)) throw error;
      if (attempt >= 3) throw new Error('制作服务暂时无法连接。恢复后请继续原任务，无需重新发送。', { cause: error });
      progress?.('连接中断，正在重新读取任务进度…');
      await new Promise<void>(resolve => setTimeout(resolve, 750 * 2 ** attempt));
    }
  }
}

export async function renderMix(videoName: string, { mix, duration: timelineDuration, category }: Pick<Take, 'mix' | 'duration' | 'category'>,
  signal: AbortSignal, progress: (text: string) => void) {
  const clips = audibleClips(mix);
  if (!clips.length) throw new Error('当前没有可听的声音，已保留上一版。');
  progress('正在混音并检查成片…');
  const delivery = await studioRequest<ProductionDelivery>(`${api}/delivery`, signal,
    { videoName, timelineDuration, targetLufs: masterLevels[category], clips });
  if (!delivery.videoUrl || !delivery.audioUrl) throw new Error('没有收到可播放的成片。');
  return delivery;
}
