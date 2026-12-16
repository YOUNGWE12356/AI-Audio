import { VIDEO_AUDIO_LAB_LABEL, VIDEO_AUDIO_LAB_TAB, type VideoView } from '../utils/workspaceNavigation';

const views = [
  { id: VIDEO_AUDIO_LAB_TAB, label: VIDEO_AUDIO_LAB_LABEL },
  { id: 'video-soundtrack', label: '多轨编辑模式' },
] as const;

export default function VideoWorkspaceTabs({ view, onSelect }: { view: VideoView; onSelect: (view: VideoView) => void }) {
  return (
    <div className="flex shrink-0 items-center border-b border-slate-200 bg-white px-3 py-2 sm:px-6">
      <div role="tablist" aria-label="视频生成音频模式" className="inline-flex max-w-full gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1">
        {views.map(({ id, label }, index) => (
          <button key={id} id={`${id}-tab`} type="button" role="tab" aria-selected={view === id}
            aria-controls={`${id}-panel`} tabIndex={view === id ? 0 : -1}
            className={`rounded-lg px-3 py-2 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-emerald-600 sm:px-5 ${
              view === id ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
            onClick={() => onSelect(id)}
            onKeyDown={event => {
              let next: VideoView;
              switch (event.key) {
                case 'Home': next = views[0].id; break;
                case 'End': next = views[1].id; break;
                case 'ArrowRight': case 'ArrowLeft': next = views[1 - index].id; break;
                default: return;
              }
              event.preventDefault();
              onSelect(next);
              document.getElementById(`${next}-tab`)?.focus();
            }}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
