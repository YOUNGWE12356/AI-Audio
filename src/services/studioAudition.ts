import { cutClip, fullCut, type ClipCut, type RenderClip } from './studioExport';

type Row = { clip: { id: string; name: string }; render: RenderClip };
type Voice = { node: AudioBufferSourceNode; gain: GainNode };
type Listener = (time: number, solo: string | null, running: boolean) => void;
export const toGain = (db = 0) => 10 ** (db / 20);

// The rendered buffer already starts at the clip's in-point and runs on the subtitle clock.
function auditionSource(clip: RenderClip) {
  const { audioUrl, sourceOffset, duration, speed = 1 } = clip;
  if (clip.loop || speed === 1) return { key: audioUrl, offset: clip.loop ? 0 : sourceOffset };
  const body = JSON.stringify({ audioUrl, sourceOffset, duration, speed });
  return { key: body, offset: 0, body };
}

// One audio clock for the entire dialog. The waveform and mixer share each decode.
export class StudioAudition {
  private context?: AudioContext;
  private output?: DynamicsCompressorNode;
  private abort = new AbortController();
  private cache = new Map<string, Promise<AudioBuffer>>();
  private decoded = new Map<string, AudioBuffer>();
  private voices = new Map<string, Voice>();
  private listeners = new Set<Listener>();
  private frame = 0;
  private generation = 0;
  private origin = 0;
  private cursor = 0;
  private end = 0;
  private solo: string | null = null;
  private running = false;
  private loading = false;
  private cuts: Record<string, ClipCut>;
  constructor(private rows: Row[], private duration: number, initial: Record<string, ClipCut>, private message: (text: string) => void) {
    this.cuts = { ...initial };
  }

  async load(clip: RenderClip) {
    const { key, offset, body } = auditionSource(clip);
    const existing = this.cache.get(key);
    if (existing) return { audio: await existing, offset };
    const { signal } = this.abort;
    const request = (async () => {
      const response = body ? await fetch('/api/video/production/audition', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal,
      }) : await fetch(clip.audioUrl, { signal });
      if (!response.ok) throw new Error('无法读取音频');
      const data = await response.arrayBuffer();
      signal.throwIfAborted();
      const decoder = new OfflineAudioContext(2, 1, clip.duration > 120 ? 24000 : 48000);
      const buffer = await decoder.decodeAudioData(data);
      signal.throwIfAborted();
      this.decoded.set(key, buffer);
      return buffer;
    })();
    this.cache.set(key, request);
    try { return { audio: await request, offset }; }
    catch (error) {
      if (this.cache.get(key) === request) this.cache.delete(key);
      throw error;
    }
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    listener(this.position, this.solo, this.running);
    return () => { this.listeners.delete(listener); };
  }
  private get position() { return this.running ? Math.max(this.cursor, this.context!.currentTime - this.origin) : this.cursor; }
  private tick = () => {
    const time = this.position;
    if (this.running && time >= this.end) { this.stop(); return; }
    this.listeners.forEach(listener => listener(time, this.solo, this.running));
    if (this.running) this.frame = requestAnimationFrame(this.tick);
  };
  private cancel() {
    this.generation++;
    cancelAnimationFrame(this.frame);
    for (const { node } of this.voices.values()) { node.stop(); node.disconnect(); }
    this.voices.clear(); this.running = false; this.loading = false;
  }
  stop() {
    this.cancel(); this.cursor = 0; this.solo = null; this.message(''); this.tick();
  }
  dispose() {
    this.cancel(); this.abort.abort(); this.abort = new AbortController();
    this.cache.clear(); this.decoded.clear();
    void this.context?.close(); this.context = undefined; this.output = undefined;
  }
  toggleMix() {
    if (!this.solo && (this.running || this.loading)) {
      this.cursor = this.position; this.cancel(); this.message(''); this.tick();
    } else void this.start(null, this.solo ? 0 : this.cursor);
  }
  seek(time: number) {
    if (!this.solo && this.running) void this.start(null, time);
    else { this.cancel(); this.solo = null; this.cursor = time; this.message(''); this.tick(); }
  }
  play(id: string, from?: number) {
    const row = this.rows.find(r => r.clip.id === id)!;
    const cut = this.cuts[id] ?? fullCut(row.render);
    if (from === undefined && this.solo === id) { this.stop(); return; }
    if (from !== undefined && this.running && !this.solo && from >= cut.start && from < cut.end && row.render.startTime + from < this.duration) {
      this.seek(row.render.startTime + from); return;
    }
    void this.start(id, from ?? cut.start);
  }
  edit(id: string, cut: ClipCut) {
    const row = this.rows.find(r => r.clip.id === id)!;
    const prev = this.cuts[id] ?? fullCut(row.render);
    this.cuts[id] = cut;
    if (!this.running || (this.solo && this.solo !== id)) return;
    const voice = this.voices.get(id);
    if (prev.start === cut.start && prev.end === cut.end && prev.fadeIn === cut.fadeIn && prev.fadeOut === cut.fadeOut) {
      voice?.gain.gain.setTargetAtTime(toGain(cut.gainDb), this.context!.currentTime, .008);
    } else if (this.solo) this.stop();
    else {
      voice?.node.stop(); voice?.node.disconnect(); this.voices.delete(id);
      this.schedule(row, this.position);
    }
  }

  private async start(id: string | null, time: number) {
    this.cancel();
    const token = this.generation;
    this.solo = id; this.cursor = time >= this.duration && !id ? 0 : time;
    this.loading = true; this.message('');
    const rows = id ? this.rows.filter(r => r.clip.id === id) : this.rows;
    try {
      const ctx = this.context ??= new AudioContext();
      if (!this.output) {
        const guard = this.output = ctx.createDynamicsCompressor();
        guard.threshold.value = -3; guard.knee.value = 2; guard.ratio.value = 18; guard.attack.value = .002; guard.release.value = .08;
        guard.connect(ctx.destination);
      }
      await ctx.resume();
      if (token !== this.generation) return;
      let next = 0, done = 0;
      const worker = async () => {
        while (next < rows.length && token === this.generation) {
          const row = rows[next++];
          if (!this.decoded.has(auditionSource(row.render).key)) {
            try { await this.load(row.render); }
            catch { throw new Error(`无法读取「${row.clip.name}」，请重试。`); }
          }
          if (token === this.generation && !id) this.message(`准备试听 ${++done}/${rows.length}`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(rows.length, 4) }, worker));
      if (token !== this.generation) return;
      this.loading = false; this.message('');
      this.origin = ctx.currentTime + .025 - this.cursor; this.end = this.duration;
      for (const row of rows) this.schedule(row, this.cursor);
      this.running = true; this.tick();
    } catch (error) {
      if (token !== this.generation) return;
      this.stop(); this.message((error as Error).message || '播放失败，请重试。');
    }
  }

  private schedule({ render, clip: { id } }: Row, cursor: number) {
    const source = auditionSource(render);
    const ctx = this.context!, buffer = this.decoded.get(source.key)!;
    const cut = this.cuts[id] ?? fullCut(render);
    // Clicking outside a selection auditions the original without destroying the selection.
    const selection = this.solo && (cursor < cut.start || cursor >= cut.end) ? fullCut(render) : cut;
    const edited = cutClip(render, selection);
    const start = (this.solo ? 0 : render.startTime) + selection.start;
    const end = start + (this.solo ? selection.end - selection.start : edited.duration);
    if (this.solo) this.end = end;
    const point = Math.max(start, cursor);
    if (point >= end || point >= this.end) return;
    const node = ctx.createBufferSource(), envelope = ctx.createGain(), gain = ctx.createGain();
    node.buffer = buffer; node.loop = !!edited.loop && !this.solo;
    const level = ctx.createGain();
    level.gain.value = Math.min(4, render.volume) * toGain(render.sourceGainDb);
    const pan = ctx.createStereoPanner(); pan.pan.value = render.trackPan ?? 0;
    gain.gain.value = toGain(cut.gainDb);
    node.connect(level).connect(envelope).connect(gain).connect(pan).connect(this.output!);
    const fadeIn = this.solo ? selection.fadeIn : edited.fadeIn ?? 0;
    const fadeOut = this.solo ? selection.fadeOut : edited.fadeOut ?? 0;
    const at = this.origin + point;
    envelope.gain.setValueAtTime(Math.min(1, fadeIn ? (point - start) / fadeIn : 1, fadeOut ? (end - point) / fadeOut : 1), at);
    if (point < start + fadeIn) envelope.gain.linearRampToValueAtTime(1, this.origin + start + fadeIn);
    if (fadeOut) {
      if (point < end - fadeOut) envelope.gain.setValueAtTime(1, this.origin + end - fadeOut);
      envelope.gain.linearRampToValueAtTime(0, this.origin + end);
    }
    const offset = source.offset + selection.start + (point - start);
    node.start(at, node.loop ? offset % buffer.duration : offset);
    node.stop(this.origin + Math.min(end, this.end));
    this.voices.set(id, { node, gain });
  }
}
