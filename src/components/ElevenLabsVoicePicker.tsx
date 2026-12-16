import { Check, Info, Loader2, Pause, Play, Search, X } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { VoiceItem } from '../data/voices';

export default function ElevenLabsVoicePicker({ voiceSearchQuery, handleManualVoiceSearchChange, voiceCategories,
  voiceActiveCategory, setVoiceActiveCategory, voiceGenderFilter, setVoiceGenderFilter, hasVoices, filteredVoiceOptions,
  isLoadingVoices, selectedVoiceId, playingVoiceId, handleSelectVoice, handlePlayVoicePreview }: {
  voiceSearchQuery: string;
  handleManualVoiceSearchChange: (query: string) => void;
  voiceCategories: string[];
  voiceActiveCategory: string;
  setVoiceActiveCategory: (category: string) => void;
  voiceGenderFilter: 'all' | 'male' | 'female';
  setVoiceGenderFilter: (gender: 'all' | 'male' | 'female') => void;
  hasVoices: boolean;
  filteredVoiceOptions: VoiceItem[];
  isLoadingVoices: boolean;
  selectedVoiceId: string;
  playingVoiceId: string | null;
  handleSelectVoice: (voice: VoiceItem) => void;
  handlePlayVoicePreview: (id: string, url: string, event: MouseEvent) => void;
}) {
  return (
    <div className="space-y-3 text-slate-800" aria-label="ElevenLabs 音色列表">
      <div className="relative">
        <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
        <input
          type="text"
          aria-label="搜索 ElevenLabs 音色"
          value={voiceSearchQuery}
          onChange={(event) => handleManualVoiceSearchChange(event.target.value)}
          placeholder="继续细化搜索：声音名、情绪、人物、分类、标签..."
          className="w-full bg-slate-50 border border-slate-200 rounded-xl py-2 pl-9 pr-8 text-xs text-slate-800 focus:ring-1 focus:ring-emerald-500 focus:outline-none transition-all placeholder-slate-400"
        />
        {voiceSearchQuery && (
          <button
            type="button"
            aria-label="清除音色搜索"
            onClick={() => handleManualVoiceSearchChange('')}
            className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <div className="flex items-center justify-between text-[9px] text-slate-400">
        <span>
          {voiceSearchQuery.trim()
            ? `按“${voiceSearchQuery.trim()}”匹配声音`
            : '可手动浏览全部声音，也可输入描述快速定位'}
        </span>
        <span className="font-bold text-slate-500">{filteredVoiceOptions.length} 个结果</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 pb-2">
        <span className="text-[9px] font-bold text-slate-400 uppercase mr-1">分类:</span>
        {voiceCategories.map(category => (
          <button
            key={category}
            type="button"
            aria-pressed={voiceActiveCategory === category}
            onClick={() => setVoiceActiveCategory(category)}
            className={`text-[9px] px-2.5 py-0.5 rounded font-bold transition-all ${
              voiceActiveCategory === category
                ? 'bg-emerald-600 text-white'
                : 'bg-slate-50 hover:bg-slate-100 text-slate-600'
            }`}
          >
            {category}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-1.5 border-b border-slate-100 pb-2">
        <span className="text-[9px] font-bold text-slate-400 uppercase mr-1">性别:</span>
        {[
          { value: 'all', label: '全部', activeClassName: 'bg-emerald-600 text-white' },
          { value: 'male', label: '男声', activeClassName: 'bg-blue-600 text-white' },
          { value: 'female', label: '女声', activeClassName: 'bg-pink-600 text-white' },
        ].map(option => (
          <button
            key={option.value}
            type="button"
            aria-pressed={voiceGenderFilter === option.value}
            onClick={() => setVoiceGenderFilter(option.value as 'all' | 'male' | 'female')}
            className={`text-[9px] px-2.5 py-0.5 rounded font-bold transition-all ${
              voiceGenderFilter === option.value
                ? option.activeClassName
                : 'bg-slate-50 hover:bg-slate-100 text-slate-600'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>

      <div className="max-h-[min(18rem,40dvh)] overflow-y-auto custom-scrollbar space-y-1 pr-1">
        {isLoadingVoices ? (
          <div className="py-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在加载声音库...
          </div>
        ) : !hasVoices ? (
          <div className="py-10 px-4 text-center flex flex-col items-center justify-center gap-3">
            <div className="w-10 h-10 rounded-full bg-amber-50 flex items-center justify-center text-amber-600 border border-amber-100">
              <Info className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-bold text-slate-700">配音声音库为空</p>
              <p className="text-[11px] text-slate-500 max-w-xs leading-relaxed">
                请检查 ElevenLabs 服务状态，或先同步/添加可用声线。
              </p>
            </div>
          </div>
        ) : filteredVoiceOptions.length === 0 ? (
          <div className="py-8 text-center text-slate-400 text-xs">
            未找到匹配的声音，请换一个搜索词或筛选条件。
          </div>
        ) : filteredVoiceOptions.map(voice => {
          const isSelected = selectedVoiceId === voice.id;
          return (
            <div
              key={voice.id}
              className={`w-full px-2.5 rounded-xl flex items-start justify-between gap-3 transition-colors text-left ${
                isSelected ? 'bg-emerald-50/60' : 'hover:bg-slate-50'
              }`}
            >
              <button type="button" aria-label={`选择 ${voice.name}`} aria-pressed={isSelected} onClick={() => handleSelectVoice(voice)}
                className="min-w-0 flex-1 space-y-0.5 py-2 text-left">
                <span className="flex items-center flex-wrap gap-1">
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${voice.gender === 'male' ? 'bg-blue-500' : 'bg-pink-500'}`} />
                  <span className="text-xs font-bold text-slate-850">{voice.name}</span>
                  <span className="text-[9px] text-slate-400 bg-slate-50 px-1 py-0.2 rounded border border-slate-100 font-mono">
                    {voice.category}
                  </span>
                </span>
                <span className="block text-[10px] text-slate-500 truncate leading-normal">{voice.description}</span>
                <span className="flex flex-wrap gap-1">
                  {(voice.tags || []).slice(0, 3).map((tag, index) => (
                    <span key={index} className="text-[9px] text-emerald-700 bg-emerald-50 px-1 rounded-sm">
                      #{tag}
                    </span>
                  ))}
                </span>
              </button>

              <div className="flex shrink-0 items-center gap-1 mt-3">
                <button
                  type="button"
                  onClick={(event) => handlePlayVoicePreview(voice.id, voice.previewUrl || '', event)}
                  aria-label={`${playingVoiceId === voice.id ? '暂停' : '试听'} ${voice.name}`}
                  title="试听"
                  className={`w-5.5 h-5.5 rounded-full flex items-center justify-center border transition-colors ${
                    playingVoiceId === voice.id
                      ? 'bg-emerald-600 border-emerald-500 text-white'
                      : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {playingVoiceId === voice.id ? (
                    <Pause className="w-2.5 h-2.5 fill-current" />
                  ) : (
                    <Play className="w-2.5 h-2.5 fill-current ml-0.2" />
                  )}
                </button>

                <div className={`w-5 h-5 rounded-full flex items-center justify-center border ${
                  isSelected ? 'bg-emerald-600 border-emerald-600 text-white' : 'border-slate-200 bg-white'
                }`}>
                  {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
