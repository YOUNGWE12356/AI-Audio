import { createClientTaskId } from '../utils/clientId';
import type { ElevenLabsVoice } from './elevenLabsService';
import { planTurn, produceTurn, recoverRequest, type StudioInput, type Take } from './studioSession';
import type { StudioProject } from './studioWorkspace';
import { castVoice, studioVoices } from './studioVoices';
import { restoreSkippedScore } from './studioLoop';
import { LAYERS_PER_EVENT, verifyDubbingPlan, type VideoSoundEvent, type VideoSoundLayer } from './videoProductionPlan';
import type { ConversationResult, ConversationTransport, ConversationTurn } from './videoProductionConversation';

type Prompt = Pick<StudioInput, 'instruction' | 'category' | 'time'>;
export type Turn = Prompt & {
  id: string;
  analysisId?: string;
  submitted?: boolean;
  retryAttempt?: number;
  retryable?: boolean;
  failureCode?: string;
  state: 'queued' | 'analyzing' | 'waiting' | 'producing' | 'done' | 'failed';
  status: string;
  result?: ConversationResult;
  base?: Take;
  voice?: ElevenLabsVoice;
  version?: number;
  reply?: string;
};
export type StudioView = { turns: Turn[]; takes: Take[]; version: number; busy: boolean };
const unfinished = (turn: Turn) => !['done', 'failed'].includes(turn.state);

// Analysis can overlap. Only the earliest unfinished turn can start a paid job or commit a mix.
export class StudioConversation {
  private readonly controller = new AbortController();
  private readonly turns: Turn[] = [];
  private readonly takes: Take[];
  private version = 0;

  constructor(private fileName: string, original: Take, private update: (view: StudioView) => void,
    private transport: (action: ConversationTransport, changed: boolean) => void,
    private api = { planTurn, produceTurn }, private checkpoint?: (view: StudioView) => Promise<void>) {
    this.takes = [original];
  }

  private get current() { return this.takes[this.version]; }
  get busy() { return this.turns.some(unfinished); }
  dispose() { this.controller.abort(); }
  private view() {
    return { turns: this.turns.map(t => ({ ...t })), takes: [...this.takes], version: this.version, busy: this.busy };
  }
  private publish(save = false) {
    if (this.controller.signal.aborted) return;
    const view = this.view();
    this.update(view);
    if (save) void this.checkpoint?.(view).catch(() => {});
  }
  restore(project: StudioProject, pause = false) {
    this.takes.splice(0, this.takes.length, ...project.takes);
    this.version = project.version;
    this.turns.splice(0, this.turns.length, ...project.turns.map(({ baseVersion, ...turn }): Turn => ({ ...turn,
      base: baseVersion === undefined ? undefined : this.takes[baseVersion],
      state: turn.state === 'analyzing' ? 'queued' : turn.state === 'producing' ? 'waiting' : turn.state })));
    if (pause || !this.busy) this.publish();
    else this.pump();
  }
  select(version: number) {
    if (this.busy || !this.takes[version]) return;
    this.version = version;
    this.publish(true);
  }
  confirmExport(version: number, id: string, cut: import('./studioExport').ClipCut) {
    const take = this.takes[version];
    if (!take) return;
    take.exportCuts = { ...take.exportCuts, [id]: cut };
    this.publish(true);
  }
  send(prompt: Prompt, voice?: ElevenLabsVoice) {
    this.turns.push({ ...prompt, voice, id: createClientTaskId(), state: 'queued', status: '等待分析' });
    this.pump();
  }
  replaceVoice(voice: ElevenLabsVoice) {
    const base = this.current;
    if (!this.version || this.busy || voice.voice_id === base.voice?.voice_id) return;
    const layers: VideoSoundLayer[] = base.mix.clips.filter(c => c.type === 'dubbing' && c.text?.trim()).map((clip, i) => {
      const end = Math.min(base.duration, clip.start + (clip.subtitleDuration || clip.duration));
      return { layerId: `voice-${i}`, priority: 'core', trackType: 'dubbing', targetClipId: clip.id,
        role: clip.name, attack: clip.start, hit: null, actionEnd: end, tailEnd: end, dialogue: clip.text,
        languageCode: clip.languageCode, dubbingEmotion: clip.dubbingEmotion, requirement: clip.description || '保留原台词与时间。', exclude: [] };
    });
    if (!layers.length) return;
    const events: VideoSoundEvent[] = [];
    for (let i = 0; i < layers.length; i += LAYERS_PER_EVENT) {
      events.push({ eventId: `recast-${i}`, picture: '沿用原配音位置', layers: layers.slice(i, i + LAYERS_PER_EVENT) });
    }
    const instruction = `将第 ${this.version} 版的配音换成 ${voice.name}`;
    const plan = verifyDubbingPlan({ schemaVersion: 1, videoDuration: base.duration, soundDirection: instruction,
      scope: { voiceOver: true, music: false, soundEffects: false, originalAudio: true }, timingBasis: '原配音时间',
      phases: [{ start: 0, end: base.duration, focus: '只更换配音音色' }], events });
    this.turns.push({ id: createClientTaskId(), state: 'waiting', status: '等待制作', time: 0, category: base.category,
      base, voice, instruction, result: { plan, mode: 'auto', edits: [], message: `配音音色：${voice.name}。其他轨道保持不变。` } });
    this.pump();
  }
  retry(id: string, category?: Turn['category']) {
    const turn = this.turns.find(t => t.id === id && (t.state === 'failed' || t.retryable));
    if (!turn || this.busy || turn !== this.turns.at(-1) || !turn.base
      || (turn.base !== this.current && turn.version !== this.version)) return;
    // A submitted job is bound to its original category and request ID.
    if (!turn.result && category) turn.category = category;
    if (turn.result?.plan && turn.submitted) {
      const plan = restoreSkippedScore(turn.result.plan, turn.category);
      if (plan !== turn.result.plan) {
        const skipped = plan.recovery?.skipped;
        turn.result = { ...turn.result, plan, message: plan.soundDirection + (skipped?.length ? `\n未通过校验，已跳过：${skipped.join('、')}` : '') };
      }
      turn.retryAttempt = (turn.retryAttempt ?? 0) + 1;
    }
    turn.state = turn.result ? 'waiting' : 'queued';
    turn.failureCode = undefined;
    turn.reply = undefined;
    turn.analysisId = undefined;
    turn.submitted = false;
    this.pump();
  }

  private input(turn: Turn): StudioInput {
    const previous = this.turns.slice(0, this.turns.indexOf(turn));
    const history: ConversationTurn[] = [];
    for (const item of previous) {
      history.push({ role: 'user', text: item.instruction });
      if (item.reply || item.state === 'failed') history.push({ role: 'assistant', text: item.reply || '本条制作失败，未加入工程。' });
    }
    return { fileName: this.fileName, videoDuration: this.current.duration, take: this.current, time: turn.time,
      instruction: turn.instruction, category: turn.category, history: history.slice(-8),
      pendingInstructions: previous.filter(unfinished).slice(-8).map(t => t.instruction) };
  }

  private pump() {
    if (this.controller.signal.aborted) return;
    let slots = 2 - this.turns.filter(t => t.state === 'analyzing').length;
    const head = this.turns.find(unfinished);
    if (head?.state === 'waiting') {
      const result = head.result!;
      const edits = result.edits.length || result.trackEdits?.length || result.transport || result.plan?.events.some(e => e.layers.some(l => l.targetClipId));
      if (result.afterPrevious || (!head.retryAttempt && head.base !== this.current && edits)) {
        head.state = 'queued';
        head.result = undefined;
        head.analysisId = undefined;
      } else {
        if (!head.retryAttempt) head.base = this.current;
        head.state = 'producing';
        head.status = '正在制作…';
        void this.work(head, false);
      }
    }
    for (const turn of this.turns) {
      if (slots <= 0) break;
      if (turn.state !== 'queued') continue;
      slots--;
      turn.base = this.current;
      turn.state = 'analyzing';
      turn.status = '正在分析画面和声音…';
      void this.work(turn, true);
    }
    this.publish(true);
  }

  private async work(turn: Turn, analyze: boolean) {
    const signal = this.controller.signal;
    const input = this.input(turn);
    // A partial preview is a separate take. Apply the original edits exactly once.
    if (turn.retryAttempt && turn.base) input.take = turn.base;
    const progress = (text: string) => { if (turn.status !== text) { turn.status = text; this.publish(); } };
    try {
      if (analyze) {
        const resume = turn.analysisId;
        turn.analysisId ??= createClientTaskId();
        if (this.checkpoint && !resume) await this.checkpoint(this.view());
        signal.throwIfAborted();
        const result = resume ? await recoverRequest<ConversationResult>(`conversation/${resume}`, signal)
          : await this.api.planTurn({ ...input, analysisId: turn.analysisId }, signal);
        signal.throwIfAborted();
        if (result.planningFailure) throw new Error(result.planningFailure);
        if (result.afterPrevious && !input.pendingInstructions?.length) throw new Error('无法定位需要修改的声音，请补充说明。');
        turn.result = result;
        turn.state = 'waiting';
        turn.status = result.afterPrevious ? '已理解要求，等待前面的制作结果' : '分析完成，等待制作';
        return;
      }
      const result = turn.result!;
      let production = result;
      if (result.plan?.scope.voiceOver) {
        for (const layer of result.plan.events.flatMap(event => event.layers)) {
          if (layer.trackType !== 'dubbing' || !layer.targetClipId) continue;
          const old = input.take.mix.clips.find(c => c.id === layer.targetClipId);
          if (!old) continue;
          layer.dubbingEmotion ??= old.dubbingEmotion;
          if (old.text === layer.dialogue) layer.languageCode ??= old.languageCode;
        }
        if (!turn.voice && input.take.voice && !result.changeVoice) turn.voice = input.take.voice;
        if (!turn.voice && !turn.submitted) {
          progress('正在匹配 ElevenLabs 音色…');
          try {
            const voices = await studioVoices(signal);
            signal.throwIfAborted();
            turn.voice = castVoice(voices, input, result);
          } catch (error) {
            signal.throwIfAborted();
            const { status, code } = error as { status?: number; code?: string };
            if (turn.submitted || turn.retryAttempt || (code !== 'NO_MATCHING_VOICE' && ![502, 503, 504].includes(status ?? 0))
              || /AUTH|QUOTA|LIMIT|POINTS/.test(code ?? '')) throw error;
            // Preserve the full plan for retry. The receipt can then reuse the other tracks.
            const events = result.plan.events.map(event => ({ ...event, layers: event.layers.filter(l => l.trackType !== 'dubbing') }))
              .filter(event => event.layers.length);
            if (!events.length || result.edits.length || result.trackEdits?.length || result.transport) throw error;
            production = { ...result, plan: { ...result.plan, scope: { ...result.plan.scope, voiceOver: false }, events } };
          }
        }
      } else turn.voice = undefined;
      const resume = !!turn.submitted;
      turn.submitted = !!result.plan;
      if (this.checkpoint && !resume) await this.checkpoint(this.view());
      signal.throwIfAborted();
      const { next, issues, retryable } = await this.api.produceTurn(input, production, turn.id, signal, progress, turn.voice, resume, turn.retryAttempt);
      signal.throwIfAborted();
      if (production !== result) issues.push('暂时无法匹配 ElevenLabs 音色，可重试补做配音。');
      turn.retryable = production !== result || retryable;
      const action = result.transport;
      let feedback = '';
      if (next) {
        this.version = this.takes.push(next) - 1;
        turn.version = this.version;
      } else if (action?.action === 'undo' || action?.action === 'redo') {
        const target = this.version + (action.action === 'undo' ? -1 : 1);
        if (this.takes[target]) this.version = target;
        else feedback = '没有可切换的版本。';
      }
      turn.reply = [result.message, feedback, issues.length ? `未完成的声音\n${issues.join('\n')}` : ''].filter(Boolean).join('\n');
      turn.state = 'done';
      turn.status = issues.length || result.plan?.recovery?.skipped.length ? (next ? '部分完成' : '未完成') : '已完成';
      if (action) this.transport(action, !!next);
    } catch (cause) {
      if (signal.aborted) return;
      turn.state = 'failed';
      turn.failureCode = (cause as { code?: string }).code;
      turn.status = (cause as Error).message || '处理失败，请重试。';
    } finally {
      this.pump();
    }
  }
}
