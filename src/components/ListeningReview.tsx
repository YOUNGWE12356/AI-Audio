import React, { useEffect, useRef, useState } from 'react';
import { prepareAudioReference } from '../services/audioAnalysisClient';
import { listeningTasks, type ListeningTask } from '../services/listeningTasks';

export default function ListeningReview({ task, context = '', apply }: { task: ListeningTask; context?: string; apply?: (value: string) => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [note, setNote] = useState('');
  const [result, setResult] = useState<{summary:string; findings:string[]; prompt:string; englishPrompt:string; coverage:number[]; matches?:Array<{id:string; name:string; matchScore?:number; matchReason?:string}>} | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const analyze = async () => {
    if (!files.length || files.length > 2 || active.current) return;
    const controller = new AbortController(); active.current = controller;
    setBusy(true); setError(''); setResult(null);
    try {
      const references = [];
      for (const file of files) references.push(await prepareAudioReference(file, controller.signal, true));
      const response = await fetch('/api/ai/audio-analysis/review', { method: 'POST', signal: controller.signal,
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({task, context: note || context, files: references}) });
      const data = await response.json();
      if (!response.ok || data.analysisBasis !== 'audio') throw new Error(data.error || '听音失败，请检查文件和模型配置。');
      setResult(data);
    } catch (e: any) { if (!controller.signal.aborted) setError(e.message); }
    finally { active.current = null; setBusy(false); }
  };
  return <details className="my-2 max-h-[44vh] shrink-0 overflow-auto rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
    <summary className="cursor-pointer font-semibold text-emerald-700">{listeningTasks[task][0]}</summary>
    <div className="mt-3 space-y-2">
      <p>选择 1–2 份音频。GPT 听取每份前 5 分钟内最多 36 秒，按听音计费，10 积分起。{task === 'library' && '按关键词初筛最多 5 条并与第一份原声对比，候选听音另计积分。'}</p>
      <input type="file" accept="audio/*" multiple disabled={busy} className="w-full" onChange={event => {
        const next = Array.from(event.target.files || []); setResult(null); setFiles(next); setError(next.length > 2 ? '最多选择两份音频。' : '');
      }} />
      {files.length === 2 && <p className="break-all">A · {files[0].name}　B · {files[1].name}</p>}
      <textarea value={note} onChange={e => setNote(e.target.value)} disabled={busy} rows={2} maxLength={6000} placeholder={context ? '留空沿用当前描述或台词' : '补充要求或核对文稿（选填）'} className="w-full rounded-lg border border-slate-200 p-2" />
      <button type="button" disabled={!files.length || files.length > 2 || busy} onClick={analyze} className="rounded-lg bg-emerald-700 px-3 py-2 text-white disabled:opacity-50">{busy ? '正在听音…' : '开始深度听音'}</button>
      {error && <p role="alert" className="text-red-600">{error}</p>}
      {result && <div className="space-y-2 whitespace-pre-wrap break-words leading-relaxed" aria-live="polite">
        <p>已听取 {result.coverage.map(s => s.toFixed(1)).join(' / ')} 秒 · {result.summary}</p>
        <ul className="list-disc pl-4">{result.findings.map((x,i) => <li key={i}>{x}</li>)}</ul>
        <p>{result.prompt}</p><p lang="en">{result.englishPrompt}</p>
        {result.matches?.map(match => <div key={match.id} className="border-t border-slate-200 pt-2">
          <button type="button" className="font-semibold text-emerald-700" onClick={() => apply?.(match.name)}>{match.name}</button>
          {match.matchScore == null ? ' · 关键词匹配' : ` · ${match.matchScore}/100 · ${match.matchReason}`}
        </div>)}
        {apply && (task !== 'voice' || Boolean((note || context).trim())) && <button type="button" onClick={() => apply(result.prompt)} className="font-bold text-emerald-700">{task === 'library' ? '使用关键词搜索' : '填入编辑框'}</button>}
      </div>}
    </div>
  </details>;
}
