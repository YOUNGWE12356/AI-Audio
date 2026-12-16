import { useEffect, useRef, useState } from 'react';
import { Download, Minus, Play, Plus, Square } from 'lucide-react';
import { fullCut, maxEditorDb, minEditorDb, stemLabels, type ClipCut, type RenderClip, type Stem } from '../services/studioExport';
import type { StudioAudition } from '../services/studioAudition';

type DragMode = Exclude<keyof ClipCut, 'gainDb'> | 'select';
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const ms = (n: number) => Math.round(n * 1000) / 1000;
const format = (n: number) => n.toFixed(3);
const tool = 'rounded-md px-2 py-1.5 text-xs hover:bg-slate-100 disabled:opacity-50';
const rulerHeight = 20;

function summarize(channels: Float32Array[], start: number, end: number) {
  let low = Infinity, high = -Infinity, energy = 0;
  for (const samples of channels) {
    for (let i = start; i < end; i++) {
      const sample = samples[i];
      low = Math.min(low, sample);
      high = Math.max(high, sample);
      energy += sample * sample;
    }
  }
  return { low, high, meanSquare: energy / channels.length / (end - start) };
}

async function loadWave(clip: RenderClip, player: StudioAudition, signal: AbortSignal) {
  const { audio, offset } = await player.load(clip);
  signal.throwIfAborted();
  const from = Math.floor(offset * audio.sampleRate);
  const length = Math.min(audio.length - from, Math.round(fullCut(clip).end * audio.sampleRate));
  if (length <= 0) throw new Error('没有可用音频');
  const channels = Array.from({ length: audio.numberOfChannels }, (_, ch) => audio.getChannelData(ch).subarray(from, from + length));
  const block = Math.max(16, Math.ceil(length / 65536));
  const bins = Math.ceil(length / block);
  const lows = new Float32Array(bins), highs = new Float32Array(bins), energies = new Float32Array(bins);
  let max = .00001;
  for (let i = 0; i < bins; i++) {
    const start = i * block, end = Math.min(length, start + block);
    const { low, high, meanSquare } = summarize(channels, start, end);
    lows[i] = low; highs[i] = high; energies[i] = meanSquare * (end - start);
    max = Math.max(max, -low, high);
  }
  return { channels, length, block, lows, highs, energies, max };
}

type Wave = Awaited<ReturnType<typeof loadWave>>;

// Use the decoded samples at close zoom, cached peak and energy blocks at overview scale.
function column(wave: Wave, start: number, end: number) {
  const { block, length, lows, highs, energies } = wave;
  if (end - start < 4 * block) return summarize(wave.channels, start, end);
  let low = Infinity, high = -Infinity, energy = 0;
  const first = Math.round(start / block), last = end === length ? lows.length : Math.round(end / block);
  for (let i = first; i < last; i++) {
    low = Math.min(low, lows[i]); high = Math.max(high, highs[i]); energy += energies[i];
  }
  return { low, high, meanSquare: energy / (Math.min(length, last * block) - first * block) };
}

function drawRuler(ctx: CanvasRenderingContext2D, width: number, height: number, left: number, span: number) {
  const target = span * 70 / width;
  const power = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 5, 10].find(n => n * power >= target) ?? 10) * power;
  const precision = Math.max(0, -Math.floor(Math.log10(step)));
  ctx.fillStyle = '#f6f8fa'; ctx.fillRect(0, 0, width, rulerHeight);
  ctx.font = '10px ui-monospace, Consolas, monospace';
  ctx.textAlign = 'center';
  for (let i = Math.ceil(left * 5 / step); i <= (left + span) * 5 / step; i++) {
    const time = i * step / 5;
    const x = Math.round((time - left) * width / span);
    const major = i % 5 === 0;
    ctx.fillStyle = major ? '#9aabb9' : '#c9d4dc';
    ctx.fillRect(x, rulerHeight - (major ? 6 : 3), 1, major ? 6 : 3);
    if (!major) continue;
    ctx.fillStyle = '#33415514'; ctx.fillRect(x, rulerHeight, 1, height - rulerHeight);
    const minutes = Math.floor(time / 60);
    const label = `${minutes}:${(time % 60).toFixed(precision).padStart(precision ? precision + 3 : 2, '0')}`;
    const inset = Math.ceil(ctx.measureText(label).width / 2) + 5;
    ctx.fillStyle = '#526579'; ctx.fillText(label, clamp(x, inset, width - inset), 12);
  }
  ctx.fillStyle = '#dbe4e9'; ctx.fillRect(0, rulerHeight - 1, width, 1);
}

export default function StudioWaveEditor({ id, clip, name, kind, cut, confirmed, change, confirm, download, player }: {
  clip: RenderClip; name: string; kind: Stem; cut: ClipCut; confirmed: boolean;
  change: (cut: ClipCut) => void; confirm: () => void; download: () => void;
  id: string; player: StudioAudition;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<{ mode: DragMode; anchor: number; initial: ClipCut; x: number; moved: boolean }>();
  const head = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const gainDb = cut.gainDb ?? 0;
  const [playing, setPlaying] = useState(false);
  const [wave, setWave] = useState<Awaited<ReturnType<typeof loadWave>>>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const total = fullCut(clip).end;
  const [view, setView] = useState({ left: 0, span: total });
  const { left, span } = view;
  const pct = (seconds: number) => (seconds - left) / span * 100;
  useEffect(() => player.subscribe((time, solo, running) => {
    const active = solo === id && running;
    if (active !== playing) setPlaying(active);
    let local = solo ? time : time - clip.startTime;
    if (!solo && clip.loop && local < clip.duration) local %= total;
    const visible = (active || (!solo && (running || time > 0) && time < clip.startTime + clip.duration)) && local >= 0 && local < total;
    const line = head.current!, display = clock.current!;
    if (!visible && line.hidden && display.hidden) return;
    display.hidden = !visible;
    line.hidden = !visible || local < left || local > left + span;
    if (visible) display.textContent = `${format(local)} s`;
    if (!line.hidden) line.style.left = `${pct(local)}%`;
  }), [player, id, clip, left, span, total, playing]);
  useEffect(() => {
    const controller = new AbortController();
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void loadWave(clip, player, controller.signal).then(setWave).catch(() => { if (!controller.signal.aborted) setError(true); });
    }, { rootMargin: '160px' });
    observer.observe(surface.current!);
    return () => { observer.disconnect(); controller.abort(); };
  }, [clip, player, attempt]);

  function zoom(factor: number, position = .5) {
    setView(current => {
      const span = clamp(current.span * factor, Math.min(.04, total), total);
      return { span, left: clamp(current.left + (current.span - span) * position, 0, total - span) };
    });
  }
  useEffect(() => {
    const el = surface.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        setView(v => ({ ...v, left: clamp(v.left + (event.deltaX || event.deltaY) * v.span / rect.width, 0, total - v.span) }));
      } else zoom(event.deltaY > 0 ? 1.35 : 1 / 1.35, (event.clientX - rect.left) / rect.width);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [total]);

  useEffect(() => {
    if (!wave) return;
    const el = canvas.current!;
    const draw = () => {
      const width = el.clientWidth, height = el.clientHeight;
      if (!width || !height) return;
      const pixels = el.width = Math.ceil(width * devicePixelRatio);
      el.height = Math.ceil(height * devicePixelRatio);
      const ctx = el.getContext('2d')!;
      const middle = (height + rulerHeight) / 2;
      const scale = (middle - rulerHeight - 6) / wave.max;
      const pos = (time: number) => pct(time) * width / 100;
      ctx.scale(pixels / width, el.height / height);
      ctx.fillStyle = '#f3f6f9'; ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#e6f6f1'; ctx.fillRect(pos(cut.start), 0, pos(cut.end) - pos(cut.start), height);
      drawRuler(ctx, width, height, left, span);
      ctx.fillStyle = '#3341550f';
      for (const y of [(rulerHeight + middle) / 2, (height + middle) / 2]) ctx.fillRect(0, y, width, 1);
      ctx.save();
      ctx.setTransform(1, 0, 0, el.height / height, 0, 0);
      const sampleAt = (x: number) => Math.floor((left + x / pixels * span) / total * wave.length);
      for (let x = 0; x < pixels; x++) {
        const time = left + (x + .5) / pixels * span;
        const selected = time >= cut.start && time <= cut.end;
        const start = sampleAt(x), end = Math.min(wave.length, sampleAt(x + 1) + 1);
        const { high, low, meanSquare } = column(wave, start, end);
        const gain = selected ? Math.min(1, cut.fadeIn ? (time - cut.start) / cut.fadeIn : 1, cut.fadeOut ? (cut.end - time) / cut.fadeOut : 1) : 1;
        const amp = scale * gain;
        const rms = Math.sqrt(meanSquare);
        ctx.fillStyle = selected ? '#37b79a' : '#bac9d7';
        ctx.fillRect(x, middle - high * amp, 1, Math.max(1, (high - low) * amp));
        const upper = Math.min(high, rms), lower = Math.max(low, -rms);
        if (upper >= lower) {
          ctx.fillStyle = selected ? '#087967' : '#90a4b7';
          ctx.fillRect(x, middle - upper * amp, 1, Math.max(1, (upper - lower) * amp));
        }
      }
      ctx.restore();
      ctx.fillStyle = '#164e4866'; ctx.fillRect(0, middle, width, 1);
      for (const [edge, point] of [[cut.start, cut.start + cut.fadeIn], [cut.end, cut.end - cut.fadeOut]]) {
        if (edge === point) continue;
        ctx.beginPath(); ctx.moveTo(pos(edge), height); ctx.lineTo(pos(point), rulerHeight);
        ctx.strokeStyle = '#ffffffd9'; ctx.lineWidth = 3; ctx.stroke();
        ctx.strokeStyle = '#075d51'; ctx.lineWidth = 1.25; ctx.stroke();
      }
    };
    const observer = new ResizeObserver(draw); observer.observe(el); draw();
    return () => observer.disconnect();
  }, [wave, cut.start, cut.end, cut.fadeIn, cut.fadeOut, left, span, total]);

  const at = (x: number) => {
    const bounds = surface.current!.getBoundingClientRect();
    return clamp(ms(left + (x - bounds.left) * span / bounds.width), 0, total);
  };
  function modify(mode: DragMode, time: number, initial: ClipCut, anchor: number) {
    const next = { ...initial };
    if (mode === 'select') { next.start = Math.min(anchor, time); next.end = Math.max(anchor, time); }
    else if (mode === 'fadeIn') next.fadeIn = time - next.start;
    else if (mode === 'fadeOut') next.fadeOut = next.end - time;
    else next[mode] = time;
    if (next.end - next.start < .009999) return;
    const max = Math.min(5, (next.end - next.start) / 2);
    next.fadeIn = clamp(ms(next.fadeIn), 0, max); next.fadeOut = clamp(ms(next.fadeOut), 0, max);
    change(next);
  }

  return <section className="space-y-2 rounded-xl border border-slate-200 bg-white p-3" aria-label={`${name} 波形编辑`}>
    <div className="flex items-center gap-2">
      <span className="shrink-0 text-xs text-slate-500">{stemLabels[kind]}</span><strong className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</strong>
      <span ref={clock} hidden className="text-xs tabular-nums text-rose-600" />
      <button className={tool} aria-label="缩小波形" onClick={() => zoom(1.5)}><Minus className="size-4" /></button>
      <button className="text-xs tabular-nums text-slate-500" title="显示完整波形" onClick={() => setView({ left: 0, span: total })}>{(total / span).toFixed(1)}×</button>
      <button className={tool} aria-label="放大波形" onClick={() => zoom(1 / 1.5)}><Plus className="size-4" /></button>
    </div>
    <div ref={surface} className="relative h-28 touch-none select-none overflow-hidden rounded-md bg-slate-100 cursor-crosshair ring-1 ring-inset ring-slate-200"
      onPointerDown={event => {
        if (event.button !== 0 || !wave || !event.isPrimary || event.currentTarget.closest('fieldset:disabled')) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const mode = (event.target as Element).closest<HTMLElement>('[data-drag]')?.dataset.drag as DragMode;
        drag.current = { mode: mode || 'select', anchor: at(event.clientX), initial: cut, x: event.clientX, moved: false };
      }} onLostPointerCapture={() => { drag.current = undefined; }}
      onPointerMove={event => {
        const d = drag.current;
        if (!d || !event.currentTarget.hasPointerCapture(event.pointerId) || (!d.moved && Math.abs(event.clientX - d.x) < 4)) return;
        d.moved = true; modify(d.mode, at(event.clientX), d.initial, d.anchor);
      }} onPointerUp={event => {
        const d = drag.current;
        if (!d || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        drag.current = undefined;
        if (!d.moved && d.mode === 'select') player.play(id, Math.min(total - .001, d.anchor));
      }}>
      <canvas ref={canvas} aria-label={`${name} 波形`} className="block size-full" />
      <div ref={head} hidden data-playhead className="pointer-events-none absolute inset-y-0 z-10 w-px bg-rose-600 shadow-[0_0_0_1px_#ffffffaa]">
        <div className="-translate-x-1/2 border-x-[5px] border-t-[7px] border-transparent border-t-rose-600" />
      </div>
      {!wave && <div className="absolute inset-0 grid place-items-center text-xs text-slate-500">{error ? <button onClick={() => { setError(false); setAttempt(n => n + 1); }}>波形读取失败，点击重试</button> : '正在读取波形…'}</div>}
      {wave && (['start', 'end'] as const).map(key => <div key={key} data-drag={key} className="absolute bottom-0 w-4 -translate-x-1/2 cursor-ew-resize" style={{top:rulerHeight,left:`${pct(cut[key])}%`}}><div className="mx-auto h-full w-0.5 bg-emerald-700" /></div>)}
      {wave && (['fadeIn','fadeOut'] as const).map(key => {
        const incoming = key === 'fadeIn', label = incoming ? '淡入' : '淡出';
        const x = pct(incoming ? cut.start + cut.fadeIn : cut.end - cut.fadeOut);
        if (x < 0 || x > 100) return null;
        const mid = pct((cut.start + cut.fadeIn + cut.end - cut.fadeOut) / 2);
        const split = `clamp(24px, ${mid}%, 100% - 24px)`;
        const handle = incoming ? `min(${x}%, ${split} - 24px)` : `max(${x}%, ${split} + 24px)`;
        return <button key={key} data-drag={key} title={`拖动调整${label}`} aria-label={label}
          style={{top:rulerHeight,left:handle, transform:`translateX(${incoming ? 0 : -100}%)`}}
          className="group absolute grid size-6 cursor-ew-resize place-items-center focus-visible:outline-emerald-800"
          onKeyDown={e => { if (['ArrowLeft','ArrowRight'].includes(e.key)) { e.preventDefault(); modify(key, (incoming ? cut.start + cut.fadeIn : cut.end - cut.fadeOut) + (e.key === 'ArrowRight' ? .01 : -.01), cut, 0); } }}>
          <svg aria-hidden="true" viewBox="0 0 18 18" className="pointer-events-none size-[18px] rounded-sm bg-white text-emerald-800 shadow-sm ring-1 ring-emerald-800/40 group-hover:bg-emerald-800 group-hover:text-white">
            <path d={incoming ? 'M4 14L14 4' : 'M4 4L14 14'} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </button>;
      })}
    </div>
    {span < total && <input type="range" aria-label="左右移动波形" className="block h-2 w-full accent-emerald-700" min={0} max={total - span} step="any" value={left} onChange={event => setView({ left: Number(event.target.value), span })} />}
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs tabular-nums text-slate-600">
      <span>选区 {format(cut.start)} – {format(cut.end)} 秒</span><span>淡入 {format(cut.fadeIn)} s　淡出 {format(cut.fadeOut)} s</span>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
        <label className="flex items-center gap-2">音量
          <input type="range" className="h-4 w-28 accent-emerald-700" aria-label={`${name} 音量`} min={minEditorDb} max={maxEditorDb} step={.5} value={gainDb}
            onChange={e => change({ ...cut, gainDb: e.currentTarget.valueAsNumber })} />
          <span className="w-14 text-right">{gainDb > 0 ? '+' : ''}{gainDb.toFixed(1)} dB</span>
        </label>
        <button className={tool} onClick={() => { change(fullCut(clip)); setView({ left: 0, span: total }); }}>重置</button>
        <button className={`${tool} flex items-center gap-1`} onClick={() => player.play(id)} disabled={!wave}>{playing ? <Square className="size-3" /> : <Play className="size-3" />}{playing ? '停止' : '试听'}</button>
        <button className="rounded-md bg-emerald-700 px-3 py-1.5 text-white disabled:bg-emerald-50 disabled:text-emerald-700" disabled={confirmed} onClick={confirm}>{confirmed ? '已确定' : '确定'}</button>
        <button className={`${tool} flex items-center gap-1 font-medium text-emerald-800`} onClick={download}><Download className="size-3.5" />单独下载</button>
      </div>
    </div>
  </section>;
}
