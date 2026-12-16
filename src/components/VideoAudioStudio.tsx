import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ArrowUp, CheckCheck, CirclePlus, Clock3, LoaderCircle, Mic, Video } from 'lucide-react';
import type { ElevenLabsVoice } from '../services/elevenLabsService';
import { MAX_PROJECT_VIDEO_BYTES, uploadRecoveredProjectVideo, readProjectVideoSource, saveProjectVideoSource, forgetProjectVideoSource } from '../services/projectVideoRecovery';
import { fingerprint, relink, snapshot, sourceOwner, StudioWorkspace, type StudioProject } from '../services/studioWorkspace';
import { createClientTaskId } from '../utils/clientId';
import { defaultStudioInstruction, studioCategories, type StudioCategory } from '../services/studioCategories';
import { originalMix } from '../services/studioMix';
import { renderMix, studioRequest } from '../services/studioSession';
import { StudioConversation, type StudioView } from '../services/studioConversation';
import type { ConversationTransport } from '../services/videoProductionConversation';
import StudioExportDialog from './StudioExportDialog';

const StudioVoiceDialog = lazy(() => import('./StudioVoiceDialog'));

const formats: Record<string, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-m4v': 'm4v' };
const videoName = /\.(mp4|mov|m4v|webm)$/i;
function transferredFiles(data: DataTransfer) {
  if (data.files.length) return Array.from(data.files);
  return Array.from(data.items).map(item => item.getAsFile()).filter((file): file is File => !!file);
}

async function loadVideo(url: string, signal: AbortSignal) {
  const probe = document.createElement('video');
  probe.preload = 'metadata';
  try {
    return await new Promise<number>((resolve, reject) => {
      const failed = () => reject(new Error('无法读取视频，请检查文件或换用 MP4 视频。'));
      signal.throwIfAborted();
      signal.addEventListener('abort', failed, { once: true });
      probe.onloadedmetadata = () => Number.isFinite(probe.duration) && probe.duration > 0 && probe.videoWidth ? resolve(probe.duration) : failed();
      probe.onerror = failed;
      probe.src = url;
    });
  } finally { probe.removeAttribute('src'); probe.load(); }
}

async function inspectVideo(fileName: string, signal: AbortSignal) {
  let videoUrl = `/uploads/${encodeURIComponent(fileName)}`;
  const probe = () => loadVideo(videoUrl, AbortSignal.any([signal, AbortSignal.timeout(20000)]));
  const [duration, info] = await Promise.all([probe().catch(async () => {
    signal.throwIfAborted();
    const data = await studioRequest<{ previewUrl: string }>('/api/video/preview-compatible', signal, { videoFileName: fileName });
    videoUrl = data.previewUrl;
    return probe();
  }), studioRequest<{ hasAudio: boolean }>(`/api/video/audio-info?videoFileName=${encodeURIComponent(fileName)}`, signal)]);
  if (duration > 3600) throw new Error('视频时长超过一小时，请分段上传。');
  return { duration, videoUrl, hasAudio: info.hasAudio };
}

async function exists(url: string, signal: AbortSignal) {
  const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
  if (response.status === 404 || response.status === 410) return false;
  if (!response.ok) throw new Error('暂时无法检查视频，请稍后重试。');
  return true;
}

const emptyView: StudioView = { takes: [], version: 0, turns: [], busy: false };
export default function VideoAudioStudio({ active }: { active: boolean }) {
  const [session, setSession] = useState(0);
  return <Fragment key={session}><StudioSession active={active} onExpiry={() => setSession(n => n + 1)} /></Fragment>;
}

function StudioSession({ active, onExpiry }: { active: boolean; onExpiry: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const reconnect = useRef<HTMLInputElement>(null);
  const workspace = useRef(new StudioWorkspace());
  const project = useRef<StudioProject | null>(null);
  const [missing, setMissing] = useState(false);
  const [saving, setSaving] = useState('');
  const [expiresAt, setExpiresAt] = useState<number>();
  const [saveError, setSaveError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const writeNumber = useRef(0);
  const log = useRef<HTMLDivElement>(null);
  const task = useRef<AbortController | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const conversation = useRef<StudioConversation | null>(null);
  const follow = useRef(true);
  const [category, setCategory] = useState<StudioCategory>('游戏');
  const [{ takes, version, turns, busy: working }, setView] = useState<StudioView>(emptyView);
  const [text, setText] = useState('');
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [choosingVoice, setChoosingVoice] = useState(false);
  const [casting, setCasting] = useState(false);
  const [preferredVoice, setPreferredVoice] = useState<ElevenLabsVoice>();
  const [dragging, setDragging] = useState(false);
  const names = useRef(new Map<string, string>());
  const take = takes[version];
  const busy = !loaded || Boolean(stage) || (working && !missing);
  const canStart = version === 0 && !working && !turns.some(turn => turn.submitted || turn.result?.plan);
  const instruction = text.trim() || (canStart ? defaultStudioInstruction : '');
  const ready = loaded && take && instruction && !stage && !missing && !saveError;
  const [previewError, setPreviewError] = useState('');
  const [checkId, setCheckId] = useState(0);
  const checked = useRef('');

  async function save(value: StudioProject | null) {
    const number = ++writeNumber.current;
    setSaving('正在保存…');
    try {
      await workspace.current.save(value);
      if (writeNumber.current === number) {
        setExpiresAt(workspace.current.expiresAt);
        setSaving('已自动保存'); setSaveError('');
      }
    } catch (cause) {
      if (writeNumber.current === number) { setSaving(''); setSaveError((cause as Error).message); }
      throw cause;
    }
  }

  function openProject(data: StudioProject, pause = false) {
    conversation.current?.dispose();
    project.current = data;
    setCategory(data.category); setMissing(pause); setPreviewError(''); setPreferredVoice(data.preferredVoice);
    const session = new StudioConversation(data.fileName, data.takes[0], setView, handleTransport, undefined, view => {
      const next = snapshot(project.current!, project.current!.category, view);
      project.current = next;
      return save(next);
    });
    conversation.current = session;
    session.restore(data, pause);
  }

  async function recover(data: StudioProject, signal: AbortSignal, file?: File) {
    let restored = data;
    if (file || !await exists(`/uploads/${data.fileName}`, signal)) {
      setStage('正在恢复原视频…');
      const original = file ?? await readProjectVideoSource(sourceOwner, data.sourceId).catch(() => undefined);
      if (!original) { openProject(data, true); return; }
      if (original.size > MAX_PROJECT_VIDEO_BYTES || await fingerprint(original) !== data.digest) throw new Error('这不是原来的视频，请选择同一份文件。');
      const nextName = await uploadRecoveredProjectVideo(original, AbortSignal.any([signal, AbortSignal.timeout(300000)]));
      const preview = await inspectVideo(nextName, signal);
      restored = relink(data, nextName, preview.videoUrl);
      if (file) await saveProjectVideoSource(sourceOwner, data.sourceId, file).catch(() => {});
    } else if (data.takes[0].videoUrl !== `/uploads/${data.fileName}` && !await exists(data.takes[0].videoUrl, signal)) {
      restored = relink(data, data.fileName, (await inspectVideo(data.fileName, signal)).videoUrl);
    }
    signal.throwIfAborted();
    if (restored !== data) await save(restored);
    signal.throwIfAborted();
    openProject(restored);
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    task.current = controller;
    setStage('正在读取工作区…');
    void workspace.current.load(signal).then(async data => {
      signal.throwIfAborted();
      setLoaded(true);
      if (!data) return;
      setExpiresAt(workspace.current.expiresAt);
      setSaving('已自动保存');
      try { await recover(data, signal); }
      catch (cause) { if (!signal.aborted) openProject(data, true); throw cause; }
    }).catch(cause => { if (!signal.aborted) setError(cause.message); }).finally(() => {
      if (!signal.aborted) { task.current = null; setStage(''); }
    });
    return () => controller.abort();
  }, []);

  // Re-read the server's revision at expiry so a newer save in another tab survives.
  useEffect(() => {
    if (!expiresAt || busy || saving === '正在保存…') return;
    const timer = window.setTimeout(() => {
      if (!task.current && workspace.current.expiresAt === expiresAt) onExpiry();
    }, Math.max(1000, expiresAt - Date.now() + 100));
    return () => window.clearTimeout(timer);
  }, [expiresAt, busy, saving, onExpiry]);

  useEffect(() => {
    if (!active) { checked.current = ''; return; }
    if (!take || busy || missing || !project.current) return;
    const data = project.current;
    const key = `${data.fileName}:${take.videoUrl}:${checkId}`;
    if (checked.current === key) return;
    const controller = new AbortController();
    const { signal } = controller;
    const rawUrl = `/uploads/${data.fileName}`;
    void Promise.all([exists(rawUrl, signal), take.videoUrl === rawUrl ? true : exists(take.videoUrl, signal),
      take.audioUrl ? exists(take.audioUrl, signal) : true]).then(([source, preview, audio]) => {
      if (signal.aborted || conversation.current?.busy || project.current !== data) return;
      checked.current = key;
      if (source && preview && audio) return;
      void run(async jobSignal => {
        if (!source || !version) {
          try { await recover(data, jobSignal); }
          catch (cause) { setMissing(true); throw cause; }
          return;
        }
        setPreviewError(take.videoUrl);
        const delivery = await renderMix(data.fileName, take, jobSignal, setStage);
        const next = { ...data, takes: data.takes.map((item, i) => i === version
          ? { ...item, videoUrl: delivery.videoUrl, audioUrl: delivery.audioUrl } : item) };
        await save(next);
        openProject(next);
      });
    }).catch(() => { if (!signal.aborted) setPreviewError(take.videoUrl); });
    return () => controller.abort();
  }, [active, take, missing, version, checkId, busy]);
  useEffect(() => {
    if (!active) { video.current?.pause(); setExportOpen(false); setChoosingVoice(false); setCasting(false); setDragging(false); return; }
    if (exportOpen || choosingVoice || casting) return;
    const paste = (event: ClipboardEvent) => {
      if (!event.clipboardData || document.querySelector('dialog[open]')) return;
      const files = transferredFiles(event.clipboardData).filter(file => file.type.startsWith('video/') || videoName.test(file.name));
      if (!files.length) return;
      event.preventDefault(); event.stopPropagation(); receive(files);
    };
    window.addEventListener('paste', paste, true);
    return () => window.removeEventListener('paste', paste, true);
  });
  useEffect(() => () => { task.current?.abort(); conversation.current?.dispose(); }, []);
  useEffect(() => { if (active && log.current && follow.current) log.current.scrollTop = log.current.scrollHeight; }, [active, turns, stage, error]);
  useEffect(() => { if (!working && turns.length) window.dispatchEvent(new Event('ai-audio:usage-updated')); }, [working, turns.length]);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (task.current) return;
    const controller = new AbortController();
    task.current = controller;
    setError(''); setStage('正在处理…');
    try { await action(controller.signal); }
    catch (cause) { if (!controller.signal.aborted) setError((cause as Error).message || '处理失败，请重试。'); }
    finally { task.current = null; setStage(''); }
  }

  function receive(files: File[]) {
    if (conversation.current?.busy && !missing) { setError('当前视频还在制作，完成后可更换视频。'); return; }
    if (!loaded || task.current) return;
    if (files.length !== 1) { setError('请一次上传一个视频。'); return; }
    const file = files[0];
    const ext = formats[file.type];
    void selectFile(!videoName.test(file.name) && ext && !file.name.includes('.') ? new File([file], `video.${ext}`, { type: file.type }) : file);
  }

  async function selectFile(file: File) {
    if (!file.size || file.size > MAX_PROJECT_VIDEO_BYTES || !videoName.test(file.name)) {
      setError('请选择 100 MB 以内的 MP4、MOV、M4V 或 WebM 视频。'); return;
    }
    if (take && !window.confirm('新视频上传成功后会替换当前工程、对话和所有试听版本。请先下载需要的成品。确定更换吗？')) return;
    await run(async signal => {
      setStage('正在上传视频…');
      const [fileName, digest] = await Promise.all([uploadRecoveredProjectVideo(file, AbortSignal.any([signal, AbortSignal.timeout(300_000)])), fingerprint(file)]);
      setStage('正在读取画面和原声…');
      const { duration, videoUrl, hasAudio } = await inspectVideo(fileName, signal);
      const before = project.current;
      const original = { mix: originalMix(fileName, duration, hasAudio), videoUrl, category, duration };
      const next = snapshot({ fileName, sourceId: createClientTaskId(), title: file.name, digest, preferredVoice: before ? undefined : preferredVoice }, category, { ...emptyView, takes: [original] });
      await save(next);
      if (before) void forgetProjectVideoSource(sourceOwner, before.sourceId).catch(() => {});
      await saveProjectVideoSource(sourceOwner, next.sourceId, file).catch(() => setError('工程已保存，浏览器未能备份原片。请保留原视频。'));
      names.current.clear();
      setChoosingVoice(false);
      openProject(next);
      if (take) setText('');
    });
  }

  function clearWorkspace() {
    const before = project.current;
    if (busy || !before || !window.confirm('确定清空工作区？当前工程、对话、所有试听版本和浏览器中的视频备份将被移除。已下载文件不受影响。')) return;
    void run(async () => {
      setStage('正在清空工作区…');
      await save(null);
      conversation.current?.dispose(); conversation.current = null;
      project.current = null; names.current.clear();
      setView(emptyView); setText(''); setMissing(false); setPreviewError(''); setCategory('游戏'); setPreferredVoice(undefined);
      await forgetProjectVideoSource(sourceOwner, before.sourceId).catch(() => setError('工作区已清空，浏览器中的备份未能删除。'));
    });
  }

  function handleTransport(transport: ConversationTransport, next: boolean) {
    if (transport?.action === 'pause') video.current?.pause();
    if (transport && 'time' in transport && video.current) {
      const player = video.current;
      const seek = () => {
        player.currentTime = transport.time;
        if (transport.action === 'play' && player.getClientRects().length) void player.play().catch(() => setError('请点击视频播放。'));
      };
      if (next) player.addEventListener('loadedmetadata', seek, { once: true });
      else seek();
    }
  }

  function chooseVoice(voice?: ElevenLabsVoice) {
    setCasting(false);
    setPreferredVoice(voice);
    if (project.current) {
      project.current = { ...project.current, preferredVoice: voice };
      void save(project.current).catch(() => {});
    }
  }

  function send() {
    if (!ready || !conversation.current || task.current) return;
    follow.current = true;
    conversation.current.send({ instruction, category, time: video.current?.currentTime ?? 0 }, preferredVoice);
    setText(''); setError(''); composer.current?.focus({ preventScroll: true });
  }

  return <div id="video-audio-studio" className="flex h-full flex-col items-center overflow-y-auto bg-[#edf3f8] px-3 py-4 sm:px-8 sm:py-5">
    <div className="my-auto flex max-h-full w-full max-w-[960px] shrink-0 flex-col gap-4 sm:gap-5">
      {take && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-xs text-slate-600">
        <span className="min-w-0 flex-1 basis-32 truncate font-medium text-slate-800 sm:basis-0">{project.current?.title}</span>
        {version > 0 && <button className="rounded-lg bg-emerald-700 px-3 py-2 font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
          onClick={() => { video.current?.pause(); setExportOpen(true); }} disabled={busy || previewError === take.videoUrl}>导出第 {version} 版</button>}
        <span role="status">{saving}</span>
        {expiresAt && <time dateTime={new Date(expiresAt).toISOString()} title="最后一次保存后保留 3 天">
          {new Date(expiresAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 自动清除
        </time>}
        <button className="rounded py-1 hover:text-red-700 disabled:opacity-50" disabled={busy} onClick={clearWorkspace}>清空工作区</button>
      </div>}
      {saveError && <div role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{saveError}
        {project.current && <button className="ml-3 font-medium underline" onClick={() => void save(project.current).catch(() => {})}>重试保存</button>}</div>}
      {(missing || (take && previewError === take.videoUrl)) && <div className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
        <span>{missing ? '原视频未连接，已保留工程。' : '视频暂时无法播放。'}</span>
        <button disabled={busy} className="font-medium underline" onClick={() => {
          if (!project.current) return;
          if (missing) void run(signal => recover(project.current!, signal));
          else { setPreviewError(''); video.current?.load(); setCheckId(value => value + 1); }
        }}>重新加载</button>
        <button disabled={busy} className="font-medium underline" onClick={() => reconnect.current?.click()}>补传原视频</button>
        <input type="file" hidden ref={reconnect} aria-label="补传原视频" accept=".mp4,.mov,.m4v,.webm" onChange={event => {
          const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
          if (file && project.current) void run(signal => recover(project.current!, signal, file));
        }} />
      </div>}
      <div className={`flex min-h-[190px] w-full items-center justify-center overflow-hidden rounded-2xl bg-[#12171d] sm:rounded-[22px] ${turns.length ? 'h-[min(43dvh,480px)]' : 'aspect-[16/10] max-h-[58dvh] sm:aspect-[2/1]'}`}>
        {take ? <video ref={video} aria-label={version ? `试听第 ${version} 版` : '原视频'} src={take.videoUrl} controls playsInline preload="metadata"
          className="h-full w-full object-contain" onError={() => setPreviewError(take.videoUrl)} onLoadedMetadata={() => setPreviewError('')} />
          : <div className="flex flex-col items-center gap-2 text-center text-[#b7c0ca] sm:gap-3">
            <Video aria-hidden className="size-10 text-[#929eab] sm:size-14" strokeWidth={1.6} />
            <p className="text-lg font-medium text-slate-200 sm:text-[22px]">视频预览</p>
            <p className="text-sm sm:text-base">点击 +、粘贴或拖入视频</p>
          </div>}
      </div>
      <div onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault(); event.dataTransfer.dropEffect = busy ? 'none' : 'copy'; setDragging(!busy);
      }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault(); event.stopPropagation(); setDragging(false); receive(transferredFiles(event.dataTransfer));
        }} className="relative rounded-2xl border border-slate-200 bg-white p-3 shadow-[0_5px_16px_rgba(15,23,42,0.07)] focus-within:border-emerald-300 sm:rounded-[22px] sm:px-6 sm:py-5">
        {dragging && <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[inherit] border-2 border-dashed border-emerald-500 bg-emerald-50/95 font-medium text-emerald-800">松开即可上传视频</div>}
        {(turns.length > 0 || stage || error) && <div ref={log} role="log" aria-label="制作对话" onScroll={event => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32;
        }} className="mb-3 max-h-[24dvh] space-y-4 overflow-y-auto overscroll-contain border-b border-slate-100 pb-3 text-sm leading-relaxed text-slate-700">
          {turns.map((turn, index) => <div key={turn.id} className="space-y-1.5">
            <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-emerald-50 px-3.5 py-2 text-slate-900">{turn.instruction}</p>
            {turn.state === 'failed' && turns.slice(index + 1).some(later => later.instruction === turn.instruction && later.version && later.state === 'done')
              ? <details className="text-xs text-slate-500"><summary className="cursor-pointer">历史尝试未完成，后续已生成新版本</summary>{turn.status}</details>
              : turn.state === 'failed' ? <div role="alert" className="flex flex-wrap items-center gap-2 text-red-700">
              <span>{turn.status}</span>
              {!busy && !missing && index === turns.length - 1 && (turn.base === take || turn.version === version) && <button className="font-medium text-emerald-700" onClick={() => conversation.current?.retry(turn.id, category)}>{turn.result ? '继续本次制作' : category === turn.category ? '重试' : `按${category}重试`}</button>}
              <button className="text-slate-600" onClick={() => { setText(current => [current, turn.instruction].filter(Boolean).join('\n')); composer.current?.focus(); }}>返回编辑</button>
            </div> : turn.reply ? <p className="whitespace-pre-wrap break-words">{turn.reply}</p> : <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs text-slate-500">
              <CheckCheck aria-hidden className="size-4 text-emerald-600" />已发送
              <span aria-hidden className="mx-1 h-3 w-px bg-slate-200" />
              <span className="flex items-center gap-1.5 text-emerald-700">
                {['analyzing', 'producing'].includes(turn.state) ? <LoaderCircle aria-hidden className="size-3.5 motion-safe:animate-spin" /> : <Clock3 aria-hidden className="size-3.5" />}{turn.status}
              </span>
            </div>}
            {turn.state === 'done' && turn.retryable && !busy && !missing && index === turns.length - 1 && (turn.base === take || turn.version === version) &&
              <button className="font-medium text-emerald-700" onClick={() => conversation.current?.retry(turn.id)}>补做未完成的声音</button>}
            {turn.version && <div className="flex flex-wrap items-center gap-4 font-medium text-emerald-700">
              {[0, turn.version].map(id => <button key={id} disabled={busy} aria-pressed={version === id} className="rounded-lg px-2 py-1 aria-pressed:bg-emerald-100 disabled:opacity-60" onClick={() => { conversation.current?.select(id); setError(''); }}>{id ? `试听第 ${id} 版` : '原片'}</button>)}
              {!busy && !missing && version === turn.version && take.mix.clips.some(c => c.type === 'dubbing' && c.text?.trim()) &&
                <button aria-haspopup="dialog" onClick={() => { video.current?.pause(); setChoosingVoice(true); }}>更换配音音色</button>}
            </div>}
          </div>)}
          {stage && <p className="flex items-center gap-2 text-emerald-700"><LoaderCircle className="size-4 animate-spin" />{stage}</p>}
          {error && <p role="alert" className="text-red-700">{error}</p>}
        </div>}
        <textarea ref={composer} aria-label="声音制作要求" placeholder={working ? '可以继续补充要求…' : canStart ? '可直接发送，自动制作音乐和音效，有字幕时自动配音。' : '描述你想要的声音…'} rows={3} maxLength={1600} value={text} readOnly={!!stage}
          className="block min-h-20 w-full resize-none bg-transparent text-base leading-7 text-slate-900 outline-none placeholder:text-slate-500 sm:text-lg"
          onChange={event => setText(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); if (!event.repeat) send(); }
          }} />
        {preferredVoice && <div className="mt-2 flex items-center gap-2 text-xs text-emerald-800">
          <span className="truncate">配音 · {preferredVoice.name}</span>
          <button className="shrink-0 underline" onClick={() => chooseVoice()} disabled={!!stage}>恢复自动匹配</button>
        </div>}
        <div className="mt-3 flex items-center gap-1 sm:mt-4 sm:gap-3">
          <input type="file" hidden ref={upload} accept="video/mp4,video/webm,video/quicktime,.m4v" onChange={event => {
            const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) receive([file]);
          }} />
          <button type="button" aria-label={take ? '更换视频' : '上传视频'} title={take ? '更换视频' : '上传视频'} disabled={busy} onClick={() => upload.current?.click()}
            className="flex size-9 shrink-0 items-center justify-center text-slate-500 hover:text-emerald-700"><CirclePlus className="size-7 sm:size-8" strokeWidth={1.35} /></button>
          <span aria-hidden className="h-5 w-px bg-slate-300" />
          <div role="group" aria-label="视频类型" className="grid min-w-0 flex-1 grid-cols-5 gap-0.5 sm:flex sm:gap-2">
            {studioCategories.map(item => <button type="button" key={item} disabled={busy} aria-pressed={item === category} onClick={() => {
              setCategory(item);
              if (project.current) { project.current.category = item; void save(project.current).catch(() => {}); }
            }}
              className="whitespace-nowrap rounded-xl py-2 text-[13px] font-medium text-slate-600 hover:bg-slate-100 aria-pressed:bg-emerald-100 aria-pressed:text-emerald-800 sm:px-4 sm:text-base">{item}</button>)}
          </div>
          <button type="button" aria-haspopup="dialog" disabled={!!stage || !loaded} title={preferredVoice?.name || 'ElevenLabs 音色库 · 自动匹配'}
            onClick={() => { video.current?.pause(); setCasting(true); }}
            className={`flex h-9 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium sm:h-10 sm:px-3 sm:text-sm ${preferredVoice ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700 hover:bg-emerald-50'}`}>
            <Mic aria-hidden className="hidden size-4 sm:block" />配音</button>
          <button type="button" disabled={!ready} aria-label="发送" title={!take ? '请先上传视频' : !text.trim() && canStart ? defaultStudioInstruction : '发送'} onClick={send}
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#008637] text-white enabled:hover:bg-emerald-800 disabled:cursor-default sm:size-11">
            {working && !ready ? <LoaderCircle className="size-5 motion-safe:animate-spin" /> : <ArrowUp className="size-6" />}
          </button>
        </div>
      </div>
    </div>
    {active && exportOpen && version > 0 && take && <Fragment key={take.videoUrl}><StudioExportDialog take={take} version={version} names={names.current}
      confirmCut={(id, cut) => conversation.current?.confirmExport(version, id, cut)} close={() => setExportOpen(false)} /></Fragment>}
    {active && casting && <Suspense fallback={<p role="status">正在打开音色库…</p>}>
      <StudioVoiceDialog current={preferredVoice} close={() => setCasting(false)} confirm={chooseVoice} auto={() => chooseVoice()} />
    </Suspense>}
    {active && choosingVoice && !busy && take && <Suspense fallback={<p role="status">正在打开音色库…</p>}>
      <StudioVoiceDialog current={take.voice} close={() => setChoosingVoice(false)} confirm={voice => {
        follow.current = true;
        conversation.current?.replaceVoice(voice);
        setChoosingVoice(false);
      }} />
    </Suspense>}
  </div>;
}
