import { createMediaUrl, readMediaBlob } from '../services/mediaClient';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Download, FileUp, Loader2, Plus, RotateCcw, Search, Sparkles, Trash2, X } from 'lucide-react';
import BatchSfxInspector from './BatchSfxInspector';
import BatchSfxVideo from './BatchSfxVideo';
import BatchSfxCostHint from './BatchSfxCostHint';
import PointCostHint from './PointCostHint';
import { isBatchSfxDurationValid, needsBatchSearchQuery } from '../services/sfxBatchBilling';
import { analyzeBatchRequirements, prepareSfxBatchInput, resolveBatchSearchPlan, saveBatchDownload, SFX_BATCH_ACCEPT, validateSfxBatchFile } from '../services/sfxBatchClient';
import { batchFileStem, batchQuerySource, batchRequirementsCsv, createBatchSfxRequest, SFX_BATCH_MAX_ROWS } from '../services/sfxBatch';
import { batchId, clearBatchWorkspace, confirmedVersion, confirmedVersions, confirmBatchVersion, unconfirmBatchVersion, updateBatchVersionRange, batchAudioExports, batchExportRequirements, loadBatchProject, loadBatchVideo, saveBatchVideo, saveBatchProject, type BatchRow, type BatchVersion, type BatchVideoAsset } from '../services/sfxBatchProject';
import { batchTimeRange, batchOccurrenceRange, updateBatchOccurrence, isBatchPoint } from '../services/batchVideoTimeline';
import { readGeneratedSoundEffectDuration } from '../utils/soundEffectAudio';
import type { AudioDownloadRange } from '../services/audioRangeExport';
import { requirementsErrorText as errorText } from '../services/sfxRequirementsErrors';
import { requestLimitMessage } from '../services/requestLimitErrors';
import { isUnavailableBatchPreview, orderBatchPreviews } from '../services/sfxBatchPreview';
import type { SfxBatchInputRequest } from '../utils/requirementTableTransfer';

const inputClass = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 focus:border-emerald-500 focus:outline-none';
const buttonClass = 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:border-emerald-400 disabled:opacity-40 disabled:cursor-not-allowed';

async function api(path: string, body: unknown, timeout = 150_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || data.message || `请求失败（${response.status}）`), { code: data.code });
    }
    // Consume the body before releasing the timeout.
    return path.includes('sound-effect') ? await readMediaBlob(response) : await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error('请求超时，请稍后重试；生成请求不会自动重复扣费。');
    throw error;
  } finally { clearTimeout(timer); }
}

export default function BatchSfxStudio({ active = true, inputRequest = null }: { active?: boolean; inputRequest?: SfxBatchInputRequest | null }) {
  const [rows, setRows] = useState<BatchRow[]>([]);
  const rowsRef = useRef(rows); rowsRef.current = rows;
  const [hydrated, setHydrated] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<{ file: File; url: string } | null>(null);
  const [videoAsset, setVideoAsset] = useState<BatchVideoAsset | null>(null);
  const [videoDuration, setVideoDuration] = useState(0);
  const videoRef = useRef(videoAsset); videoRef.current = videoAsset;
  const videoSaveQueue = useRef(Promise.resolve());
  const projectSaveQueue = useRef(Promise.resolve());
  const projectSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [instructions, setInstructions] = useState('');
  const [append, setAppend] = useState(true);
  const [sourceExpanded, setSourceExpanded] = useState(true);
  const [activeRowId, setActiveRowId] = useState('');
  const [activeOccurrenceIndex, setActiveOccurrenceIndex] = useState(0);
  const [timelineDetails, setTimelineDetails] = useState(false);
  const [activeAudioId, setActiveAudioId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [queueing, setQueueing] = useState(false);
  const busyRef = useRef(false);
  const stopRef = useRef(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');
  const [zipping, setZipping] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [pendingAnalysis, setPendingAnalysis] = useState<{ regenerate: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const instructionsRef = useRef<HTMLTextAreaElement>(null);
  const consumedInputRequest = useRef<string | null>(null);
  const [inputFocusRequest, setInputFocusRequest] = useState<string | null>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const urls = useRef(new Set<string>());
  useEffect(() => {
    if (!file || validateSfxBatchFile(file) !== 'image') { setImagePreview(null); return; }
    const url = URL.createObjectURL(file);
    setImagePreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  useEffect(() => {
    if (timelineDetails) detailsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [timelineDetails, activeRowId]);

  useEffect(() => {
    let mounted = true;
    void Promise.all([loadBatchProject(), loadBatchVideo()]).then(([saved, video]) => {
      if (!mounted) { saved.forEach(r => r.versions.forEach(v => { if (v.url?.startsWith('blob:')) URL.revokeObjectURL(v.url); })); return; }
      saved.forEach(r => r.versions.forEach(v => { if (v.url?.startsWith('blob:')) urls.current.add(v.url); }));
      setRows(saved); setActiveRowId(saved[0]?.id || ''); setSourceExpanded(!saved.length);
      setVideoAsset(video); if (video) setFile(video.file);
      setHydrated(true);
    }).catch(() => { if (mounted) setStorageWarning('已保存工程加载失败，请检查网络后刷新重试。原有工程不会被空白内容覆盖。'); });
    return () => { mounted = false; stopRef.current = true; urls.current.forEach(url => URL.revokeObjectURL(url)); };
  }, []);
  useEffect(() => {
    if (!inputRequest || consumedInputRequest.current === inputRequest.id || !active || !hydrated || busy || queueing || clearing || zipping) return;
    consumedInputRequest.current = inputRequest.id;
    setInstructions(inputRequest.text);
    // A transferred table is its own source. Retain the video and completed audio,
    // but do not re-analyze an old upload alongside this unrelated table.
    setFile(null);
    setAppend(true);
    setSourceExpanded(true);
    setPendingAnalysis(null); setShowClearConfirm(false); setError('');
    setMessage('需求表已带入，点击“分析并列出需求”继续。原有音效列表已保留。');
    setInputFocusRequest(inputRequest.id);
  }, [inputRequest, active, hydrated, busy, queueing, clearing, zipping]);
  useEffect(() => {
    if (!inputFocusRequest || !active || !sourceExpanded) return;
    instructionsRef.current?.focus({ preventScroll: true });
    instructionsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setInputFocusRequest(null);
  }, [inputFocusRequest, active, sourceExpanded]);
  useEffect(() => {
    if (!hydrated || clearing) return;
    const timer = setTimeout(() => {
      projectSaveTimer.current = null;
      projectSaveQueue.current = projectSaveQueue.current.then(() => saveBatchProject(rows)).catch(() => setStorageWarning('素材保存到 CDN 失败，请检查网络后重试；已确认音效仍可下载。'));
    }, 700);
    projectSaveTimer.current = timer;
    return () => clearTimeout(timer);
  }, [rows, hydrated, clearing]);

  const patchRow = (id: string, update: Partial<BatchRow> | ((row: BatchRow) => BatchRow)) => {
    setRows(current => current.map(row => {
      if (row.id !== id) return row;
      const next = typeof update === 'function' ? update(row) : { ...row, ...update };
      if (batchQuerySource(next) !== batchQuerySource(row)) {
        return { ...next, searchQuery: '', searchQuerySource: undefined, alternateSearchQuery: undefined, excludedSources: [], error: undefined,
          status: confirmedVersion(next) ? '已确认音效' : next.versions.length ? '待试听与确认' : '待制作' };
      }
      return next;
    }));
  };
  const patchVersion = (rowId: string, versionId: string, update: (v: BatchVersion) => BatchVersion) => {
    patchRow(rowId, row => ({ ...row, versions: row.versions.map(v => v.id === versionId ? update(v) : v) }));
  };
  const ownUrl = (blob: Blob) => { const url = createMediaUrl(blob); urls.current.add(url); return url; };
  const storeVideo = (video: BatchVideoAsset | null) => {
    setVideoAsset(video); setVideoDuration(0);
    videoSaveQueue.current = videoSaveQueue.current.then(() => saveBatchVideo(video)).catch(() => setStorageWarning('视频保存到 CDN 失败，请检查网络后重新上传；已制作音频仍保留。'));
  };
  const clearWorkspace = async () => {
    if (busyRef.current || !hydrated || zipping || clearing) return;
    busyRef.current = true; setClearing(true); setError('');
    if (projectSaveTimer.current !== null) clearTimeout(projectSaveTimer.current);
    try {
      // Finish earlier writes before deleting, so autosave cannot restore the old workspace.
      await Promise.all([projectSaveQueue.current, videoSaveQueue.current]);
      await clearBatchWorkspace();
      setActiveAudioId(null); setTimelineDetails(false); setActiveRowId('');
      setRows([]); setFile(null); setVideoAsset(null); setVideoDuration(0);
      setInstructions(''); setAppend(true); setSourceExpanded(true); setStorageWarning('');
      setShowClearConfirm(false); setPendingAnalysis(null);
      if (inputRef.current) inputRef.current.value = '';
      urls.current.forEach(url => URL.revokeObjectURL(url)); urls.current.clear();
      setMessage('工作区已清空，可上传新素材开始制作。');
    } catch (e) { setError(`清空失败，工作区已保留：${errorText(e)}`); }
    finally { busyRef.current = false; setClearing(false); }
  };
  const chooseFile = (next: File) => {
    try {
      const kind = validateSfxBatchFile(next);
      setFile(next); setError(''); setSourceExpanded(true); setTimelineDetails(false); setActiveAudioId(null); setPendingAnalysis(null);
      if (kind === 'video') storeVideo({ id: batchId(), file: next });
      else if (videoAsset) storeVideo(null);
    }
    catch (e) { setError(errorText(e)); }
  };
  const analyze = async (regenerate = false) => {
    if (busyRef.current) return;
    const appendResults = !regenerate && append;
    setPendingAnalysis(null);
    busyRef.current = true; setBusy(true); setError(''); setMessage('正在准备分析素材…');
    try {
      const input = await prepareSfxBatchInput(file, instructions, setMessage);
      const analysisVideo = file && validateSfxBatchFile(file) === 'video' ? videoAsset : null;
      const analysis = await analyzeBatchRequirements({ ...input, ...(analysisVideo && videoDuration ? { videoDuration } : {}) }, setMessage);
      const requirements = analysis.items;
      if (analysisVideo && videoRef.current?.id !== analysisVideo.id) throw new Error('视频已更换，请重新分析当前视频。');
      const excluded = analysis.excludedItems.length ? `另有${analysis.excludedItems.length}条非音效需求未进入音效制作：${analysis.excludedItems.map(item => `${item.name}（${item.reason}）`).join('；')}。` : '';
      const inventory = analysis.sourceItemCount !== undefined ? `原表共${analysis.sourceItemCount}条，已逐条核对。` : '';
      if (!requirements.length) {
        if (analysis.excludedItems.length) { setMessage(`${inventory}${excluded}当前列表已保留。`); return; }
        throw new Error('未识别到音效需求，请补充场景说明或更清晰的素材。');
      }
      if ((appendResults ? rowsRef.current.length : 0) + requirements.length > SFX_BATCH_MAX_ROWS) throw new Error(`合并后超过${SFX_BATCH_MAX_ROWS}条，请分批制作或关闭“追加到现有列表”。`);
      const next = requirements.map(row => {
        const range = analysisVideo ? batchTimeRange(row, videoDuration) : null;
        return { ...row, searchQuerySource: batchQuerySource(row), ...(analysisVideo ? { videoId: analysisVideo.id } : {}),
          ...(range ? { endTime: range.end, duration: row.occurrences?.length ? row.duration : Math.max(0.5, Math.min(30, range.end - range.start)) } : {}),
          selected: true, versions: [], excludedSources: [], status: '待制作' };
      });
      if (!appendResults) {
        setActiveAudioId(null); setTimelineDetails(false);
        urls.current.forEach(url => URL.revokeObjectURL(url)); urls.current.clear();
      }
      setRows(current => appendResults ? [...current, ...next] : next);
      const unlocatedCount = analysisVideo ? next.filter(row => !batchTimeRange(row, videoDuration)).length : 0;
      setActiveRowId(next[0].id); setActiveOccurrenceIndex(0); setSourceExpanded(false); setMessage(`${inventory}${regenerate ? '已重新生成' : '分析完成，新增'} ${next.length} 条音效需求。${excluded}${unlocatedCount ? `其中 ${unlocatedCount} 条待定位，可在需求表填写范围。` : ''}`);
    } catch (e) { setError(errorText(e)); setMessage(''); }
    finally { busyRef.current = false; setBusy(false); window.dispatchEvent(new Event('ai-audio:usage-updated')); }
  };
  const requestAnalysis = (regenerate = false) => {
    if (busyRef.current || !hydrated || zipping || clearing) return;
    setShowClearConfirm(false);
    if (!file && !instructions.trim()) {
      setPendingAnalysis(null); setError('请重新上传文件。'); setMessage(''); setSourceExpanded(true);
      return;
    }
    if ((regenerate || !append) && rowsRef.current.some(row => row.versions.length)) {
      setPendingAnalysis({ regenerate });
    } else void analyze(regenerate);
  };
  const add = (time?: number) => {
    if (busyRef.current || !hydrated || rowsRef.current.length >= SFX_BATCH_MAX_ROWS) return;
    if (time !== undefined && videoDuration) time = Math.max(0, Math.min(videoDuration - 0.001, time));
    const id = batchId();
    setRows(current => [...current, { id, name: `Sfx_${current.length + 1}`, description: '', keywords: '', searchQuery: '', duration: 3, scene: '', selected: true, versions: [], excludedSources: [], status: '待制作', ...(videoAsset ? { videoId: videoAsset.id, time, ...(time !== undefined ? { endTime: Math.min(videoDuration, time + 3) } : {}) } : {}) }]);
    setActiveRowId(id);
    setActiveOccurrenceIndex(0);
    if (time !== undefined) setTimelineDetails(true);
    setActiveAudioId(null);
  };
  const movePoint = (id: string, time: number | undefined, endTime?: number, occurrenceIndex = 0) => {
    if (busyRef.current) return;
    if (time === undefined) { setError(''); patchRow(id, row => ({ ...updateBatchOccurrence(row, occurrenceIndex, undefined), videoId: videoAsset?.id })); setActiveOccurrenceIndex(0); return; }
    const row = rowsRef.current.find(row => row.id === id);
    if (!row || !isBatchPoint(time, videoDuration)) { setError('范围开始须在视频时长内，且不能等于视频结束时间。'); return; }
    const previous = row.videoId === videoAsset?.id ? batchOccurrenceRange(row, occurrenceIndex, videoDuration) : null;
    const end = endTime ?? (previous && previous.end > time ? previous.end : Math.min(videoDuration, time + (previous ? previous.end - previous.start : row.duration || 3)));
    if (!Number.isFinite(end) || end <= time || end > videoDuration) { setError('范围结束须大于开始时间，且不能超过视频时长。'); return; }
    setError(''); patchRow(id, row => ({ ...updateBatchOccurrence(row, occurrenceIndex, time, end),
      duration: row.occurrences?.length ? row.duration : Math.max(0.5, Math.min(30, Math.round((end - time) * 1000) / 1000)), videoId: videoAsset?.id }));
  };
  const capture = async (rowId: string, version: BatchVersion) => {
    if (version.blob && version.url) return;
    patchRow(rowId, { status: '正在读取试听音频…' });
    const result = version.url ? { url: version.url } : await api('/api/ai/sfx-batch/capture', { id: version.ticketId }, 65_000);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 35_000);
    let blob: Blob;
    try {
      const response = await fetch(result.url, { signal: controller.signal });
      if ([403, 404, 410].includes(response.status) && version.kind === 'search') {
        const code = version.url ? 'SFX_PREVIEW_EXPIRED' : 'SFX_PREVIEW_UNAVAILABLE';
        throw Object.assign(new Error(requestLimitMessage(code, '')), { code });
      }
      if (!response.ok) throw new Error(response.status === 401 ? '登录已失效，请重新登录。' : '试听音频下载失败，请稍后重试。');
      blob = await readMediaBlob(response);
    } finally { clearTimeout(timer); }
    const url = ownUrl(blob);
    patchVersion(rowId, version.id, v => ({ ...v, blob, url }));
    patchRow(rowId, { status: '待试听与确认' });
  };
  const makeRow = async (row: BatchRow, kind: 'search' | 'generate', searchBatchId: string | undefined, pickedSources: Map<string, number>) => {
    if (kind === 'generate' && !isBatchSfxDurationValid(row.duration)) throw new Error('时长应为0.5～30秒。');
    if (needsBatchSearchQuery(row)) patchRow(row.id, { status: '正在自动转换关键词…', error: undefined });
    const { searchQuery, alternateQuery } = await resolveBatchSearchPlan(row, kind === 'search');
    patchRow(row.id, { searchQuery, searchQuerySource: batchQuerySource(row),
      ...(kind === 'search' ? { alternateSearchQuery: alternateQuery } : {}) });
    const request = createBatchSfxRequest({ ...row, searchQuery }, kind, row.excludedSources, searchBatchId, row.id);
    patchRow(row.id, { status: kind === 'search' ? '正在搜索…' : '正在生成音效…', error: undefined });
    if (kind === 'search') {
      const result = await api(request.endpoint, { ...request.body, description: row.description, fillCandidates: true, alternateQuery }, 140_000);
      if (!result.items?.length) throw new Error(result.message || '没有找到新的相关素材，请修改搜索词后重试。');
      const versions: BatchVersion[] = result.items.map((item: any) => ({ id: batchId(), title: item.matchScore == null ? item.title : `听感 ${item.matchScore}/100 · ${item.title} · ${item.matchReason}`, source: item.source, sourceUrl: item.sourceUrl, ticketId: item.id, kind: 'search' }));
      patchRow(row.id, current => ({ ...current, versions: [...current.versions, ...versions], activeVersionId: versions[0].id,
        excludedSources: [...new Set([...current.excludedSources, ...versions.map(v => v.sourceUrl!).filter(Boolean)])] }));
      let expired = 0;
      for (const version of orderBatchPreviews(versions, pickedSources)) {
        if (stopRef.current) return false;
        try {
          await capture(row.id, version);
          patchRow(row.id, { activeVersionId: version.id });
          const source = version.source || '';
          pickedSources.set(source, (pickedSources.get(source) || 0) + 1);
          return true;
        } catch (error) {
          if (!isUnavailableBatchPreview(error)) throw error;
          if ((error as { code?: string }).code === 'SFX_PREVIEW_EXPIRED') expired++;
        }
      }
      throw new Error(expired === versions.length ? requestLimitMessage('SFX_PREVIEW_EXPIRED', '')
        : '本条候选的公开试听均无法读取，请重新搜索这条需求。');
    } else {
      const blob = await api(request.endpoint, request.body) as Blob;
      const duration = await readGeneratedSoundEffectDuration(blob);
      const version: BatchVersion = { id: batchId(), title: `生成版本 ${row.versions.filter(v => v.kind === 'generate').length + 1}`, kind, blob, url: ownUrl(blob), duration };
      patchRow(row.id, current => ({ ...current, versions: [...current.versions, version], activeVersionId: version.id, status: '待试听与确认' }));
      return true;
    }
  };
  const run = async (kind: 'search' | 'generate', ids: string[]) => {
    if (busyRef.current || !ids.length) return;
    busyRef.current = true; stopRef.current = false; setBusy(true); setQueueing(true); setError('');
    let completed = 0, failed = 0;
    const pickedSources = new Map<string, number>();
    try {
      const searchBatchId = kind === 'search'
        ? (await api('/api/ai/sfx-batch/search-batches', { itemIds: ids })).batchId as string
        : undefined;
      for (const id of ids) {
        if (stopRef.current) break;
        const row = rowsRef.current.find(r => r.id === id); if (!row) continue;
        setActiveRowId(id); setActiveOccurrenceIndex(0); setMessage(`${kind === 'search' ? '搜索' : '生成'} ${completed + failed + 1}/${ids.length}：${row.name}`);
        try {
          if (await makeRow(row, kind, searchBatchId, pickedSources)) completed++;
          else { patchRow(id, { status: '待试听与确认' }); break; }
        }
        catch (e) { failed++; patchRow(id, { status: '制作失败，可重试', error: errorText(e) }); }
        finally { window.dispatchEvent(new Event('ai-audio:usage-updated')); }
      }
      setMessage(`${stopRef.current ? '队列已停止。' : '本轮完成。'}成功 ${completed} 条，失败 ${failed} 条${completed ? '，请试听并点击“确认音效”完成选用。' : '。'}`);
    } catch (e) { setError(errorText(e)); }
    finally { busyRef.current = false; setBusy(false); setQueueing(false); }
  };
  const selectVersion = async (rowId: string, version: BatchVersion) => {
    if (busyRef.current) return;
    setActiveAudioId(null); patchRow(rowId, { activeVersionId: version.id, error: undefined });
    if (version.url && (version.blob || version.kind === 'generate')) return;
    busyRef.current = true; setBusy(true); setMessage(`正在读取候选：${version.title}`);
    try { await capture(rowId, version); setMessage('候选音频已就绪，请试听并点击“确认音效”完成选用。'); }
    catch (e) {
      if (version.url && isUnavailableBatchPreview(e)) patchVersion(rowId, version.id, v => ({ ...v, url: undefined }));
      patchRow(rowId, { status: '试听读取失败', error: errorText(e) }); setMessage('');
    }
    finally { busyRef.current = false; setBusy(false); }
  };
  const onRange = (rowId: string, versionId: string, range: AudioDownloadRange | null) => {
    patchRow(rowId, row => updateBatchVersionRange(row, versionId, range));
  };
  const confirm = (rowId: string, versionId: string, blob: Blob, range: AudioDownloadRange) => {
    patchRow(rowId, row => confirmBatchVersion(row, versionId, blob, range));
    setMessage('音效已确认；可以继续确认其他候选，多个音效会自动编号下载。');
  };
  const csv = (rowId?: string) => batchRequirementsCsv(batchExportRequirements(rows).filter(row => !rowId || row.id === rowId).map(row => {
    const videoRange = row.videoId === videoAsset?.id ? batchTimeRange(row, videoDuration) : null;
    return { ...row, ...(videoRange ? { endTime: videoRange.end } : {}) };
  }));
  const downloadTable = () => saveBatchDownload(new Blob([csv()], { type: 'text/csv;charset=utf-8' }), '音效需求表.csv');
  const ready = batchAudioExports(rows);
  const confirmedRowCount = rows.filter(row => confirmedVersions(row).length > 0).length;
  const zip = async (rowId?: string) => {
    if (!ready.length || zipping) return;
    const entries = ready.filter(entry => !rowId || entry.row.id === rowId);
    if (!entries.length) return;
    setZipping(true); setError('');
    try {
      const JSZip = (await import('jszip')).default, archive = new JSZip();
      entries.forEach(entry => archive.file(entry.name, entry.version.confirmedBlob!));
      archive.file('音效需求表.csv', csv(rowId));
      archive.file('素材来源.txt', entries.map(({ name, version }) => {
        return `${name}\n${version.kind === 'generate' ? 'AI 生成' : `${version.source || ''}\n${version.sourceUrl || ''}`}`;
      }).join('\n\n') + '\n\n搜索素材请遵守对应来源的许可要求。');
      saveBatchDownload(await archive.generateAsync({ type: 'blob', compression: 'STORE' }), rowId ? `${batchFileStem(entries[0].row.name)}.zip` : '批量音效.zip');
      setMessage(`已打包 ${entries.length} 个已确认音效${!rowId && rows.length > confirmedRowCount ? `，另有 ${rows.length - confirmedRowCount} 条需求未确认，未包含在音频包中` : ''}。`);
    } catch (e) { setError(errorText(e)); } finally { setZipping(false); }
  };
  const selectedRows = rows.filter(row => row.selected);
  const downloadRow = (rowId: string) => {
    const entries = ready.filter(entry => entry.row.id === rowId);
    if (entries.length === 1) saveBatchDownload(entries[0].version.confirmedBlob!, entries[0].name);
    else if (entries.length > 1) void zip(rowId);
  };
  const selectedIds = selectedRows.map(row => row.id);
  const activeRow = rows.find(row => row.id === activeRowId) || rows[0];
  const activeVersion = activeRow?.versions.find(v => v.id === activeRow.activeVersionId);
  const chosenVersions = ready.filter(entry => entry.row.id === activeRow?.id);
  const locked = busy || clearing || !hydrated;
  const selectRow = (id: string) => {
    setActiveOccurrenceIndex(0);
    if (id !== activeRow?.id) { setActiveRowId(id); setActiveAudioId(null); }
  };
  const selectVideoRange = (id: string, occurrenceIndex = 0) => {
    selectRow(id); setActiveOccurrenceIndex(occurrenceIndex); setTimelineDetails(true);
    const row = rowsRef.current.find(row => row.id === id);
    if (!row) return;
    const version = confirmedVersion(row) || row.versions.find(version => version.id === row.activeVersionId) || row.versions[0];
    if (version && version.id !== row.activeVersionId) void selectVersion(id, version);
    else if (version && !version.url) void selectVersion(id, version);
  };
  const showTimelineDetails = timelineDetails && !!videoAsset && activeRow?.videoId === videoAsset.id;
  const activeRange = activeRow && activeRow.videoId === videoAsset?.id ? batchOccurrenceRange(activeRow, activeOccurrenceIndex, videoDuration) : null;
  const inspector = <BatchSfxInspector row={activeRow} index={activeRow ? rows.indexOf(activeRow) : 0} version={activeVersion} confirmed={chosenVersions} locked={locked} inline={showTimelineDetails} range={activeRange} hasVideo={!!videoAsset}
    activeAudioId={activeAudioId} setActiveAudioId={setActiveAudioId} onClose={() => setTimelineDetails(false)}
    onEdit={update => { if (activeRow) patchRow(activeRow.id, update); }}
    onRun={kind => { if (activeRow) void run(kind, [activeRow.id]); }}
    onSelectVersion={version => { if (activeRow) void selectVersion(activeRow.id, version); }}
    onDecoded={duration => { if (activeRow && activeVersion) patchVersion(activeRow.id, activeVersion.id, v => v.duration === duration ? v : { ...v, duration }); }}
    onRange={range => { if (activeRow && activeVersion) onRange(activeRow.id, activeVersion.id, range); }}
    onUnconfirm={id => { if (activeRow) patchRow(activeRow.id, row => unconfirmBatchVersion(row, id)); }}
    onDownload={entry => saveBatchDownload(entry.version.confirmedBlob!, entry.name)}
    onConfirm={(blob, range) => { if (activeRow && activeVersion) confirm(activeRow.id, activeVersion.id, blob, range); }} />;

  return <div className="space-y-5">
    <section className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="flex items-center gap-2 text-sm font-bold text-slate-800"><FileUp size={18} className="text-emerald-600" />素材与需求分析</h3><div className="flex flex-wrap items-center gap-3">{!!rows.length && <button type="button" className={buttonClass} disabled={locked || queueing || zipping} onClick={() => requestAnalysis(true)}><RotateCcw size={14} />重新生成需求表</button>}<button type="button" className={`${buttonClass} hover:!border-red-300 hover:!text-red-600`} disabled={locked || queueing || zipping || (!rows.length && !file && !videoAsset && !instructions.trim())} onClick={() => { setPendingAnalysis(null); setShowClearConfirm(true); }}>{clearing ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}{clearing ? '正在清空…' : '清空工作区'}</button><button type="button" className="flex items-center gap-2 text-xs text-slate-500" aria-expanded={sourceExpanded} aria-controls="batch-sfx-source" onClick={() => setSourceExpanded(current => !current)}>{sourceExpanded ? '收起分析设置' : '展开分析设置'}<ChevronDown size={16} className={`transition-transform ${sourceExpanded ? 'rotate-180' : ''}`} /></button></div></div>
      {pendingAnalysis && <div role="alertdialog" aria-modal="false" aria-labelledby="batch-regenerate-title" aria-describedby="batch-regenerate-description" className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3" onKeyDown={e => { if (e.key === 'Escape') setPendingAnalysis(null); }}>
        <h4 id="batch-regenerate-title" className="text-sm font-semibold text-slate-800">重新生成需求表？</h4>
        <p id="batch-regenerate-description" className="text-xs leading-relaxed text-slate-600">重新生成会替换当前需求表，已经搜索或生成的音效（包含已确认版本和剪辑）将丢失，无法恢复。请先下载需要保留的音效。{file ? '将重新分析当前上传素材。' : '将重新分析当前填写的音效需求。'}新需求表生成失败时，当前需求表和音效会保留。</p>
        <PointCostHint kind={file && /^(audio|video)\//.test(file.type) ? 'token-audio' : 'token'} /><p className="text-[11px] text-amber-700">视频和复杂表格可能分多次分析，按实际模型调用累计结算。</p>
        <div className="flex flex-wrap justify-end gap-2"><button type="button" autoFocus className={buttonClass} onClick={() => setPendingAnalysis(null)}>取消</button><button type="button" className={`${buttonClass} !border-amber-600 !bg-amber-600 !text-white`} disabled={locked || queueing || zipping} onClick={() => void analyze(pendingAnalysis.regenerate)}>确认重新生成</button></div>
      </div>}
      {showClearConfirm && <div role="alertdialog" aria-modal="false" aria-labelledby="batch-clear-title" aria-describedby="batch-clear-description" className="rounded-xl border border-red-200 bg-red-50 p-4 space-y-3" onKeyDown={e => { if (e.key === 'Escape' && !clearing) setShowClearConfirm(false); }}>
        <h4 id="batch-clear-title" className="text-sm font-semibold text-slate-800">清空当前工作区？</h4>
        <p id="batch-clear-description" className="text-xs leading-relaxed text-slate-600">将移除上传素材、全部音效需求、视频范围和已制作音效，并清除本地保存。清空后无法恢复，请先下载需要保留的内容。</p>
        <div className="flex flex-wrap justify-end gap-2"><button type="button" autoFocus className={buttonClass} disabled={clearing} onClick={() => setShowClearConfirm(false)}>取消</button><button type="button" className={`${buttonClass} !border-red-600 !bg-red-600 !text-white`} disabled={locked || queueing || zipping} onClick={() => void clearWorkspace()}>{clearing && <Loader2 size={14} className="animate-spin" />}确认清空</button></div>
      </div>}
        <div aria-label="批量制作素材上传区" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (!locked && e.dataTransfer.files[0]) chooseFile(e.dataTransfer.files[0]); }} className="rounded-xl border-2 border-dashed border-slate-200 bg-slate-50 p-3">
          <input ref={inputRef} type="file" className="hidden" accept={SFX_BATCH_ACCEPT} onChange={e => { if (e.target.files?.[0]) chooseFile(e.target.files[0]); e.target.value = ''; }} />
          <button className="flex items-center gap-2 text-xs font-bold text-emerald-700" disabled={locked} onClick={() => inputRef.current?.click()}><FileUp size={18} />{file ? '上传新视频 / 音频 / 图片 / 需求表' : '上传视频 / 音频 / 图片 / 需求表'}</button>
          <p className="mt-2 text-[11px] text-slate-500">可拖拽上传；视频最大500MB，音频、图片与需求表最大20MB。截图可粘贴到下方文本框。</p>
          {file && <div className="mt-3 flex min-w-0 items-center gap-3 text-xs text-slate-700">{imagePreview?.file === file && <img src={imagePreview.url} alt={`上传图片预览：${file.name}`} className="h-20 w-28 shrink-0 rounded-lg border border-slate-200 bg-white object-contain" />}<span className="min-w-0 truncate">{file.name}</span><button className="shrink-0" aria-label="移除素材" disabled={locked} onClick={() => { if (file === videoAsset?.file) storeVideo(null); setFile(null); }}><X size={14} /></button></div>}
        </div>
      <div id="batch-sfx-source" hidden={!sourceExpanded} className="space-y-4">
        <textarea ref={instructionsRef} aria-label="批量音效补充要求" className={`${inputClass} min-h-28 resize-y`} value={instructions} disabled={locked} placeholder="补充场景和制作要求，或直接粘贴音效需求表；可在这里粘贴截图。" onChange={e => setInstructions(e.target.value)} onPaste={(e: React.ClipboardEvent<HTMLTextAreaElement>) => {
          const image = Array.from<File>(e.clipboardData.files).find(f => f.type.startsWith('image/'))
            || Array.from<DataTransferItem>(e.clipboardData.items).find(i => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
          if (image && !locked) { e.preventDefault(); chooseFile(image); }
        }} />
      <div className="flex flex-wrap items-center gap-3">
        <button className={`${buttonClass} !bg-emerald-600 !text-white !border-emerald-600`} disabled={locked || (!file && !instructions.trim())} onClick={() => requestAnalysis()}>{busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}分析并列出需求</button>
        <PointCostHint kind={file && /^(audio|video)\//.test(file.type) ? 'token-audio' : 'token'} />
        <label className="text-xs text-slate-600 flex items-center gap-1.5"><input type="checkbox" checked={append} disabled={locked} onChange={e => setAppend(e.target.checked)} />追加到现有列表</label>
        {!append && !!rows.length && <span className="text-xs text-amber-700">分析成功后将替换当前列表及其音频</span>}
      </div>
      <p className="text-[11px] text-slate-500">关键词用中文填写，搜索或生成时自动提炼为1～2个英文词。视频仅识别新触发的动作/动效，同次动画合并，常驻背景与循环装饰不列需求；范围可手动校准。分析及关键词 AI 转换按实际 Token 计费；联网搜索整批成功共1积分，候选听音排序另按每次至少10积分计费，全部未找到不扣搜索积分，再次搜索算新一批；AI生成每条1版、2积分/秒。</p>
      </div>
    </section>
    {videoAsset && <BatchSfxVideo asset={videoAsset} rows={rows} activeRowId={activeRowId} activeOccurrenceIndex={activeOccurrenceIndex} locked={locked} active={active} onDuration={setVideoDuration} onSelect={selectVideoRange} onAdd={add} onMove={movePoint} onDelete={id => setRows(current => current.filter(row => row.id !== id))} onBeginPlayback={() => setActiveAudioId(null)} />}
    {showTimelineDetails && <div ref={detailsRef}>{inspector}</div>}
    {(message || error || storageWarning) && <div role="status" aria-live="polite" className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs space-y-1">{message && <p className="text-slate-700 flex items-center gap-2">{busy && <Loader2 size={14} className="animate-spin" />}{message}</p>}{error && <p className="text-red-600">{error}</p>}{storageWarning && <p className="text-amber-700">{storageWarning}</p>}</div>}
    <div className="space-y-2">
    <div className="flex flex-wrap gap-3 items-center">
      <button className={buttonClass} disabled={locked || rows.length >= SFX_BATCH_MAX_ROWS} onClick={() => add()}><Plus size={14} />新增音效</button>
      <button className={buttonClass} disabled={locked || !selectedIds.length} onClick={() => void run('search', selectedIds)}><Search size={14} />一键搜索（{selectedIds.length}）</button>
      <button className={buttonClass} disabled={locked || !selectedIds.length || selectedRows.some(row => !isBatchSfxDurationValid(row.duration))} onClick={() => void run('generate', selectedIds)}><Sparkles size={14} />一键生成（{selectedIds.length}）</button>
      {queueing && <button className={buttonClass} onClick={() => { stopRef.current = true; setMessage('当前步骤完成后停止队列，已完成结果会保留。'); }}>停止后续任务</button>}
      <button className={buttonClass} disabled={!rows.length} onClick={downloadTable}><Download size={14} />下载需求表</button>
      <button className={buttonClass} disabled={!ready.length || zipping} onClick={() => void zip()}>{zipping ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}打包下载（{ready.length}）</button>
    </div>
    <div className="max-w-full overflow-x-auto pb-1" aria-label="批量制作积分提示"><div className="flex w-max items-center gap-4">
      <BatchSfxCostHint kind="search" rows={selectedRows} inline />
      <BatchSfxCostHint kind="generate" rows={selectedRows} inline />
    </div></div>
    </div>
    <div className={`grid gap-5 items-start ${showTimelineDetails ? '' : 'xl:grid-cols-[minmax(0,1fr)_350px] 2xl:grid-cols-[minmax(0,1fr)_400px]'}`}>
      <section aria-label="音效需求表" className="min-w-0 rounded-2xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap justify-between items-center gap-2 p-4 border-b border-slate-100 text-xs text-slate-600"><h3 className="font-bold text-slate-800">音效需求表 <span className="ml-1 font-normal text-slate-400">{rows.length} 条</span></h3><span>批量勾选 {selectedIds.length} · 已确认 {confirmedRowCount}/{rows.length} 条需求 · {ready.length} 个音效</span></div>
        <div className="max-h-[680px] overflow-auto">
          <table className="w-full min-w-[760px] table-fixed border-collapse text-left text-xs">
            <caption className="sr-only">可编辑音效需求表，选择一行后在右侧试听与剪辑</caption>
            <colgroup><col className="w-11" /><col className="w-[160px]" /><col /><col className="w-[180px]" /><col className="w-[70px]" /><col className="w-[88px]" /></colgroup>
            <thead className="sticky top-0 z-10 bg-slate-50 text-[11px] text-slate-500"><tr>
              <th scope="col" className="px-3 py-3"><input type="checkbox" aria-label="全选需求" disabled={locked || !rows.length} checked={!!rows.length && selectedIds.length === rows.length} onChange={e => setRows(current => current.map(row => ({ ...row, selected: e.target.checked })))} /></th>
              <th scope="col" className="px-2 py-3 font-medium">文件命名 / 状态</th><th scope="col" className="px-2 py-3 font-medium">音效描述 / 场景</th><th scope="col" className="px-2 py-3 font-medium">音效生成关键词</th><th scope="col" className="px-2 py-3 font-medium">时长 / 范围</th><th scope="col" className="px-2 py-3 font-medium">操作</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {!rows.length && <tr><td colSpan={6} className="p-10 text-center text-slate-400">{hydrated ? '上传素材分析，或新增一条音效需求。' : '正在恢复本地项目…'}</td></tr>}
              {rows.map((row, index) => <tr key={row.id} aria-selected={activeRow?.id === row.id} onClick={() => selectRow(row.id)} onFocus={e => { if (e.target.matches('input, textarea')) selectRow(row.id); }} className={`align-top transition-colors ${activeRow?.id === row.id ? 'bg-emerald-50/60' : 'hover:bg-slate-50/60'}`}>
                <td className={`px-3 py-3 border-l-2 ${activeRow?.id === row.id ? 'border-emerald-500' : 'border-transparent'}`}><input type="checkbox" aria-label={`选择音效${index + 1}`} checked={row.selected} disabled={locked} onChange={e => patchRow(row.id, { selected: e.target.checked })} /><button aria-label={`试听音效${index + 1}`} className={`mt-3 block text-[11px] font-semibold ${activeRow?.id === row.id ? 'text-emerald-700' : 'text-slate-400'}`} onClick={() => selectRow(row.id)}>{String(index + 1).padStart(2, '0')}</button></td>
                <td className="px-2 py-3"><input aria-label={`音效${index + 1}命名`} title={row.name} className={`${inputClass} !px-2 font-medium`} value={row.name} disabled={locked} onChange={e => patchRow(row.id, { name: e.target.value })} onBlur={() => patchRow(row.id, { name: batchFileStem(row.name) })} />{confirmedVersions(row).length ? <span className="mt-3 inline-flex items-center gap-1 rounded-md bg-emerald-100 px-2 py-1 text-[10px] font-semibold text-emerald-700"><Check size={12} />已确认 {confirmedVersions(row).length} 个</span> : <p className="mt-3 text-[10px] leading-4 text-slate-500">{row.status}</p>}<button className="mt-2 block text-[11px] font-semibold text-emerald-700 hover:underline" onClick={() => selectRow(row.id)}>试听 / 剪辑{row.versions.length ? ` · ${row.versions.length} 版` : ''}</button>{row.error && <p title={row.error} className="mt-2 line-clamp-2 text-[10px] text-red-600">{row.error}</p>}</td>
                <td className="px-2 py-3"><textarea aria-label={`音效${index + 1}描述`} className={`${inputClass} !px-2 resize-y min-h-[60px]`} rows={2} value={row.description} disabled={locked} onChange={e => patchRow(row.id, { description: e.target.value })} /><label className="mt-2 block text-[10px] text-slate-400">场景 / 时间点<input aria-label={`音效${index + 1}场景`} className={`${inputClass} mt-1 !px-2`} value={row.scene} disabled={locked} onChange={e => patchRow(row.id, { scene: e.target.value })} /></label>{!!row.occurrences?.length && <p className="mt-2 text-[10px] text-emerald-700" title={[{ time: row.time, endTime: row.endTime }, ...row.occurrences].map(point => `${point.time}—${point.endTime} 秒`).join('；')}>同一音效复用 {row.occurrences.length + 1} 次，时间轴保留全部位置</p>}</td>
                <td className="px-2 py-3"><textarea aria-label={`音效${index + 1}关键词`} rows={2} placeholder="用中文填写，例如：木门吱呀" className={`${inputClass} !px-2 resize-y min-h-[60px]`} value={row.keywords} disabled={locked} onChange={e => patchRow(row.id, { keywords: e.target.value })} /><p className="mt-2 text-[10px] text-slate-400">搜索或生成时自动转换为英文</p></td>
                <td className="px-2 py-3"><input aria-label={`音效${index + 1}时长`} type="number" min="0.5" max="30" step="0.1" className={`${inputClass} !px-1.5 tabular-nums`} value={Number.isFinite(row.duration) ? row.duration : ''} disabled={locked} onChange={e => patchRow(row.id, { duration: e.target.value === '' ? NaN : Number(e.target.value) })} />{videoAsset && <>
                  <label className="mt-3 block text-[10px] text-slate-500">开始 / 秒<input aria-label={`音效${index + 1}范围开始`} type="number" min="0" max={videoDuration || undefined} step="0.001" placeholder="待设置" className={`${inputClass} mt-1 !px-1 tabular-nums`} value={row.videoId === videoAsset.id ? row.time ?? '' : ''} disabled={locked || !videoDuration} onChange={e => movePoint(row.id, e.target.value === '' ? undefined : Number(e.target.value))} /></label>
                  <label className="mt-2 block text-[10px] text-slate-500">结束 / 秒<input aria-label={`音效${index + 1}范围结束`} type="number" min={row.time ?? 0} max={videoDuration || undefined} step="0.001" placeholder="待设置" className={`${inputClass} mt-1 !px-1 tabular-nums`} value={row.videoId === videoAsset.id ? batchTimeRange(row, videoDuration)?.end ?? '' : ''} disabled={locked || !videoDuration || row.videoId !== videoAsset.id || row.time === undefined} onChange={e => { if (e.target.value !== '') movePoint(row.id, row.time, Number(e.target.value)); }} /></label>
                </>}</td>
                <td className="px-2 py-3 space-y-2">
                  <button aria-label={`搜索音效${index + 1}`} title={row.versions.some(v => v.kind === 'search') ? '再次搜索' : '搜索'} className={`${buttonClass} w-full !px-1.5`} disabled={locked} onClick={() => void run('search', [row.id])}><Search size={12} />搜索</button>
                  <button aria-label={`生成音效${index + 1}`} title={row.versions.some(v => v.kind === 'generate') ? '再次生成' : '生成'} className={`${buttonClass} w-full !px-1.5`} disabled={locked || !isBatchSfxDurationValid(row.duration)} onClick={() => void run('generate', [row.id])}><Sparkles size={12} />生成</button>
                  <div className="flex justify-between gap-1"><button aria-label={`下载音效${index + 1}`} title={confirmedVersions(row).length > 1 ? '打包下载此需求的全部已确认音效' : '下载已确认音效'} className={`${buttonClass} !p-2`} disabled={!confirmedVersion(row) || zipping} onClick={() => downloadRow(row.id)}><Download size={13} /></button><button className={`${buttonClass} !p-2 hover:!text-red-500`} aria-label={`删除音效${index + 1}`} title="删除需求" disabled={locked} onClick={() => setRows(current => current.filter(r => r.id !== row.id))}><Trash2 size={13} /></button></div>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <p className="border-t border-slate-100 px-4 py-2 text-[10px] text-slate-400">点击任一行，在右侧查看对应音效。关键词用中文填写，搜索或生成时自动转换为英文；留空时从音效描述提炼。</p>
      </section>
      {!showTimelineDetails && inspector}
    </div>
  </div>;
}
