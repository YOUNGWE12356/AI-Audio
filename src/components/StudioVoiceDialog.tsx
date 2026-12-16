import { useEffect, useMemo, useRef, useState } from 'react';
import type { ElevenLabsVoice } from '../services/elevenLabsService';
import { studioVoices, voiceOption } from '../services/studioVoices';
import { getFilteredVoiceOptions } from '../utils/elevenLabsVoiceSearch';
import ElevenLabsVoicePicker from './ElevenLabsVoicePicker';

export default function StudioVoiceDialog({ current, close, confirm, auto }: {
  auto?: () => void;
  current?: ElevenLabsVoice; close: () => void; confirm: (voice: ElevenLabsVoice) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [voices, setVoices] = useState<ElevenLabsVoice[]>();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('全部');
  const [gender, setGender] = useState<'all' | 'male' | 'female'>('all');
  const [playing, setPlaying] = useState<string | null>(null);
  const [selected, setSelected] = useState(current?.voice_id ?? '');
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const controller = new AbortController();
    studioVoices(controller.signal).then(setVoices).catch(cause => {
      if (!controller.signal.aborted) { setError(cause.message); setVoices([]); }
    });
    return () => { controller.abort(); audio.current?.pause(); audio.current = null; el.close(); };
  }, []);

  function preview(id: string, url: string) {
    audio.current?.pause();
    audio.current = null;
    setPlaying(null);
    setError('');
    if (id === playing) return;
    if (!url) { setError('这个音色暂无试听样本。'); return; }
    const player = audio.current = new Audio(url);
    setPlaying(id);
    player.onended = () => { if (audio.current === player) setPlaying(null); };
    void player.play().catch(() => {
      if (audio.current === player) { setPlaying(null); setError('试听加载失败，请稍后重试。'); }
    });
  }

  const options = useMemo(() => voices?.map(voiceOption) ?? [], [voices]);
  const filtered = useMemo(() => getFilteredVoiceOptions(options, query, category, gender), [options, query, category, gender]);
  const choice = voices?.find(v => v.voice_id === selected);
  return <dialog ref={dialog} aria-label="ElevenLabs 音色库" onCancel={close}
    className="m-auto max-h-[92dvh] w-[min(34rem,94vw)] overflow-y-auto rounded-2xl bg-white p-5 text-slate-800 shadow-xl backdrop:bg-slate-950/45">
    <h2 className="text-lg font-semibold">ElevenLabs 音色库</h2>
    <p className="mb-4 mt-1 text-xs leading-5 text-slate-600">{auto ? '需要配音时优先使用所选音色。未指定时，根据画面和文字要求自动匹配。' : '确认后只重新生成配音，保留音乐、音效和原版。'}</p>
    <ElevenLabsVoicePicker voiceSearchQuery={query} handleManualVoiceSearchChange={setQuery}
      voiceCategories={['全部', ...new Set<string>(options.map(o => o.category))]} voiceActiveCategory={category} setVoiceActiveCategory={setCategory}
      voiceGenderFilter={gender} setVoiceGenderFilter={setGender} hasVoices={!!options.length} filteredVoiceOptions={filtered}
      isLoadingVoices={!voices} selectedVoiceId={selected} playingVoiceId={playing} handleSelectVoice={v => setSelected(v.id)} handlePlayVoicePreview={preview} />
    {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
    <div className="mt-3 flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-3 text-sm">
      <span className="mr-auto basis-full break-words text-xs text-slate-600 sm:min-w-0 sm:flex-1">{selected === current?.voice_id ? '当前' : '已选'}音色 · {choice?.name || current?.name || '未选择'}</span>
      {auto && <button className="text-emerald-700" onClick={auto}>自动匹配</button>}
      <button onClick={close}>取消</button>
      <button disabled={!choice || selected === current?.voice_id} onClick={() => {
        try { if (choice) confirm(choice); } catch (cause) { setError((cause as Error).message); }
      }} className="rounded-lg bg-emerald-700 px-3 py-2 font-medium text-white disabled:opacity-50">{auto ? '使用音色' : '确认换声'}</button>
    </div>
  </dialog>;
}
