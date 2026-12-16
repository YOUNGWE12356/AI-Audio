import type { StudioView, Turn } from './studioConversation';
import type { StudioCategory } from './studioCategories';
import type { Take } from './studioSession';
import type { ProductionRun } from './videoProductionWorkflow';
import type { ElevenLabsVoice } from './elevenLabsService';
import { VIDEO_PRODUCTION_WORKFLOW_ENDPOINT } from './videoProductionPlan';
import { forgetProjectVideoSource } from './projectVideoRecovery';

export type StudioSource = { fileName: string; sourceId: string; title: string; digest: string; preferredVoice?: ElevenLabsVoice };
export type StudioProject = StudioSource & { schema: 1; category: StudioCategory; version: number; takes: Take[];
  turns: (Omit<Turn, 'base'> & { baseVersion?: number })[] };
export const sourceOwner = 'video-audio-studio:v1';
const endpoint = `${VIDEO_PRODUCTION_WORKFLOW_ENDPOINT}/workspace`;

// Old previews could report an interruption while a different preview was still
// producing. Only reattach the last submitted turn on its unchanged base take.
async function reconcileInterruption(project: StudioProject, signal: AbortSignal) {
  const turn = project.turns.at(-1);
  if (!turn?.submitted || turn.state !== 'failed' || turn.version !== undefined || turn.baseVersion !== project.version
    || !(turn.failureCode === 'VIDEO_PRODUCTION_INTERRUPTED' || (!turn.failureCode && turn.status?.startsWith('制作已中断')))
    || !turn.result?.plan || turn.result.afterPrevious || turn.result.transport || !Array.isArray(turn.result.edits)
    || project.turns.some(t => t.state !== 'done' && t.state !== 'failed')) return;
  const take = project.takes[project.version];
  const plan = turn.result.plan;
  const layers = plan.events.flatMap(event => event.layers);
  if (!layers.length || take.duration !== plan.videoDuration || layers.some(layer => layer.targetClipId &&
    !take.mix.clips.some(c => c.id === layer.targetClipId && c.type === (layer.trackType ?? 'sfx')))) return;
  const response = await fetch(`${VIDEO_PRODUCTION_WORKFLOW_ENDPOINT}/jobs/${encodeURIComponent(turn.id)}`, { signal, cache: 'no-store' });
  if (!response.ok) return;
  const run: ProductionRun = await response.json();
  if (run.requestId !== turn.id || (run.attempt ?? 0) !== (turn.retryAttempt ?? 0)
    || !['running', 'completed'].includes(run.status) || run.layers.length !== layers.length
    || !layers.every(layer => run.layers.some(row => row.layerId === layer.layerId && (run.status === 'running'
      || (row.status === 'completed' && row.assets?.length))))) return;
  turn.state = 'waiting';
  turn.failureCode = undefined;
  turn.status = '正在恢复已提交的制作任务…';
}

export function snapshot(source: StudioSource, category: StudioCategory, view: StudioView): StudioProject {
  return { ...source, schema: 1, category, version: view.version, takes: view.takes,
    turns: view.turns.map(({ base, ...turn }) => turn.state === 'done' && !turn.retryable
      ? { ...turn, result: undefined, voice: undefined }
      : { ...turn, baseVersion: base && view.takes.indexOf(base) }) };
}

export function relink(project: StudioProject, fileName: string, videoUrl: string): StudioProject {
  return { ...project, fileName, takes: project.takes.map((take, i) => ({ ...take, videoUrl: i ? take.videoUrl : videoUrl,
    mix: { ...take.mix, clips: take.mix.clips.map(c => c.type === 'original' ? { ...c, audioUrl: `/uploads/${fileName}` } : c) } })) };
}

export async function fingerprint(file: File) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export class StudioWorkspace {
  expiresAt?: number;
  private revision?: string;
  private pending = Promise.resolve();
  private latest?: { value: string; write: Promise<void> };
  async load(signal: AbortSignal): Promise<StudioProject | null> {
    const response = await fetch(endpoint, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('无法读取已保存的工作区，请刷新重试。');
    const { revision, project, expiresAt, expiredSourceId } = await response.json();
    if (typeof revision !== 'string' || (project !== null && project?.schema !== 1)) throw new Error('工作区版本不兼容，请刷新页面后重试。');
    this.revision = revision;
    this.expiresAt = expiresAt;
    if (!project && expiredSourceId) await forgetProjectVideoSource(sourceOwner, expiredSourceId).catch(() => {});
    if (project) {
      this.latest = { value: JSON.stringify(project), write: Promise.resolve() };
      // A failed receipt lookup must not prevent opening the saved versions.
      await reconcileInterruption(project, AbortSignal.any([signal, AbortSignal.timeout(10000)])).catch(() => signal.throwIfAborted());
    }
    return project;
  }
  save(project: StudioProject | null) {
    // Serialize now, before the queue advances. A stale tab cannot overwrite a newer version or resurrect a cleared project.
    const value = JSON.stringify(project);
    if (this.latest?.value === value) return this.latest.write;
    const write = this.pending.then(async () => {
      if (this.revision === undefined) throw new Error('工作区未加载，请刷新后重试。');
      const body = `{"revision":${JSON.stringify(this.revision)},"project":${value}}`;
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await fetch(endpoint, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body,
            keepalive: body.length < 15000, signal: AbortSignal.timeout(20000) });
          if (response.status === 409) {
            // A lost acknowledgement can look like another writer. Only adopt an identical snapshot.
            const latest = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
            const stored = latest.ok && await latest.json();
            if (!stored || JSON.stringify(stored.project) !== value) throw new Error('另一个窗口已更新工程。请刷新读取最新版本。');
            this.revision = stored.revision;
            this.expiresAt = stored.expiresAt;
            return;
          }
          if (!response.ok) throw new Error('工程保存失败，请保持页面打开并重试。');
          const saved = await response.json();
          this.revision = saved.revision;
          this.expiresAt = saved.expiresAt;
          return;
        } catch (cause) {
          if (!(cause instanceof TypeError) && (cause as Error).name !== 'TimeoutError') throw cause;
          if (attempt >= 2) throw new Error('暂时无法连接保存服务，请保持页面打开，连接恢复后重试保存。', { cause });
          await new Promise<void>(resolve => setTimeout(resolve, 750 * 2 ** attempt));
        }
      }
    });
    this.latest = { value, write };
    this.pending = write.catch(() => { if (this.latest?.write === write) this.latest = undefined; });
    return write;
  }
}
