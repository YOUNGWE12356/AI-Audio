import { Fragment, useEffect, useRef, useState } from 'react';
import { AudioLines, Download, Pause, Play, Square, X } from 'lucide-react';
import { StudioAudition } from '../services/studioAudition';
import StudioWaveEditor from './StudioWaveEditor';
import { fullCut, type ClipCut } from '../services/studioExport';
import { FACTORY_LOUDNESS_PRESETS } from '../services/audioFactoryPresets';
import { masterLevels } from '../services/studioCategories';
import { effectName, exportRows, stemLabels, stemLevel, type ExportGroup, type Stem } from '../services/studioExport';
import { studioRequest, type Take } from '../services/studioSession';
import { VIDEO_PRODUCTION_WORKFLOW_ENDPOINT } from '../services/videoProductionPlan';
import type { Clip } from '../services/studioMix';

const keyFor = (clip: Clip) => JSON.stringify([clip.audioUrl, clip.name, clip.description, clip.namingHint]);
const time = (seconds: number) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, '0')}`;
const selectClass = 'rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700';
const checkClass = 'size-4 shrink-0 accent-emerald-700';

function MixTransport({ player, duration }: { player: StudioAudition; duration: number }) {
  const slider = useRef<HTMLInputElement>(null);
  const current = useRef<HTMLSpanElement>(null);
  const [mode, setMode] = useState('整体播放');
  useEffect(() => player.subscribe((position, solo, running) => {
    const value = solo ? 0 : Math.min(duration, position);
    slider.current!.value = String(value);
    current.current!.textContent = time(value);
    const next = !solo && running ? '暂停' : value ? '继续播放' : '整体播放';
    if (mode !== next) setMode(next);
  }), [duration, mode, player]);
  return <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
    <button className="flex shrink-0 items-center justify-center gap-1 rounded-lg bg-emerald-50 px-3 py-2.5 font-medium text-emerald-800 sm:w-24" onClick={() => player.toggleMix()}>
      {mode === '暂停' ? <Pause className="size-4" /> : <Play className="size-4" />}{mode}
    </button>
    <button aria-label="停止播放" className="rounded-lg p-2 hover:bg-slate-100" onClick={() => player.stop()}><Square className="size-3.5" /></button>
    <input ref={slider} type="range" aria-label="整体播放进度" className="min-w-0 flex-1 accent-emerald-700" min={0} max={duration} step="any" defaultValue={0} onChange={e => player.seek(e.currentTarget.valueAsNumber)} />
    <span className="shrink-0 tabular-nums text-slate-500"><span ref={current} className="text-slate-800" /> / {time(duration)}</span>
  </div>;
}

export default function StudioExportDialog({ take, version, names, close, confirmCut }: {
  confirmCut: (id: string, cut: ClipCut) => void;
  take: Take; version: number; names: Map<string, string>; close: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const task = useRef<AbortController | null>(null);
  const { category, duration } = take;
  const [rows, setRows] = useState(() => exportRows(take.mix, category));
  const notice = useRef<HTMLParagraphElement>(null);
  const [player] = useState(() => new StudioAudition(rows, duration, take.exportCuts ?? {}, text => {
    if (notice.current) notice.current.textContent = text;
  }));
  const [editing, setEditing] = useState(false);
  const [cuts, setCuts] = useState<Record<string, ClipCut>>(() => Object.fromEntries(rows.map(({ clip, render }) => [clip.id, take.exportCuts?.[clip.id] ?? fullCut(render)])));
  const [confirmed, setConfirmed] = useState<Record<string, ClipCut>>(() => ({ ...take.exportCuts }));
  const [stems, setStems] = useState<Partial<Record<Stem, boolean>>>({});
  const [presets, setPresets] = useState<Partial<Record<Stem, string>>>({});
  const [singles, setSingles] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => Object.fromEntries(rows.map(({ clip }) => [clip.id, names.get(keyFor(clip)) ?? ''])));
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const effects = rows.filter(row => row.clip.type === 'sfx');
  const music = rows.filter(row => row.clip.type === 'bgm');
  const kinds = (Object.keys(stemLabels) as Stem[]).filter(kind => rows.some(row => row.kind === kind));
  const selectedStems = kinds.filter(kind => stems[kind]);
  const count = selectedStems.length + singles.length;
  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => { task.current?.abort(); player.dispose(); dialog.close(); };
  }, [player]);

  async function download({ ids = [], tracks = [], zip = false }: { ids?: string[]; tracks?: Stem[]; zip?: boolean }) {
    const count = tracks.length + ids.length;
    if (task.current || !count) return;
    const controller = new AbortController();
    task.current = controller;
    const { signal } = controller;
    setError(''); setResult('');
    try {
      const files = { ...drafts };
      const selected = effects.filter(({ clip }) => ids.includes(clip.id));
      const missing = selected.filter(({ clip }) => !files[clip.id]?.trim());
      for (let i = 0; i < missing.length; i += 12) {
        setStatus(`正在分析音效命名 ${i + 1} / ${missing.length}…`);
        const batch = missing.slice(i, i + 12);
        const items = batch.map(({ clip, kind }) => ({ id: clip.id, originalName: clip.name.slice(0, 256),
          path: [category, stemLabels[kind], clip.namingHint, clip.description].filter(Boolean).join(' / ').slice(0, 800) }));
        const data = await studioRequest<{ items: { id: string; fileName: string }[] }>('/api/ai/optimize-metadata', signal, { purpose: 'studio-export', items })
          .finally(() => window.dispatchEvent(new Event('ai-audio:usage-updated')));
        const byId = new Map(data.items.map(item => [item.id, effectName(item.fileName)]));
        for (const { clip } of batch) {
          const valid = byId.get(clip.id);
          if (valid) { files[clip.id] = valid; names.set(keyFor(clip), valid); }
        }
        setDrafts({ ...files });
      }
      for (const { clip } of selected) {
        const name = effectName(files[clip.id]);
        if (!name) throw new Error(`「${clip.name}」需要工程名。请留空重试，或填写如 Sfx_Ui_Button_Confirm.wav 的名称。`);
        files[clip.id] = name;
        names.set(keyFor(clip), name);
      }
      setDrafts(files);
      const groups: ExportGroup[] = kinds.map(kind => {
        const members = rows.filter(row => row.kind === kind);
        const stem = tracks.includes(kind);
        return { kind, preset: presets[kind] || undefined, stem, clips: members.map(row => row.render),
          cuts: stem ? members.map(({ clip }) => confirmed[clip.id] ?? null) : undefined,
          singles: members.flatMap(({ clip }, index) => ids.includes(clip.id) ? [{ index, name: files[clip.id] ?? '', cut: (editing ? cuts : confirmed)[clip.id] }] : []) };
      }).filter(group => group.stem || group.singles.length);
      setStatus(`正在混音并复测响度 · ${count} 个文件…`);
      const response = await fetch(`${VIDEO_PRODUCTION_WORKFLOW_ENDPOINT}/export`, { method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category, duration, version, groups, zip }) });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '导出失败，请检查素材后重试。');
      const blob = await response.blob();
      signal.throwIfAborted();
      if (!blob.size || /json|html/i.test(blob.type)) throw new Error('未收到有效音频，请重新导出。');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = zip && tracks.length && !ids.length ? `Stems_V${version}.zip`
        : response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/i)?.[1] ?? `Audio_V${version}.${zip || count > 1 ? 'zip' : 'wav'}`;
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      const [level, peak] = response.headers.get('X-Audio-Measurement')?.split(',') ?? [];
      setResult(peak === 'silent' ? '已导出静音音轨。' : peak ? `实测 ${level === 'short' ? '综合响度不可用' : `${level} LUFS-I`} · ${peak} dBTP` : `已打包 ${count} 个文件，内含响度与时间表。`);
    } catch (cause) {
      if (!signal.aborted) setError((cause as Error).message);
    } finally { task.current = null; setStatus(''); }
  }

  function rolePicker(clip: Clip, kind: Stem, choices: Stem[]) {
    return <select aria-label={`${clip.name}的分组`} value={kind} className={selectClass} onChange={e => {
      const next = e.target.value as Stem;
      setRows(rows.map(row => row.clip === clip ? { ...row, kind: next } : row));
      if (!rows.some(row => row.clip !== clip && row.kind === kind)) setStems({ ...stems, [kind]: false, [next]: stems[next] || stems[kind] });
    }}>{choices.map(value => <option key={value} value={value}>{stemLabels[value]}</option>)}</select>;
  }

  return <dialog ref={modal} aria-labelledby="studio-export-title" onCancel={close}
    className={`m-auto ${editing ? 'w-[min(96vw,950px)]' : 'w-[min(94vw,590px)]'} max-w-none rounded-2xl bg-white text-sm text-slate-800 shadow-2xl backdrop:bg-slate-950/45`}>
    <div className="flex max-h-[88dvh] flex-col">
      <header className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <h2 id="studio-export-title" className="text-base font-semibold">{editing ? `音频编辑 · 第 ${version} 版` : `导出第 ${version} 版`} <span className="block text-xs font-normal text-slate-500 sm:ml-2 sm:inline">{category} · {effects.length} 条音效</span></h2>
        <button className="ml-auto mr-3 flex items-center gap-1 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800" disabled={!!status}
          onClick={() => { player.stop(); setEditing(!editing); setError(''); setResult(''); }}><AudioLines className="size-4" />{editing ? '返回导出' : '音频编辑'}</button>
        <button aria-label="关闭导出" className="rounded-full p-1 hover:bg-slate-100" onClick={close}><X className="size-5" /></button>
      </header>
      {editing ? <div className="min-h-0 overflow-y-auto bg-slate-50 p-3 sm:px-5">
        <p className="mb-3 text-xs leading-5 text-slate-600">点击波形跳播，拖动框选，滚轮缩放，Shift + 滚轮平移。拖动上角斜杠调淡入淡出。整体播放时可实时调音量。单独下载和打包使用当前编辑，点「确定」保存到分轨。</p>
        <fieldset disabled={!!status} className="min-w-0 space-y-3">
          {rows.map(({ clip, kind, render }) => {
            const id = clip.id, cut = cuts[id];
            return <Fragment key={id}><StudioWaveEditor id={id} clip={render} name={clip.name} kind={kind} player={player} cut={cut}
              confirmed={confirmed[id] === cut} change={next => { player.edit(id, next); setCuts(prev => ({ ...prev, [id]: next })); setResult(''); }}
              confirm={() => { setConfirmed(prev => ({ ...prev, [id]: cut })); confirmCut(id, cut); }}
              download={() => void download({ ids: [id] })} /></Fragment>;
          })}
        </fieldset>
        {rows.some(row => row.clip.preview) && <p className="mt-3 text-xs text-amber-700">含联网试听素材，商用前请确认授权。</p>}
      </div> : <div className="min-h-0 overflow-y-auto px-5 py-4">
        <div className="grid grid-cols-2 gap-2 text-center font-medium text-emerald-800 sm:grid-cols-3">
          <a className="rounded-xl bg-emerald-50 py-3 hover:bg-emerald-100" href={take.videoUrl} download={`Video_V${version}.mp4`}>带声音的视频 · MP4</a>
          <a className="rounded-xl bg-emerald-50 py-3 hover:bg-emerald-100" href={take.audioUrl} download={`Mix_V${version}.mp3`}>整体音频 · MP3</a>
          <button className="col-span-2 rounded-xl bg-emerald-50 py-3 enabled:hover:bg-emerald-100 disabled:opacity-50 sm:col-span-1"
            title={`打包全部 ${kinds.length} 条分轨，包含${kinds.map(kind => stemLabels[kind]).join('、')}`}
            disabled={!kinds.length || !!status} onClick={() => void download({ tracks: kinds, zip: true })}>导出音频分轨 · ZIP</button>
        </div>
        <p className="mt-2 text-xs text-slate-500">与播放器中的第 {version} 版一致 · 目标 {masterLevels[category]} LUFS-I。音频编辑仅影响分轨和单独音频。</p>
        <fieldset disabled={!!status} onChange={() => { setError(''); setResult(''); }} className="mt-5 min-w-0">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1"><h3 className="font-semibold">按需选择分轨</h3><span className="text-xs text-slate-500">48 kHz / 24 bit WAV</span></div>
          {rows.some(row => row.clip.loop) && <p className="mb-2 text-xs text-emerald-800">循环分轨和单独的环境循环音导出完整 56 秒，其他分轨按视频时间对齐。</p>}
          {kinds.map(kind => {
            const target = stemLevel(category, kind);
            return <div key={kind} className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 py-2">
              <label className="flex items-center gap-2"><input className={checkClass} type="checkbox" checked={!!stems[kind]} onChange={e => setStems({ ...stems, [kind]: e.target.checked })} />{stemLabels[kind]}{rows.filter(r => r.kind === kind).every(r => r.clip.loop) && ' · LOOP'}</label>
              <select className={selectClass} value={presets[kind] ?? ''} aria-label={`${stemLabels[kind]}响度`} onChange={e => setPresets({ ...presets, [kind]: e.target.value })}>
                <option value="">自动 · {target === null ? '保留混音动态' : `${target} LUFS`}</option>
                {FACTORY_LOUDNESS_PRESETS.map(p => <option key={p.label} value={p.label}>{p.label} · {p.value} LUFS</option>)}
              </select>
            </div>;
          })}
          {music.length > 0 && <div className="space-y-1 rounded-xl bg-slate-50 p-2">
            {music.map(({ clip, kind }) => <div key={clip.id} className="flex items-center justify-between gap-2 text-xs"><span className="truncate">{time(clip.start)}　{clip.name}</span>{rolePicker(clip, kind, ['background','score'])}</div>)}
          </div>}
          {effects.length > 0 && <>
            <div className="mb-1 mt-5 flex items-center justify-between"><h3 className="font-semibold">单个音效 · {effects.length}</h3>
              <button className="text-emerald-700" onClick={() => setSingles(singles.length === effects.length ? [] : effects.map(row => row.clip.id))}>{singles.length === effects.length ? '取消全选' : '全选音效'}</button></div>
            <p className="mb-2 text-xs leading-5 text-slate-500">沿用上方分组响度。留空时按画面对象和动作命名，同名音效自动编号。</p>
            {effects.map(({ clip, kind }) => <div key={clip.id} className="space-y-2 border-t border-slate-100 py-2">
              <div className="flex items-center justify-between gap-2"><label className="flex min-w-0 items-center gap-2">
                <input className={checkClass} type="checkbox" checked={singles.includes(clip.id)} onChange={e => setSingles(e.target.checked ? [...singles, clip.id] : singles.filter(id => id !== clip.id))} />
                <span className="truncate" title={clip.description}>{clip.name}</span><span className="shrink-0 text-xs tabular-nums text-slate-500">{time(clip.start)}</span>
              </label>{rolePicker(clip, kind, ['effect','ambience'])}</div>
              {singles.includes(clip.id) && <input aria-label={`${clip.name}文件名`} maxLength={184} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs" placeholder="自动命名 · 例如 Sfx_Ui_Button_Confirm.wav" value={drafts[clip.id]} onChange={e => setDrafts({ ...drafts, [clip.id]: e.target.value })} />}
            </div>)}
          </>}
          <p className="mt-2 text-xs leading-5 text-slate-500">{category === '礼物' ? '礼物音效' : '短于 0.4 秒的音效'}沿用整轨增益。峰值保护可能使响度低于目标。</p>
          {rows.some(row => row.clip.preview) && <p className="text-xs text-amber-700">含联网试听素材，商用前请确认授权。</p>}
        </fieldset>
      </div>}
      <footer className="space-y-2 border-t border-slate-100 px-3 py-3 sm:px-5">
        <p ref={notice} role="status" className="text-xs text-slate-600 empty:hidden" />
        {error && <p role="alert" className="text-red-700">{error}</p>}{result && <p role="status" className="text-emerald-800">{result}</p>}
        <div className="flex flex-col gap-3 sm:flex-row sm:gap-5">
        {editing && <MixTransport player={player} duration={duration} />}
        <button disabled={!(editing ? rows.length : count) || !!status} className={`${editing ? 'sm:w-auto' : ''} w-full rounded-xl bg-emerald-700 px-4 py-3 font-medium text-white enabled:hover:bg-emerald-800 disabled:bg-slate-100 disabled:text-slate-500`} onClick={() => void download(editing ? { ids: rows.map(r => r.clip.id), zip: true } : { ids: singles, tracks: selectedStems })}>
          {status || <><Download className="mr-2 inline size-4" />{editing ? `一键打包下载 · ${rows.length} 个音频` : count ? `导出所选 ${count} 项 · ${count > 1 ? 'ZIP' : 'WAV'}` : '选择分轨或单个音效'}</>}
        </button>
        </div>
      </footer>
    </div>
  </dialog>;
}
