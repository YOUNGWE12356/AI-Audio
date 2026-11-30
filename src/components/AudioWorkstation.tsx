/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { 
  Play, 
  Pause, 
  Square, 
  Plus, 
  Volume2, 
  VolumeX, 
  Scissors, 
  Download, 
  Upload, 
  Music, 
  Layers, 
  FileAudio,
  Radio,
  ArrowRight,
  Sparkles,
  MousePointer2,
  Eraser,
  Copy,
  ClipboardPaste,
  Trash2,
  Maximize2,
  Minimize2,
  Magnet,
  Gauge,
  Timer,
  ChevronUp,
  Repeat
} from 'lucide-react';
import { encodeMp3, encodeWav, resampleAudioBuffer } from '../services/audioEncoderService';
import { getClipPlaybackRegion, getSourceWaveform, resizeAudioClip } from '../utils/audioClipEditing';
import { DEFAULT_TIMELINE_ZOOM, timelineTickStep, zoomTimelineAtPointer } from '../utils/timelineZoom';
import { loopPlayhead, scheduleLoopPasses } from '../utils/workstationLoop';

interface AudioClip {
  id: string;
  name: string;
  startTime: number; // in seconds from track start
  duration: number;  // in seconds
  buffer: AudioBuffer;
  sourceBuffer?: AudioBuffer; // original/current base buffer used for non-cascading transpose
  sourceOffset?: number; // visible event start within the full buffer, in source seconds
  color: string;     // Tailwind classes for bg/border
  fadeIn?: number;   // fade in duration in seconds
  fadeOut?: number;  // fade out duration in seconds
  gain?: number;     // event gain, 0 to 200
  muted?: boolean;   // event mute
  transposeSemitones?: number;
  playbackRate?: number; // 0.5x to 2x timeline playback speed
}

interface AudioTrack {
  id: string;
  name: string;
  volume: number;    // channel fader in dB: 0.0 = unity gain
  pan: number;       // -100 left to 100 right
  muted: boolean;
  solo: boolean;
  clips: AudioClip[];
}

interface ClipClipboard {
  clip: AudioClip;
  sourceTrackId: string;
}

interface TrackContextMenuState {
  x: number;
  y: number;
  trackId: string | null;
}

interface WorkstationHistorySnapshot {
  tracks: AudioTrack[];
  selectedClip: { trackId: string; clipId: string } | null;
}

type ToolMode = 'select' | 'split' | 'erase' | 'mute';
type ResizeEdge = 'left' | 'right';
type WorkstationExportFormat = 'wav' | 'mp3';
type WorkstationBitDepth = 16 | 24 | 32;
type RulerMode = 'time' | 'bars';
type TimeSignature = '2/4' | '3/4' | '4/4' | '5/4' | '6/8' | '7/8' | '12/8';

// Colors list for visual representation of clips
const CLIP_COLORS = [
  { bg: 'bg-emerald-700/90 border-emerald-300/40 text-emerald-50', wave: '#6ee7b7' },
  { bg: 'bg-indigo-600/90 border-indigo-300/40 text-indigo-50', wave: '#c4b5fd' },
  { bg: 'bg-orange-600/90 border-orange-300/40 text-orange-50', wave: '#fed7aa' },
  { bg: 'bg-rose-700/90 border-rose-300/40 text-rose-50', wave: '#fda4af' },
  { bg: 'bg-sky-600/90 border-sky-300/40 text-sky-50', wave: '#bae6fd' },
  { bg: 'bg-violet-700/90 border-violet-300/40 text-violet-50', wave: '#ddd6fe' },
  { bg: 'bg-teal-700/90 border-teal-300/40 text-teal-50', wave: '#99f6e4' },
];

const TRACK_ACCENT_CLASSES = [
  'bg-emerald-400',
  'bg-indigo-400',
  'bg-orange-400',
  'bg-rose-400',
  'bg-sky-400',
  'bg-violet-400',
  'bg-teal-400',
];

const WORKSTATION_SAMPLE_RATE = 48000;
const WORKSTATION_BIT_DEPTH: WorkstationBitDepth = 24;
const DEFAULT_TRACK_HEIGHT = 88;
const MIN_TRACK_HEIGHT = 64;
const MAX_TRACK_HEIGHT = 220;
const DEFAULT_TRACK_HEADER_WIDTH = 216;
const MIN_TRACK_HEADER_WIDTH = 200;
const MAX_TRACK_HEADER_WIDTH = 420;
const MIN_TRACK_VOLUME_DB = -60;
const MAX_TRACK_VOLUME_DB = 6;
const DEFAULT_TRACK_VOLUME_DB = 0;
const DEFAULT_TEMPO_BPM = 120;
const MIN_TEMPO_BPM = 40;
const MAX_TEMPO_BPM = 240;
const DEFAULT_RULER_MODE: RulerMode = 'time';
const DEFAULT_TIME_SIGNATURE: TimeSignature = '4/4';
const MIN_CLIP_PLAYBACK_RATE = 0.5;
const MAX_CLIP_PLAYBACK_RATE = 2;
const TIME_SIGNATURE_OPTIONS: TimeSignature[] = ['2/4', '3/4', '4/4', '5/4', '6/8', '7/8', '12/8'];

const createToolCursor = (label: string, fallback: string) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><rect x="1" y="1" width="26" height="26" rx="7" fill="rgba(15,23,42,0.92)" stroke="rgba(56,189,248,0.95)" stroke-width="2"/><text x="14" y="18" text-anchor="middle" font-size="14" font-family="Arial, sans-serif" font-weight="700" fill="white">${label}</text></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 14 14, ${fallback}`;
};

const TOOL_CURSOR_BY_MODE: Record<ToolMode, string> = {
  select: 'default',
  split: createToolCursor('✂', 'crosshair'),
  erase: createToolCursor('⌫', 'not-allowed'),
  mute: createToolCursor('M', 'pointer'),
};

interface AudioWorkstationProps {
  active: boolean;
  pendingImport?: { id: string; files: File[]; separateTracks?: boolean } | null;
  onPendingImportConsumed?: (id: string) => void;
}

export default function AudioWorkstation({ active, pendingImport = null, onPendingImportConsumed }: AudioWorkstationProps) {
  // Web Audio Context reference
  const audioCtxRef = useRef<AudioContext | null>(null);
  
  // Tracks state
  const [tracks, setTracks] = useState<AudioTrack[]>([
    { id: 'track-1', name: '音频轨 1', volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] },
    { id: 'track-2', name: '音频轨 2', volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] },
    { id: 'track-3', name: '音频轨 3', volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] },
    { id: 'track-4', name: '音频轨 4', volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] },
    { id: 'track-5', name: '音频轨 5', volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] },
    { id: 'track-6', name: '音频轨 6', volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] },
  ]);

  // Global Transport States
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [loopEnabled, setLoopEnabled] = useState(false);
  const loopEnabledRef = useRef(false);
  const loopDurationRef = useRef(0);
  const loopTimerRef = useRef<number | null>(null);
  const [currentTime, setCurrentTime] = useState<number>(0); // Playhead in seconds
  const [selectedClip, setSelectedClip] = useState<{ trackId: string; clipId: string } | null>(null);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<number>(0);
  const [isDecoding, setIsDecoding] = useState<boolean>(false);
  const [toolMode, setToolMode] = useState<ToolMode>('select');
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [snapStep, setSnapStep] = useState<number>(0.1);
  const [rulerMode, setRulerMode] = useState<RulerMode>(DEFAULT_RULER_MODE);
  const [tempoBpm, setTempoBpm] = useState<number>(DEFAULT_TEMPO_BPM);
  const [timeSignature, setTimeSignature] = useState<TimeSignature>(DEFAULT_TIME_SIGNATURE);
  const [exportFormat, setExportFormat] = useState<WorkstationExportFormat>('wav');
  const [exportSampleRate, setExportSampleRate] = useState<number>(WORKSTATION_SAMPLE_RATE);
  const [exportBitrate, setExportBitrate] = useState<number>(192);
  const [exportBitDepth, setExportBitDepth] = useState<WorkstationBitDepth>(WORKSTATION_BIT_DEPTH);
  const [showExportSetup, setShowExportSetup] = useState<boolean>(false);
  const [copiedClip, setCopiedClip] = useState<ClipClipboard | null>(null);
  const [copiedTrack, setCopiedTrack] = useState<AudioTrack | null>(null);
  const [trackContextMenu, setTrackContextMenu] = useState<TrackContextMenuState | null>(null);
  const [recordingTrackId, setRecordingTrackId] = useState<string | null>(null);
  const [recordingDuration, setRecordingDuration] = useState<number>(0);
  const [transposeSemitones, setTransposeSemitones] = useState<number>(0);
  const [clipPlaybackRate, setClipPlaybackRate] = useState<number>(1);
  const [isMetronomeEnabled, setIsMetronomeEnabled] = useState<boolean>(false);
  const [isPitchShifting, setIsPitchShifting] = useState<boolean>(false);
  const [isFileDragActive, setIsFileDragActive] = useState<boolean>(false);
  const [isWorkstationExpanded, setIsWorkstationExpanded] = useState<boolean>(false);
  const [historyVersion, setHistoryVersion] = useState<number>(0);
  const [trackHeaderWidth, setTrackHeaderWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return DEFAULT_TRACK_HEADER_WIDTH;
    const saved = Number(window.localStorage.getItem('ai-audio-workstation-track-header-width'));
    return Number.isFinite(saved)
      ? Math.max(MIN_TRACK_HEADER_WIDTH, Math.min(MAX_TRACK_HEADER_WIDTH, saved))
      : DEFAULT_TRACK_HEADER_WIDTH;
  });
  const [trackHeights, setTrackHeights] = useState<Record<string, number>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const parsed = JSON.parse(window.localStorage.getItem('ai-audio-workstation-track-heights') || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  });
  const [trackHeaderResizeDrag, setTrackHeaderResizeDrag] = useState<{ startX: number; initialWidth: number } | null>(null);
  const [trackHeightResizeDrag, setTrackHeightResizeDrag] = useState<{ trackId: string; startY: number; initialHeight: number } | null>(null);
  const [panKnobDrag, setPanKnobDrag] = useState<{ trackId: string; startX: number; initialPan: number } | null>(null);

  // Timeline configuration
  const [ZOOM_PX_PER_SECOND, setTimelineZoom] = useState(DEFAULT_TIMELINE_ZOOM);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const timelineZoomRef = useRef(DEFAULT_TIMELINE_ZOOM);
  const pendingZoomScrollRef = useRef<number | null>(null);
  const [timelineViewport, setTimelineViewport] = useState({ left: 0, width: 1600 });
  const TIMELINE_MAX_SECONDS = 180; // default 3 minutes, expands dynamically
  const TIMELINE_CONTENT_WIDTH = TIMELINE_MAX_SECONDS * ZOOM_PX_PER_SECOND;
  const [timeSignatureBeatsRaw, timeSignatureUnitRaw] = timeSignature.split('/').map(Number);
  const beatsPerBar = Number.isFinite(timeSignatureBeatsRaw) ? timeSignatureBeatsRaw : 4;
  const beatUnit = Number.isFinite(timeSignatureUnitRaw) ? timeSignatureUnitRaw : 4;
  const beatDurationSeconds = (60 / tempoBpm) * (4 / beatUnit);
  const barDurationSeconds = beatDurationSeconds * beatsPerBar;
  const activeSnapStep = rulerMode === 'bars' ? beatDurationSeconds : snapStep;
  
  // Audio sources keeping track of what's playing in real time
  const activeSourcesRef = useRef<{
    source: AudioBufferSourceNode;
    trackId: string;
    clipId: string;
    trackGainNode: GainNode;
    trackPanNode: StereoPannerNode;
    clipMuteGainNode: GainNode;
  }[]>([]);
  const activeMetronomeSourcesRef = useRef<OscillatorNode[]>([]);
  const playbackStartTimeRef = useRef<number>(0);
  const playbackStartPlayheadRef = useRef<number>(0);
  const animationFrameRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileDragDepthRef = useRef<number>(0);
  const consumedPendingImportRef = useRef<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingTrackIdRef = useRef<string | null>(null);
  const recordingStartTimeRef = useRef<number>(0);
  const recordingStartedAtRef = useRef<number>(0);
  const recordingTimerRef = useRef<number | null>(null);

  // Synchronized refs for real-time playhead loop to avoid stale React closures
  const isPlayingRef = useRef<boolean>(false);
  const tracksRef = useRef<AudioTrack[]>(tracks);
  const selectedClipRef = useRef<{ trackId: string; clipId: string } | null>(selectedClip);
  const undoStackRef = useRef<WorkstationHistorySnapshot[]>([]);
  const redoStackRef = useRef<WorkstationHistorySnapshot[]>([]);
  const lastTracksSnapshotRef = useRef<AudioTrack[]>(tracks);
  const lastSelectedClipSnapshotRef = useRef<{ trackId: string; clipId: string } | null>(selectedClip);
  const isApplyingHistoryRef = useRef<boolean>(false);
  const historyTransactionRef = useRef<WorkstationHistorySnapshot | null>(null);
  const transposeJobIdRef = useRef<number>(0);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

  useEffect(() => {
    selectedClipRef.current = selectedClip;
    lastSelectedClipSnapshotRef.current = selectedClip;
  }, [selectedClip]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem('ai-audio-workstation-track-header-width', String(trackHeaderWidth));
  }, [trackHeaderWidth]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem('ai-audio-workstation-track-heights', JSON.stringify(trackHeights));
  }, [trackHeights]);

  useEffect(() => {
    if (!isWorkstationExpanded) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsWorkstationExpanded(false);
      }
    };

    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isWorkstationExpanded]);

  useEffect(() => {
    if (!trackContextMenu) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!target?.closest('[data-workstation-context-menu]')) {
        setTrackContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTrackContextMenu(null);
    };

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [trackContextMenu]);

  useEffect(() => {
    if (!trackHeaderResizeDrag) return;

    const handleMouseMove = (event: MouseEvent) => {
      const nextWidth = trackHeaderResizeDrag.initialWidth + event.clientX - trackHeaderResizeDrag.startX;
      setTrackHeaderWidth(Math.max(MIN_TRACK_HEADER_WIDTH, Math.min(MAX_TRACK_HEADER_WIDTH, nextWidth)));
    };

    const handleMouseUp = () => {
      setTrackHeaderResizeDrag(null);
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [trackHeaderResizeDrag]);

  useEffect(() => {
    if (!trackHeightResizeDrag) return;

    const handleMouseMove = (event: MouseEvent) => {
      const nextHeight = trackHeightResizeDrag.initialHeight + event.clientY - trackHeightResizeDrag.startY;
      setTrackHeights(prev => ({
        ...prev,
        [trackHeightResizeDrag.trackId]: Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, nextHeight)),
      }));
    };

    const handleMouseUp = () => {
      setTrackHeightResizeDrag(null);
    };

    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [trackHeightResizeDrag]);

  useEffect(() => {
    if (!panKnobDrag) return;

    const handleMouseMove = (event: MouseEvent) => {
      const nextPan = clampPan(panKnobDrag.initialPan + event.clientX - panKnobDrag.startX);
      updateTrackProp(panKnobDrag.trackId, 'pan', nextPan);
    };

    const handleMouseUp = () => {
      setPanKnobDrag(null);
    };

    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [panKnobDrag, tracks, isPlaying]);

  const isSelectedClipStillValid = (
    snapshotTracks: AudioTrack[],
    snapshotSelectedClip: { trackId: string; clipId: string } | null,
  ) => {
    if (!snapshotSelectedClip) return false;
    return snapshotTracks.some(track => (
      track.id === snapshotSelectedClip.trackId &&
      track.clips.some(clip => clip.id === snapshotSelectedClip.clipId)
    ));
  };

  const pushUndoSnapshot = (snapshot: WorkstationHistorySnapshot) => {
    undoStackRef.current = [...undoStackRef.current, snapshot].slice(-80);
    redoStackRef.current = [];
    setHistoryVersion(version => version + 1);
  };

  const beginHistoryTransaction = () => {
    if (historyTransactionRef.current) return;
    historyTransactionRef.current = {
      tracks: tracksRef.current,
      selectedClip: selectedClipRef.current,
    };
  };

  const endHistoryTransaction = () => {
    const snapshot = historyTransactionRef.current;
    historyTransactionRef.current = null;
    if (!snapshot || snapshot.tracks === tracksRef.current) return;
    pushUndoSnapshot(snapshot);
  };

  useEffect(() => {
    if (isApplyingHistoryRef.current) {
      isApplyingHistoryRef.current = false;
      lastTracksSnapshotRef.current = tracks;
      tracksRef.current = tracks;
      return;
    }

    if (historyTransactionRef.current) {
      lastTracksSnapshotRef.current = tracks;
      tracksRef.current = tracks;
      return;
    }

    if (lastTracksSnapshotRef.current !== tracks) {
      pushUndoSnapshot({
        tracks: lastTracksSnapshotRef.current,
        selectedClip: lastSelectedClipSnapshotRef.current,
      });
      lastTracksSnapshotRef.current = tracks;
      tracksRef.current = tracks;
    }
  }, [tracks]);

  const applyHistorySnapshot = (snapshot: WorkstationHistorySnapshot) => {
    isApplyingHistoryRef.current = true;
    if (isPlayingRef.current) {
      handlePause();
    }
    setTracks(snapshot.tracks);
    setSelectedClip(isSelectedClipStillValid(snapshot.tracks, snapshot.selectedClip) ? snapshot.selectedClip : null);
  };

  const handleUndo = () => {
    const snapshot = undoStackRef.current.pop();
    if (!snapshot) return false;
    redoStackRef.current = [
      ...redoStackRef.current,
      { tracks: tracksRef.current, selectedClip: selectedClipRef.current },
    ].slice(-80);
    applyHistorySnapshot(snapshot);
    setHistoryVersion(version => version + 1);
    return true;
  };

  const handleRedo = () => {
    const snapshot = redoStackRef.current.pop();
    if (!snapshot) return false;
    undoStackRef.current = [
      ...undoStackRef.current,
      { tracks: tracksRef.current, selectedClip: selectedClipRef.current },
    ].slice(-80);
    applyHistorySnapshot(snapshot);
    setHistoryVersion(version => version + 1);
    return true;
  };

  useEffect(() => {
    if (!selectedClip) {
      setTransposeSemitones(0);
      setClipPlaybackRate(1);
      return;
    }

    const track = tracksRef.current.find(t => t.id === selectedClip.trackId);
    const clip = track?.clips.find(c => c.id === selectedClip.clipId);
    setTransposeSemitones(clip?.transposeSemitones ?? 0);
    setClipPlaybackRate(clip?.playbackRate ?? 1);
  }, [selectedClip?.trackId, selectedClip?.clipId]);

  // Drag and Drop clip states
  const [draggingClip, setDraggingClip] = useState<{
    trackId: string;
    clipId: string;
    originalStartTime: number;
    startX: number;
    startY: number;
  } | null>(null);

  const [dragOverInfo, setDragOverInfo] = useState<{
    trackId: string;
    targetStartTime: number;
  } | null>(null);

  const [fadeDrag, setFadeDrag] = useState<{
    trackId: string;
    clipId: string;
    edge: 'in' | 'out';
    startX: number;
    initialFade: number;
    clipDuration: number;
  } | null>(null);

  const [resizeDrag, setResizeDrag] = useState<{
    trackId: string;
    clipId: string;
    edge: ResizeEdge;
    startX: number;
    originalClip: AudioClip;
  } | null>(null);

  const changeTimelineZoom = (nextZoom: number, pointerX: number) => {
    const viewport = timelineScrollRef.current;
    if (!viewport) return;
    const next = zoomTimelineAtPointer(timelineZoomRef.current, nextZoom,
      pendingZoomScrollRef.current ?? viewport.scrollLeft, pointerX, trackHeaderWidth);
    if (next.zoom === timelineZoomRef.current) return;
    timelineZoomRef.current = next.zoom;
    pendingZoomScrollRef.current = next.scrollLeft;
    setTimelineZoom(next.zoom);
  };

  useLayoutEffect(() => {
    if (timelineScrollRef.current && pendingZoomScrollRef.current !== null) {
      timelineScrollRef.current.scrollLeft = pendingZoomScrollRef.current;
      pendingZoomScrollRef.current = null;
    }
  }, [ZOOM_PX_PER_SECOND]);

  useEffect(() => {
    const viewport = timelineScrollRef.current;
    if (!viewport) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setTimelineViewport({ left: viewport.scrollLeft, width: viewport.clientWidth }));
    };
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    viewport.addEventListener('scroll', update, { passive: true });
    update();
    return () => { observer.disconnect(); viewport.removeEventListener('scroll', update); cancelAnimationFrame(frame); };
  }, []);

  useEffect(() => {
    const viewport = timelineScrollRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-workstation-timeline]')) return;
      if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || !event.deltaY) return;
      // A non-passive listener prevents the page from scrolling or browser zooming.
      event.preventDefault();
      if (resizeDrag || fadeDrag || draggingClip) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      const factor = Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.002);
      changeTimelineZoom(timelineZoomRef.current * factor, event.clientX - viewport.getBoundingClientRect().left);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [trackHeaderWidth, resizeDrag, fadeDrag, draggingClip]);

  const clampFade = (value: number, duration: number) => (
    Math.max(0, Math.min(duration / 2, value))
  );

  const snapTime = (time: number) => {
    if (!snapEnabled || activeSnapStep <= 0) return Math.max(0, time);
    return Math.max(0, parseFloat((Math.round(time / activeSnapStep) * activeSnapStep).toFixed(3)));
  };

  const clampTempoBpm = (value: number) => (
    Number.isFinite(value) ? Math.max(MIN_TEMPO_BPM, Math.min(MAX_TEMPO_BPM, value)) : DEFAULT_TEMPO_BPM
  );

  const clampClipGain = (value: number) => Math.max(0, Math.min(200, value));

  const formatPanLabel = (pan: number) => {
    if (pan === 0) return 'C';
    return pan < 0 ? `L${Math.abs(pan)}` : `R${pan}`;
  };

  const clampVolumeDb = (value: number) => (
    Number.isFinite(value) ? Math.max(MIN_TRACK_VOLUME_DB, Math.min(MAX_TRACK_VOLUME_DB, value)) : DEFAULT_TRACK_VOLUME_DB
  );

  const trackVolumeDbToGain = (volumeDb: number) => (
    volumeDb <= MIN_TRACK_VOLUME_DB ? 0 : Math.pow(10, volumeDb / 20)
  );

  const formatVolumeDbLabel = (volumeDb: number) => {
    if (volumeDb <= MIN_TRACK_VOLUME_DB) return '-∞';
    if (Math.abs(volumeDb) < 0.05) return '0.0';
    return volumeDb > 0 ? `+${volumeDb.toFixed(1)}` : volumeDb.toFixed(1);
  };

  const clampPan = (value: number) => (
    Number.isFinite(value) ? Math.max(-100, Math.min(100, Math.round(value))) : 0
  );

  const clampSemitoneValue = (value: number) => (
    Number.isFinite(value) ? Math.max(-12, Math.min(12, Math.round(value))) : 0
  );

  const clampPlaybackRate = (value: number) => (
    Number.isFinite(value)
      ? Math.max(MIN_CLIP_PLAYBACK_RATE, Math.min(MAX_CLIP_PLAYBACK_RATE, Math.round(value * 100) / 100))
      : 1
  );

  const getTrackHeight = (trackId: string) => (
    Math.max(MIN_TRACK_HEIGHT, Math.min(MAX_TRACK_HEIGHT, trackHeights[trackId] ?? DEFAULT_TRACK_HEIGHT))
  );

  const getTrackIndexOffsetFromDelta = (sourceTrackId: string, deltaY: number) => {
    const sourceIndex = tracksRef.current.findIndex(track => track.id === sourceTrackId);
    if (sourceIndex < 0) return 0;
    if (deltaY === 0) return 0;

    let remaining = Math.abs(deltaY);
    let offset = 0;
    const direction = deltaY > 0 ? 1 : -1;
    let index = sourceIndex;

    while (remaining > getTrackHeight(tracksRef.current[index]?.id || sourceTrackId) / 2) {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= tracksRef.current.length) break;
      remaining -= getTrackHeight(tracksRef.current[index].id);
      offset += direction;
      index = nextIndex;
    }

    return offset;
  };

  const nudgeTransposeSemitones = (delta: number) => {
    if (!selectedClip || isPitchShifting) return;
    void handleTransposeValueChange(transposeSemitones + delta);
  };

  const isEditableKeyboardTarget = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return false;
    const tagName = target.tagName.toLowerCase();
    return (
      tagName === 'input' ||
      tagName === 'textarea' ||
      tagName === 'select' ||
      target.isContentEditable
    );
  };

  // Initialize Audio Context on demand
  const getAudioContext = (): AudioContext => {
    if (!audioCtxRef.current) {
      audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)();
    }
    if (audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  };

  const getProjectEndTime = (snapshotTracks: AudioTrack[] = tracksRef.current) => {
    let endTime = 10;
    snapshotTracks.forEach(track => {
      track.clips.forEach(clip => {
        endTime = Math.max(endTime, clip.startTime + clip.duration);
      });
    });
    return endTime;
  };

  const stopMetronomePlayback = () => {
    activeMetronomeSourcesRef.current.forEach(source => {
      try {
        source.stop();
      } catch {
        // The click has already finished.
      }
    });
    activeMetronomeSourcesRef.current = [];
  };

  const scheduleMetronome = (
    ctx: AudioContext,
    playheadTime: number,
    bpm: number = tempoBpm,
    signature: TimeSignature = timeSignature,
    audioStart = ctx.currentTime,
    projectEndTime = getProjectEndTime(),
    replace = true,
  ) => {
    if (replace) stopMetronomePlayback();

    const [rawBeatsPerBar, rawBeatUnit] = signature.split('/').map(Number);
    const scheduledBeatsPerBar = Number.isFinite(rawBeatsPerBar) ? rawBeatsPerBar : 4;
    const scheduledBeatUnit = Number.isFinite(rawBeatUnit) ? rawBeatUnit : 4;
    const scheduledBeatDuration = (60 / clampTempoBpm(bpm)) * (4 / scheduledBeatUnit);
    const firstBeatIndex = Math.max(0, Math.ceil((playheadTime - 0.001) / scheduledBeatDuration));

    for (
      let beatIndex = firstBeatIndex;
      beatIndex * scheduledBeatDuration < projectEndTime;
      beatIndex += 1
    ) {
      const beatTimelineTime = beatIndex * scheduledBeatDuration;
      const startAt = audioStart + Math.max(0, beatTimelineTime - playheadTime);
      const isDownbeat = beatIndex % scheduledBeatsPerBar === 0;
      const oscillator = ctx.createOscillator();
      const clickGain = ctx.createGain();

      oscillator.type = 'square';
      oscillator.frequency.setValueAtTime(isDownbeat ? 1320 : 880, startAt);
      clickGain.gain.setValueAtTime(isDownbeat ? 0.14 : 0.075, startAt);
      clickGain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.045);
      oscillator.connect(clickGain);
      clickGain.connect(ctx.destination);
      oscillator.start(startAt);
      oscillator.stop(startAt + 0.05);
      activeMetronomeSourcesRef.current.push(oscillator);
      oscillator.onended = () => {
        oscillator.disconnect(); clickGain.disconnect();
        activeMetronomeSourcesRef.current = activeMetronomeSourcesRef.current.filter(item => item !== oscillator);
      };
    }
  };

  const getLivePlayheadTime = () => {
    if (!isPlayingRef.current || !audioCtxRef.current) return currentTime;
    const time = playbackStartPlayheadRef.current + (
      audioCtxRef.current.currentTime - playbackStartTimeRef.current
    );
    return loopEnabledRef.current ? loopPlayhead(time, loopDurationRef.current) : time;
  };

  const rescheduleActiveMetronome = (bpm: number, signature: TimeSignature) => {
    if (!isMetronomeEnabled || !isPlayingRef.current) return;
    if (loopEnabledRef.current) {
      startPlaybackAt(getLivePlayheadTime(), { bpm, signature });
      return;
    }
    const ctx = getAudioContext();
    scheduleMetronome(ctx, getLivePlayheadTime(), bpm, signature);
  };

  const handleToggleMetronome = () => {
    const nextEnabled = !isMetronomeEnabled;
    setIsMetronomeEnabled(nextEnabled);
    if (!isPlayingRef.current) return;
    if (loopEnabledRef.current) {
      startPlaybackAt(getLivePlayheadTime(), { metronome: nextEnabled });
      return;
    }
    if (nextEnabled) {
      const ctx = getAudioContext();
      scheduleMetronome(ctx, getLivePlayheadTime());
    } else {
      stopMetronomePlayback();
    }
  };

  const handleTempoBpmChange = (value: number) => {
    const nextBpm = clampTempoBpm(value);
    setTempoBpm(nextBpm);
    rescheduleActiveMetronome(nextBpm, timeSignature);
  };

  const handleTimeSignatureChange = (signature: TimeSignature) => {
    setTimeSignature(signature);
    rescheduleActiveMetronome(tempoBpm, signature);
  };

  // Stop playback when component unmounts
  useEffect(() => {
    return () => {
      stopAllPlayback();
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, []);

  // Helper to apply linear fades in Web Audio context
  const applyFadeEnvelope = (
    clipGain: GainNode, 
    clip: AudioClip, 
    playheadTime: number, 
    ctx: BaseAudioContext,
    audioStart = ctx.currentTime,
  ) => {
    const clipStart = clip.startTime;
    const clipEnd = clip.startTime + clip.duration;
    const fadeIn = clip.fadeIn || 0;
    const fadeOut = clip.fadeOut || 0;
    const baseGain = clampClipGain(clip.gain ?? 100) / 100;

    // Helper to map absolute timeline time (s) to ctx.currentTime
    const getCtxTime = (timelineTime: number) => {
      return audioStart + Math.max(0, timelineTime - playheadTime);
    };

    // Ensure default initial state at ctx.currentTime uses event gain.
    clipGain.gain.setValueAtTime(baseGain, audioStart);

    // Apply Fade In
    if (fadeIn > 0) {
      const fadeInEnd = clipStart + fadeIn;
      if (clipStart >= playheadTime) {
        // Fade starts in the future relative to the playhead
        const startCtxTime = getCtxTime(clipStart);
        const endCtxTime = getCtxTime(fadeInEnd);
        
        clipGain.gain.setValueAtTime(0, startCtxTime);
        clipGain.gain.linearRampToValueAtTime(baseGain, endCtxTime);
      } else if (playheadTime < fadeInEnd) {
        // Currently starting in the middle of a fade-in
        const currentProgress = (playheadTime - clipStart) / fadeIn;
        const endCtxTime = getCtxTime(fadeInEnd);
        
        clipGain.gain.setValueAtTime(currentProgress * baseGain, audioStart);
        clipGain.gain.linearRampToValueAtTime(baseGain, endCtxTime);
      }
    }

    // Apply Fade Out
    if (fadeOut > 0) {
      const fadeOutStart = clipEnd - fadeOut;
      if (fadeOutStart >= playheadTime) {
        // Fade out starts in the future
        const startCtxTime = getCtxTime(fadeOutStart);
        const endCtxTime = getCtxTime(clipEnd);
        
        // Hold value at 1.0 until the fadeout begins
        clipGain.gain.setValueAtTime(baseGain, startCtxTime);
        clipGain.gain.linearRampToValueAtTime(0.0, endCtxTime);
      } else if (playheadTime < clipEnd) {
        // Currently starting in the middle of a fade-out
        const currentProgress = 1.0 - (playheadTime - fadeOutStart) / fadeOut;
        const endCtxTime = getCtxTime(clipEnd);
        
        clipGain.gain.setValueAtTime(Math.max(0, currentProgress) * baseGain, audioStart);
        clipGain.gain.linearRampToValueAtTime(0.0, endCtxTime);
      }
    }
  };

  // Sync playhead position during active playback using updatePlayheadPositionRef
  const updatePlayheadPositionRef = useRef<() => void>();
  updatePlayheadPositionRef.current = () => {
    if (!isPlayingRef.current || !audioCtxRef.current) return;
    
    const elapsed = audioCtxRef.current.currentTime - playbackStartTimeRef.current;
    const newTime = playbackStartPlayheadRef.current + elapsed;
    if (loopEnabledRef.current && loopDurationRef.current > 0) {
      setCurrentTime(loopPlayhead(newTime, loopDurationRef.current));
      animationFrameRef.current = requestAnimationFrame(() => updatePlayheadPositionRef.current?.());
      return;
    }
    
    // Find absolute maximum time of all clips to auto-stop or wrap
    let maxClipTime = 10; // default check
    tracksRef.current.forEach(t => {
      t.clips.forEach(c => {
        maxClipTime = Math.max(maxClipTime, c.startTime + c.duration);
      });
    });

    if (newTime >= maxClipTime) {
      stopAllPlayback();
      setCurrentTime(0);
      setIsPlaying(false);
      return;
    }

    setCurrentTime(newTime);
    animationFrameRef.current = requestAnimationFrame(() => updatePlayheadPositionRef.current?.());
  };

  // Stop playback and clean up source nodes
  const stopAllPlayback = () => {
    isPlayingRef.current = false;
    if (loopTimerRef.current !== null) {
      window.clearInterval(loopTimerRef.current); loopTimerRef.current = null;
    }
    stopMetronomePlayback();
    activeSourcesRef.current.forEach(item => {
      try {
        item.source.stop();
      } catch (e) {
        // already stopped
      }
    });
    activeSourcesRef.current = [];
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
  };

  const applyLiveMixControls = (nextTracks: AudioTrack[]) => {
    if (!isPlayingRef.current || !audioCtxRef.current) return;
    const ctx = audioCtxRef.current;
    const hasSolo = nextTracks.some(track => track.solo && !track.muted);

    activeSourcesRef.current.forEach(item => {
      const track = nextTracks.find(candidate => candidate.id === item.trackId);
      const clip = track?.clips.find(candidate => candidate.id === item.clipId);
      const shouldHearTrack = Boolean(track && !track.muted && (!hasSolo || track.solo));
      const trackGain = shouldHearTrack && track ? trackVolumeDbToGain(track.volume) : 0;
      const clipGain = clip && !clip.muted ? 1 : 0;
      const pan = track ? track.pan / 100 : 0;

      item.trackGainNode.gain.cancelScheduledValues(ctx.currentTime);
      item.trackGainNode.gain.setTargetAtTime(trackGain, ctx.currentTime, 0.01);
      item.trackPanNode.pan.cancelScheduledValues(ctx.currentTime);
      item.trackPanNode.pan.setTargetAtTime(pan, ctx.currentTime, 0.01);
      item.clipMuteGainNode.gain.cancelScheduledValues(ctx.currentTime);
      item.clipMuteGainNode.gain.setTargetAtTime(clipGain, ctx.currentTime, 0.005);
    });
  };

  // Play audio project
  const startPlaybackAt = (requestedTime: number, settings: { bpm?: number; signature?: TimeSignature; metronome?: boolean } = {}) => {
    const ctx = getAudioContext();
    stopAllPlayback();
    const snapshot = tracksRef.current;
    const actualEnd = Math.max(0, ...snapshot.flatMap(track => track.clips.map(clip => clip.startTime + clip.duration)));
    if (loopEnabledRef.current && actualEnd <= 0) { setIsPlaying(false); return; }
    loopDurationRef.current = actualEnd;
    const playhead = loopEnabledRef.current ? loopPlayhead(requestedTime, actualEnd) : requestedTime;
    const metronome = settings.metronome ?? isMetronomeEnabled;
    const bpm = settings.bpm ?? tempoBpm;
    const signature = settings.signature ?? timeSignature;

    // Track play state in refs for precise timing mapping
    playbackStartTimeRef.current = ctx.currentTime;
    playbackStartPlayheadRef.current = playhead;
    setCurrentTime(playhead);

    const schedulePass = (passPlayhead: number, audioStart: number) => {
    const passTracks = tracksRef.current;
    const hasSolo = passTracks.some(track => track.solo && !track.muted);
    passTracks.forEach(track => {
      // Skip muted tracks. If there are soloed tracks, skip non-soloed ones.
      if (track.muted) return;
      if (hasSolo && !track.solo) return;

      // Track Gain + Pan nodes for Cubase-style channel control
      const trackGain = ctx.createGain();
      const trackPan = ctx.createStereoPanner();
      trackGain.gain.value = trackVolumeDbToGain(track.volume);
      trackPan.pan.value = track.pan / 100;
      trackGain.connect(trackPan);
      trackPan.connect(ctx.destination);
      let remainingSources = 0;
      const releaseTrack = () => { trackGain.disconnect(); trackPan.disconnect(); };

      track.clips.forEach(clip => {
        if (clip.muted) return;
        const clipEnd = clip.startTime + clip.duration;
        
        // Schedule if the clip falls after or around current playhead
        if (clipEnd > passPlayhead) {
          const source = ctx.createBufferSource();
          source.buffer = clip.buffer;
          const playbackRate = clampPlaybackRate(clip.playbackRate ?? 1);
          source.playbackRate.setValueAtTime(playbackRate, audioStart);

          // Clip level gain node for fades + live mute gate.
          const clipGain = ctx.createGain();
          const clipMuteGain = ctx.createGain();
          applyFadeEnvelope(clipGain, clip, passPlayhead, ctx, audioStart);
          clipMuteGain.gain.value = clip.muted ? 0 : 1;

          source.connect(clipGain);
          clipGain.connect(clipMuteGain);
          clipMuteGain.connect(trackGain);

          // Calculate timing variables in seconds
          const { delay, offset, duration } = getClipPlaybackRegion(clip, passPlayhead);

          try {
            if (duration <= 0) { source.disconnect(); clipGain.disconnect(); clipMuteGain.disconnect(); return; }
            source.start(audioStart + delay, offset, duration);
            remainingSources++;
            source.onended = () => {
              source.disconnect(); clipGain.disconnect(); clipMuteGain.disconnect();
              activeSourcesRef.current = activeSourcesRef.current.filter(item => item.source !== source);
              if (--remainingSources === 0) releaseTrack();
            };
            activeSourcesRef.current.push({
              source,
              trackId: track.id,
              clipId: clip.id,
              trackGainNode: trackGain,
              trackPanNode: trackPan,
              clipMuteGainNode: clipMuteGain,
            });
          } catch (err) {
            source.disconnect(); clipGain.disconnect(); clipMuteGain.disconnect();
            console.error('Error starting source:', err);
          }
        }
      });
      if (remainingSources === 0) releaseTrack();
    });

    if (metronome) {
      scheduleMetronome(ctx, passPlayhead, bpm, signature, audioStart,
        loopEnabledRef.current ? actualEnd : getProjectEndTime(), false);
    }
    };

    schedulePass(playhead, playbackStartTimeRef.current);
    if (loopEnabledRef.current) {
      let nextStart = playbackStartTimeRef.current + actualEnd - playhead;
      const scheduleAhead = () => {
        nextStart = scheduleLoopPasses(ctx.currentTime, nextStart, actualEnd, schedulePass);
      };
      scheduleAhead();
      loopTimerRef.current = window.setInterval(scheduleAhead, 25);
    }

    setIsPlaying(true);
    isPlayingRef.current = true;
    animationFrameRef.current = requestAnimationFrame(() => updatePlayheadPositionRef.current?.());
  };

  const handlePlay = () => {
    if (isPlayingRef.current) handlePause();
    else startPlaybackAt(currentTime);
  };

  const handleToggleLoop = () => {
    const wasPlaying = isPlayingRef.current;
    const time = getLivePlayheadTime();
    const next = !loopEnabledRef.current;
    loopEnabledRef.current = next;
    setLoopEnabled(next);
    if (wasPlaying) startPlaybackAt(time);
  };

  // Pause playback
  const handlePause = () => {
    const time = getLivePlayheadTime();
    stopAllPlayback();
    setIsPlaying(false);
    setCurrentTime(time);
  };

  useEffect(() => {
    if (!active && isPlayingRef.current) handlePause();
  }, [active, isPlaying]);

  // Stop playback and rewind to start
  const handleStop = () => {
    stopAllPlayback();
    setIsPlaying(false);
    setCurrentTime(0);
  };

  // Jump playhead position on click ruler
  const handleRulerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left + e.currentTarget.scrollLeft;
    const time = snapTime(Math.max(0, clickX / ZOOM_PX_PER_SECOND));
    
    if (isPlayingRef.current) {
      startPlaybackAt(time);
    } else {
      setCurrentTime(time);
    }
  };

  // Add a new track with a predictable default name.
  const handleAddTrack = () => {
    const nextId = `track-${Date.now()}`;
    const usedNumbers = tracks
      .map(track => track.name.match(/^音频轨\s+(\d+)$/)?.[1])
      .filter(Boolean)
      .map(Number);
    const nextNum = usedNumbers.length > 0 ? Math.max(...usedNumbers) + 1 : tracks.length + 1;
    setTracks([
      ...tracks,
      { id: nextId, name: `音频轨 ${nextNum}`, volume: DEFAULT_TRACK_VOLUME_DB, pan: 0, muted: false, solo: false, clips: [] }
    ]);
  };

  const closeTrackContextMenu = () => setTrackContextMenu(null);

  const handleCopyTrack = (trackId: string | null) => {
    if (!trackId) return;
    const track = tracks.find(item => item.id === trackId);
    if (!track) return;
    setCopiedTrack({ ...track, clips: track.clips.map(clip => ({ ...clip })) });
    closeTrackContextMenu();
  };

  const handlePasteTrack = (afterTrackId: string | null) => {
    if (!copiedTrack) return;
    const pasteTimestamp = Date.now();
    const pastedTrack: AudioTrack = {
      ...copiedTrack,
      id: `track-${pasteTimestamp}-${Math.random().toString(36).slice(2, 7)}`,
      name: `${copiedTrack.name} 副本`,
      clips: copiedTrack.clips.map((clip, index) => ({
        ...clip,
        id: `clip-${pasteTimestamp}-${index}-${Math.random().toString(36).slice(2, 5)}`,
      })),
    };
    setTracks(previousTracks => {
      if (!afterTrackId) return [...previousTracks, pastedTrack];
      const targetIndex = previousTracks.findIndex(track => track.id === afterTrackId);
      if (targetIndex < 0) return [...previousTracks, pastedTrack];
      return [...previousTracks.slice(0, targetIndex + 1), pastedTrack, ...previousTracks.slice(targetIndex + 1)];
    });
    closeTrackContextMenu();
  };

  const handleTrackAreaContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const target = event.target instanceof HTMLElement ? event.target : null;
    const row = target?.closest<HTMLElement>('[data-workstation-track-row-id]');
    setTrackContextMenu({
      x: event.clientX,
      y: event.clientY,
      trackId: row?.dataset.workstationTrackRowId ?? null,
    });
  };

  // Delete a track
  const handleDeleteTrack = (trackId: string) => {
    const updated = tracks.filter(t => t.id !== trackId);
    setTracks(updated);
    if (selectedClip?.trackId === trackId) {
      setSelectedClip(null);
    }
    applyLiveMixControls(updated);
  };

  // Update track properties
  const updateTrackProp = (trackId: string, prop: keyof AudioTrack, value: any) => {
    const updated = tracks.map(t => {
      if (t.id === trackId) {
        return { ...t, [prop]: value };
      }
      return t;
    });
    setTracks(updated);

    if (['volume', 'pan', 'muted', 'solo'].includes(String(prop))) {
      applyLiveMixControls(updated);
    }
  };

  const splitClipAtTime = (trackId: string, clipId: string, splitTime: number) => {
    const track = tracks.find(t => t.id === trackId);
    if (!track) return;
    
    const clip = track.clips.find(c => c.id === clipId);
    if (!clip) return;

    // Check if playhead is within clip boundaries
    if (splitTime > clip.startTime && splitTime < clip.startTime + clip.duration) {
      const splitOffset = splitTime - clip.startTime; // offset inside clip
      const playbackRate = clampPlaybackRate(clip.playbackRate ?? 1);
      const bufferSplitOffset = splitOffset * playbackRate;
      
      try {
        const clip1Id = `clip-${Date.now()}-a`;
        const clip2Id = `clip-${Date.now()}-b`;

        const clip1: AudioClip = {
          ...clip,
          id: clip1Id,
          name: `${clip.name} (前)`,
          startTime: clip.startTime,
          duration: splitOffset,
          sourceOffset: clip.sourceOffset ?? 0,
          color: clip.color,
          fadeIn: clip.fadeIn ? Math.min(clip.fadeIn, splitOffset) : 0,
          fadeOut: 0,
          gain: clip.gain ?? 100,
          muted: clip.muted,
          playbackRate
        };

        const clip2: AudioClip = {
          ...clip,
          id: clip2Id,
          name: `${clip.name} (后)`,
          startTime: splitTime,
          duration: clip.duration - splitOffset,
          sourceOffset: (clip.sourceOffset ?? 0) + bufferSplitOffset,
          color: clip.color,
          fadeIn: 0,
          fadeOut: clip.fadeOut ? Math.min(clip.fadeOut, clip.duration - splitOffset) : 0,
          gain: clip.gain ?? 100,
          muted: clip.muted,
          playbackRate
        };

        const updatedTracks = tracks.map(t => {
          if (t.id === track.id) {
            // Remove old clip, insert two new ones
            const filteredClips = t.clips.filter(c => c.id !== clip.id);
            return {
              ...t,
              clips: [...filteredClips, clip1, clip2]
            };
          }
          return t;
        });

        setTracks(updatedTracks);
        setSelectedClip({ trackId: track.id, clipId: clip2Id });
      } catch (err) {
        console.error("Failed to split clip:", err);
      }
    }
  };

  // Split clip at current playhead position
  const handleSplitClip = () => {
    if (!selectedClip) return;
    splitClipAtTime(selectedClip.trackId, selectedClip.clipId, currentTime);
  };

  // Delete selected clip
  const handleDeleteClip = () => {
    if (!selectedClip) return;
    const updated = tracks.map(t => {
      if (t.id === selectedClip.trackId) {
        return {
          ...t,
          clips: t.clips.filter(c => c.id !== selectedClip.clipId)
        };
      }
      return t;
    });
    setTracks(updated);
    setSelectedClip(null);
    applyLiveMixControls(updated);
  };

  const updateSelectedClip = (updater: (clip: AudioClip) => AudioClip) => {
    if (!selectedClip) return;
    const updated = tracks.map(t => (
      t.id !== selectedClip.trackId
        ? t
        : {
            ...t,
            clips: t.clips.map(c => c.id === selectedClip.clipId ? updater(c) : c)
          }
    ));
    setTracks(updated);
    applyLiveMixControls(updated);
  };

  const handleClipPlaybackRateChange = (value: number) => {
    if (!selectedClip) return;
    const nextRate = clampPlaybackRate(value);
    setClipPlaybackRate(nextRate);
    updateSelectedClip(clip => {
      const nextDuration = clip.duration * clampPlaybackRate(clip.playbackRate ?? 1) / nextRate;
      return {
        ...clip,
        playbackRate: nextRate,
        duration: nextDuration,
        fadeIn: clampFade(clip.fadeIn || 0, nextDuration),
        fadeOut: clampFade(clip.fadeOut || 0, nextDuration),
      };
    });
    if (isPlayingRef.current && audioCtxRef.current) {
      activeSourcesRef.current
        .filter(item => item.trackId === selectedClip.trackId && item.clipId === selectedClip.clipId)
        .forEach(item => item.source.playbackRate.setTargetAtTime(nextRate, audioCtxRef.current!.currentTime, 0.01));
    }
  };

  const handleDuplicateClip = () => {
    if (!selectedClip) return;
    const track = tracks.find(t => t.id === selectedClip.trackId);
    const clip = track?.clips.find(c => c.id === selectedClip.clipId);
    if (!track || !clip) return;
    const duplicatedClip: AudioClip = {
      ...clip,
      id: `clip-${Date.now()}-copy`,
      name: `${clip.name} Copy`,
      startTime: snapTime(clip.startTime + clip.duration)
    };
    setTracks(tracks.map(t => (
      t.id === track.id ? { ...t, clips: [...t.clips, duplicatedClip] } : t
    )));
    setSelectedClip({ trackId: track.id, clipId: duplicatedClip.id });
  };

  const handleCopySelectedClip = () => {
    if (!selectedClip) return false;
    const track = tracks.find(t => t.id === selectedClip.trackId);
    const clip = track?.clips.find(c => c.id === selectedClip.clipId);
    if (!track || !clip) return false;

    setCopiedClip({
      sourceTrackId: track.id,
      clip: { ...clip }
    });
    return true;
  };

  const handlePasteCopiedClip = () => {
    if (!copiedClip || tracks.length === 0) return false;

    const selectedTrackExists = selectedClip
      ? tracks.some(track => track.id === selectedClip.trackId)
      : false;
    const sourceTrackExists = tracks.some(track => track.id === copiedClip.sourceTrackId);
    const targetTrackId = selectedTrackExists
      ? selectedClip!.trackId
      : sourceTrackExists
        ? copiedClip.sourceTrackId
        : tracks[0].id;

    const pastedClip: AudioClip = {
      ...copiedClip.clip,
      id: `clip-${Date.now()}-paste`,
      name: `${copiedClip.clip.name} Copy`,
      startTime: snapTime(currentTime)
    };

    setTracks(tracks.map(track => (
      track.id === targetTrackId
        ? { ...track, clips: [...track.clips, pastedClip] }
        : track
    )));
    setSelectedClip({ trackId: targetTrackId, clipId: pastedClip.id });

    return true;
  };

  const handleToggleSelectedClipMute = () => {
    updateSelectedClip(clip => ({ ...clip, muted: !clip.muted }));
  };

  useEffect(() => {
    if (!active) return;
    const handleKeyboardShortcuts = (event: KeyboardEvent) => {
      if (event.defaultPrevented || showExportSetup || isEditableKeyboardTarget(event.target)) return;

      if (event.code === 'Space' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        if (event.repeat) return;
        if (isPlayingRef.current) {
          handlePause();
        } else {
          handlePlay();
        }
        return;
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat) {
        const plainKey = event.key.toLowerCase();
        if (event.key === 'Delete' || event.key === 'Backspace') {
          if (selectedClipRef.current) {
            event.preventDefault();
            handleDeleteClip();
          }
          return;
        }
        if (plainKey === 's') {
          if (selectedClipRef.current) {
            event.preventDefault();
            handleSplitClip();
          }
          return;
        }
        if (plainKey === 'm') {
          if (selectedClipRef.current) {
            event.preventDefault();
            handleToggleSelectedClipMute();
          }
          return;
        }
        if (plainKey === '1') {
          event.preventDefault();
          setToolMode('select');
          return;
        }
        if (plainKey === '2') {
          event.preventDefault();
          setToolMode('split');
          return;
        }
        if (plainKey === '3') {
          event.preventDefault();
          setToolMode('erase');
          return;
        }
        if (plainKey === '4') {
          event.preventDefault();
          setToolMode('mute');
          return;
        }
      }

      const isCommandShortcut = event.ctrlKey || event.metaKey;
      if (!isCommandShortcut || event.altKey || event.repeat) return;

      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }

      if (key === 'y') {
        event.preventDefault();
        handleRedo();
        return;
      }

      if (key === 'c') {
        if (handleCopySelectedClip()) {
          event.preventDefault();
        }
        return;
      }

      if (key === 'x') {
        if (handleCopySelectedClip()) {
          event.preventDefault();
          handleDeleteClip();
        }
        return;
      }

      if (key === 'v') {
        if (handlePasteCopiedClip()) {
          event.preventDefault();
        }
        return;
      }

      if (key === 'd') {
        if (selectedClipRef.current) {
          event.preventDefault();
          handleDuplicateClip();
        }
      }
    };

    window.addEventListener('keydown', handleKeyboardShortcuts);
    return () => window.removeEventListener('keydown', handleKeyboardShortcuts);
  }, [active, showExportSetup, selectedClip, tracks, copiedClip, currentTime, isPlaying, historyVersion]);

  const createNormalizedBuffer = (buffer: AudioBuffer): AudioBuffer => {
    const ctx = getAudioContext();
    let peak = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < data.length; i++) {
        peak = Math.max(peak, Math.abs(data[i]));
      }
    }
    if (peak <= 0) return buffer;
    const gain = Math.min(8, 0.95 / peak);
    const nextBuffer = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const source = buffer.getChannelData(channel);
      const target = nextBuffer.getChannelData(channel);
      for (let i = 0; i < source.length; i++) {
        target[i] = Math.max(-1, Math.min(1, source[i] * gain));
      }
    }
    return nextBuffer;
  };

  const createReversedBuffer = (buffer: AudioBuffer): AudioBuffer => {
    const ctx = getAudioContext();
    const nextBuffer = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const source = buffer.getChannelData(channel);
      const target = nextBuffer.getChannelData(channel);
      for (let i = 0; i < source.length; i++) {
        target[i] = source[source.length - 1 - i];
      }
    }
    return nextBuffer;
  };

  const createTransposedBuffer = (
    buffer: AudioBuffer,
    semitones: number,
  ): AudioBuffer => {
    const ctx = getAudioContext();
    const pitchRatio = Math.pow(2, semitones / 12);
    const grainSize = Math.max(1024, Math.round(buffer.sampleRate * 0.08));
    const hopSize = Math.max(128, Math.floor(grainSize / 4));
    const nextBuffer = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);

    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const source = buffer.getChannelData(channel);
      const target = nextBuffer.getChannelData(channel);
      const weights = new Float32Array(buffer.length);
      const maxInputStart = Math.max(0, buffer.length - grainSize);

      for (let outputStart = 0; outputStart < buffer.length; outputStart += hopSize) {
        const inputStart = Math.min(maxInputStart, Math.max(0, Math.round(outputStart * pitchRatio)));

        for (let frame = 0; frame < grainSize; frame++) {
          const outputIndex = outputStart + frame;
          const inputIndex = inputStart + frame;
          if (outputIndex >= buffer.length || inputIndex >= buffer.length) break;

          const windowValue = 0.5 - 0.5 * Math.cos((2 * Math.PI * frame) / Math.max(1, grainSize - 1));
          target[outputIndex] += source[inputIndex] * windowValue;
          weights[outputIndex] += windowValue;
        }
      }

      for (let index = 0; index < buffer.length; index++) {
        target[index] = weights[index] > 0
          ? Math.max(-1, Math.min(1, target[index] / weights[index]))
          : 0;
      }
    }

    return nextBuffer;
  };

  const handleNormalizeSelectedClip = () => {
    updateSelectedClip(clip => {
      const normalizedBuffer = createNormalizedBuffer(clip.buffer);
      setTransposeSemitones(0);
      return {
        ...clip,
        buffer: normalizedBuffer,
        sourceBuffer: normalizedBuffer,
        transposeSemitones: 0,
        gain: 100,
        name: `${clip.name} · Norm`
      };
    });
  };

  const handleReverseSelectedClip = () => {
    updateSelectedClip(clip => {
      const reversedBuffer = createReversedBuffer(clip.buffer);
      setTransposeSemitones(0);
      return {
        ...clip,
        buffer: reversedBuffer,
        sourceBuffer: reversedBuffer,
        sourceOffset: Math.max(0, clip.buffer.duration - (clip.sourceOffset ?? 0) - clip.duration * clampPlaybackRate(clip.playbackRate ?? 1)),
        transposeSemitones: 0,
        name: `${clip.name} · Rev`
      };
    });
  };

  const handleTransposeValueChange = async (value: number) => {
    if (!selectedClip) return;
    const nextSemitones = clampSemitoneValue(value);
    const track = tracks.find(t => t.id === selectedClip.trackId);
    const clip = track?.clips.find(c => c.id === selectedClip.clipId);
    if (!track || !clip) return;

    setTransposeSemitones(nextSemitones);
    if ((clip.transposeSemitones ?? 0) === nextSemitones) return;

    const jobId = transposeJobIdRef.current + 1;
    transposeJobIdRef.current = jobId;
    setIsPitchShifting(true);

    try {
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (transposeJobIdRef.current !== jobId) return;
      const sourceBuffer = clip.sourceBuffer ?? clip.buffer;
      const transposedBuffer = nextSemitones === 0
        ? sourceBuffer
        : createTransposedBuffer(sourceBuffer, nextSemitones);
      if (transposeJobIdRef.current !== jobId) return;
      setTracks(prev => prev.map(t => (
        t.id !== track.id
          ? t
          : {
              ...t,
              clips: t.clips.map(c => (
                c.id === clip.id
                  ? {
                      ...c,
                      buffer: transposedBuffer,
                      sourceBuffer,
                      transposeSemitones: nextSemitones
                    }
                  : c
              ))
            }
      )));
    } catch (error) {
      console.error('Failed to transpose clip:', error);
      alert('移调处理失败，请换一个较短的片段或稍后再试。');
    } finally {
      if (transposeJobIdRef.current === jobId) {
        setIsPitchShifting(false);
      }
    }
  };

  const importAudioFiles = async (
    files: File[],
    placement?: { trackId?: string; startTime?: number; separateTracks?: boolean },
  ) => {
    const audioFiles = files.filter(file => (
      file.type.startsWith('audio/') || /\.(aac|aif|aiff|flac|m4a|mp3|ogg|opus|wav|webm)$/i.test(file.name)
    ));

    if (audioFiles.length === 0) {
      alert('请拖入音频文件，例如 WAV、MP3、AIFF、FLAC 或 M4A。');
      return;
    }

    setIsDecoding(true);
    const ctx = getAudioContext();
    const newClips: { file: File; buffer: AudioBuffer }[] = [];

    for (let i = 0; i < audioFiles.length; i++) {
      const file = audioFiles[i];
      try {
        const arrayBuffer = await file.arrayBuffer();
        const decodedBuffer = await ctx.decodeAudioData(arrayBuffer);
        const workstationBuffer = decodedBuffer.sampleRate === WORKSTATION_SAMPLE_RATE
          ? decodedBuffer
          : await resampleAudioBuffer(decodedBuffer, WORKSTATION_SAMPLE_RATE);
        newClips.push({ file, buffer: workstationBuffer });
      } catch (err) {
        console.error(`Error decoding file ${file.name}:`, err);
        alert(`无法加载 ${file.name}，文件损坏或格式不受系统支持。`);
      }
    }

    if (newClips.length > 0 && tracks.length > 0) {
      setExportFormat('wav');
      setExportSampleRate(WORKSTATION_SAMPLE_RATE);
      setExportBitDepth(WORKSTATION_BIT_DEPTH);
      const updatedTracks = tracks.map(track => ({ ...track, clips: [...track.clips] }));
      const baseStartTime = snapTime(placement?.startTime ?? currentTime);
      const createClip = (
        item: { file: File; buffer: AudioBuffer },
        index: number,
        trackIndex: number,
        startTime: number,
      ): AudioClip => ({
          id: `clip-${Date.now()}-${index}`,
          name: item.file.name.replace(/\.[^/.]+$/, ""), // remove extension
          startTime: parseFloat(startTime.toFixed(3)),
          duration: item.buffer.duration,
          buffer: item.buffer,
          sourceBuffer: item.buffer,
          sourceOffset: 0,
          color: CLIP_COLORS[trackIndex % CLIP_COLORS.length].bg,
          fadeIn: 0,
          fadeOut: 0,
          gain: 100,
          muted: false,
          transposeSemitones: 0,
          playbackRate: 1,
        });

      if (placement?.separateTracks) {
        const emptyTrackIndexes = updatedTracks
          .map((track, index) => track.clips.length === 0 ? index : -1)
          .filter(index => index >= 0);
        newClips.forEach((item, index) => {
          let trackIndex = emptyTrackIndexes[index];
          if (trackIndex === undefined) {
            trackIndex = updatedTracks.length;
            updatedTracks.push({
              id: `track-${Date.now()}-${index}`,
              name: `音频轨 ${trackIndex + 1}`,
              volume: DEFAULT_TRACK_VOLUME_DB,
              pan: 0,
              muted: false,
              solo: false,
              clips: [],
            });
          }
          const stemName = item.file.name
            .replace(/\.[^/.]+$/, '')
            .replace(/^\d+[_\s-]*/, '')
            .trim();
          const targetTrack = updatedTracks[trackIndex];
          if (targetTrack.clips.length === 0 && stemName) targetTrack.name = stemName;
          targetTrack.clips.push(createClip(item, index, trackIndex, baseStartTime));
        });
      } else {
        const targetTrack = updatedTracks.find(track => track.id === placement?.trackId) || updatedTracks[0];
        const targetTrackIndex = Math.max(0, updatedTracks.findIndex(track => track.id === targetTrack.id));
        let nextStartTime = baseStartTime;
        newClips.forEach((item, index) => {
          targetTrack.clips.push(createClip(item, index, targetTrackIndex, nextStartTime));
          nextStartTime += item.buffer.duration;
        });
      }

      setTracks(updatedTracks);
    }

    setIsDecoding(false);
  };

  const clearRecordingTimer = () => {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  };

  const stopRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    recorder.stop();
  };

  const startRecording = async (trackId: string) => {
    if (recordingTrackIdRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      window.alert('当前浏览器不支持麦克风录音，请使用最新版 Chrome 或 Edge。');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = typeof MediaRecorder.isTypeSupported === 'function'
        ? ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
          .find(type => MediaRecorder.isTypeSupported(type))
        : undefined;
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const startedAt = currentTime;

      mediaRecorderRef.current = recorder;
      recordingStreamRef.current = stream;
      recordingChunksRef.current = [];
      recordingTrackIdRef.current = trackId;
      recordingStartTimeRef.current = startedAt;
      recordingStartedAtRef.current = Date.now();
      setRecordingTrackId(trackId);
      setRecordingDuration(0);

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const activeTrackId = recordingTrackIdRef.current;
        const startTime = recordingStartTimeRef.current;
        const blobType = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(recordingChunksRef.current, { type: blobType });
        const extension = blobType.includes('ogg') ? 'ogg' : 'webm';

        clearRecordingTimer();
        recordingStreamRef.current?.getTracks().forEach(track => track.stop());
        recordingStreamRef.current = null;
        mediaRecorderRef.current = null;
        recordingTrackIdRef.current = null;
        setRecordingTrackId(null);
        setRecordingDuration(0);

        if (activeTrackId && blob.size > 0) {
          const recordedFile = new File([blob], `recording-${Date.now()}.${extension}`, { type: blobType });
          void importAudioFiles([recordedFile], {
            trackId: activeTrackId,
            startTime: snapTime(startTime),
          });
        }
      };

      recorder.start(250);
      recordingTimerRef.current = window.setInterval(() => {
        setRecordingDuration((Date.now() - recordingStartedAtRef.current) / 1000);
      }, 100);
    } catch (error) {
      console.error('Unable to access microphone:', error);
      recordingStreamRef.current?.getTracks().forEach(track => track.stop());
      recordingStreamRef.current = null;
      recordingTrackIdRef.current = null;
      mediaRecorderRef.current = null;
      setRecordingTrackId(null);
      window.alert('无法访问麦克风，请确认已授予浏览器麦克风权限。');
    }
  };

  useEffect(() => () => {
    clearRecordingTimer();
    recordingStreamRef.current?.getTracks().forEach(track => track.stop());
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Recorder may already be stopping during unmount.
      }
    }
  }, []);

  useEffect(() => {
    if (!pendingImport || consumedPendingImportRef.current === pendingImport.id) return;
    consumedPendingImportRef.current = pendingImport.id;
    void importAudioFiles(pendingImport.files, {
      startTime: pendingImport.separateTracks ? 0 : undefined,
      separateTracks: pendingImport.separateTracks,
    }).finally(() => {
      onPendingImportConsumed?.(pendingImport.id);
    });
  }, [pendingImport, onPendingImportConsumed]);

  // Handle local audio file selection/upload
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    await importAudioFiles(Array.from(files));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const hasAudioFilesInDrag = (event: React.DragEvent) => {
    const { items } = event.dataTransfer;
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (item.kind === 'file' && (item.type.startsWith('audio/') || item.type === '')) {
        return true;
      }
    }
    return false;
  };

  const getDropPlacement = (event: React.DragEvent): { trackId?: string; startTime?: number } => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const lane = target?.closest<HTMLElement>('[data-workstation-track-id]');
    if (!lane) return { trackId: tracks[0]?.id, startTime: currentTime };

    const rect = lane.getBoundingClientRect();
    const dropX = Math.max(0, event.clientX - rect.left);
    return {
      trackId: lane.dataset.workstationTrackId,
      startTime: snapTime(dropX / ZOOM_PX_PER_SECOND),
    };
  };

  const handleWorkstationDragEnter = (event: React.DragEvent) => {
    if (!hasAudioFilesInDrag(event)) return;
    event.preventDefault();
    fileDragDepthRef.current += 1;
    setIsFileDragActive(true);
  };

  const handleWorkstationDragOver = (event: React.DragEvent) => {
    if (!hasAudioFilesInDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleWorkstationDragLeave = (event: React.DragEvent) => {
    if (!hasAudioFilesInDrag(event)) return;
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) {
      setIsFileDragActive(false);
    }
  };

  const handleWorkstationDrop = async (event: React.DragEvent) => {
    const files: File[] = [];
    for (let index = 0; index < event.dataTransfer.files.length; index++) {
      files.push(event.dataTransfer.files[index]);
    }
    if (files.length === 0) return;

    event.preventDefault();
    fileDragDepthRef.current = 0;
    setIsFileDragActive(false);
    await importAudioFiles(files, getDropPlacement(event));
  };

  // Drag Clip Handler - mouse down
  const onClipMouseDown = (
    e: React.MouseEvent, 
    trackId: string, 
    clipId: string, 
    startTime: number
  ) => {
    e.stopPropagation();
    setSelectedClip({ trackId, clipId });

    if (toolMode === 'split') {
      const rect = e.currentTarget.getBoundingClientRect();
      const splitTime = snapTime(startTime + (e.clientX - rect.left) / ZOOM_PX_PER_SECOND);
      splitClipAtTime(trackId, clipId, splitTime);
      return;
    }

    if (toolMode === 'erase') {
      const updated = tracks.map(track => (
        track.id === trackId
          ? { ...track, clips: track.clips.filter(clip => clip.id !== clipId) }
          : track
      ));
      setTracks(updated);
      setSelectedClip(null);
      applyLiveMixControls(updated);
      return;
    }

    if (toolMode === 'mute') {
      const updated = tracks.map(track => (
        track.id === trackId
          ? {
              ...track,
              clips: track.clips.map(clip => (
                clip.id === clipId ? { ...clip, muted: !clip.muted } : clip
              ))
            }
          : track
      ));
      setTracks(updated);
      applyLiveMixControls(updated);
      return;
    }

    setDraggingClip({
      trackId,
      clipId,
      originalStartTime: startTime,
      startX: e.clientX,
      startY: e.clientY
    });
  };

  const onFadeHandleMouseDown = (
    e: React.MouseEvent,
    trackId: string,
    clipId: string,
    edge: 'in' | 'out'
  ) => {
    e.stopPropagation();
    e.preventDefault();
    const track = tracks.find(t => t.id === trackId);
    const clip = track?.clips.find(c => c.id === clipId);
    if (!clip) return;

    setSelectedClip({ trackId, clipId });
    beginHistoryTransaction();
    setFadeDrag({
      trackId,
      clipId,
      edge,
      startX: e.clientX,
      initialFade: edge === 'in' ? (clip.fadeIn || 0) : (clip.fadeOut || 0),
      clipDuration: clip.duration
    });
  };

  const onResizeHandleMouseDown = (
    e: React.MouseEvent,
    trackId: string,
    clipId: string,
    edge: ResizeEdge
  ) => {
    e.stopPropagation();
    e.preventDefault();
    const track = tracks.find(t => t.id === trackId);
    const clip = track?.clips.find(c => c.id === clipId);
    if (!clip) return;

    setSelectedClip({ trackId, clipId });
    beginHistoryTransaction();
    setResizeDrag({
      trackId,
      clipId,
      edge,
      startX: e.clientX,
      originalClip: clip,
    });
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!fadeDrag) return;

      const deltaTime = (e.clientX - fadeDrag.startX) / ZOOM_PX_PER_SECOND;
      const nextFade = fadeDrag.edge === 'in'
        ? clampFade(fadeDrag.initialFade + deltaTime, fadeDrag.clipDuration)
        : clampFade(fadeDrag.initialFade - deltaTime, fadeDrag.clipDuration);
      const roundedFade = parseFloat(nextFade.toFixed(2));

      setTracks(prev => prev.map(track => (
        track.id !== fadeDrag.trackId
          ? track
          : {
              ...track,
              clips: track.clips.map(clip => (
                clip.id === fadeDrag.clipId
                  ? {
                      ...clip,
                      ...(fadeDrag.edge === 'in'
                        ? { fadeIn: roundedFade }
                        : { fadeOut: roundedFade })
                    }
                  : clip
              ))
            }
      )));
    };

    const handleMouseUp = () => {
      endHistoryTransaction();
      setFadeDrag(null);
    };

    if (fadeDrag) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [fadeDrag, isPlaying, ZOOM_PX_PER_SECOND]);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!resizeDrag) return;

      const rawDelta = (e.clientX - resizeDrag.startX) / ZOOM_PX_PER_SECOND;
      const original = resizeDrag.originalClip;
      const originalEdge = original.startTime + (resizeDrag.edge === 'right' ? original.duration : 0);
      const resized = resizeAudioClip(original, resizeDrag.edge, snapTime(originalEdge + rawDelta));

      setTracks(prev => prev.map(track => (
        track.id !== resizeDrag.trackId
          ? track
          : {
              ...track,
              clips: track.clips.map(clip => (
                clip.id === resizeDrag.clipId
                  ? {
                      ...clip,
                      startTime: resized.startTime,
                      duration: resized.duration,
                      sourceOffset: resized.sourceOffset,
                      fadeIn: clampFade(original.fadeIn || 0, resized.duration),
                      fadeOut: clampFade(original.fadeOut || 0, resized.duration)
                    }
                  : clip
              ))
            }
      )));
    };

    const handleMouseUp = () => {
      endHistoryTransaction();
      setResizeDrag(null);
    };

    if (resizeDrag) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [resizeDrag, snapEnabled, activeSnapStep, ZOOM_PX_PER_SECOND]);

  // Mouse move and drag implementation
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!draggingClip) return;
      
      const dx = e.clientX - draggingClip.startX;
      const deltaTime = dx / ZOOM_PX_PER_SECOND;
      let newTime = Math.max(0, draggingClip.originalStartTime + deltaTime);
      
      newTime = snapTime(newTime);

      // Vertical track index search based on relative page coordinates
      const dy = e.clientY - draggingClip.startY;
      const trackIndexOffset = getTrackIndexOffsetFromDelta(draggingClip.trackId, dy);
      
      const currentTrackIndex = tracks.findIndex(t => t.id === draggingClip.trackId);
      let targetTrackIndex = currentTrackIndex + trackIndexOffset;
      targetTrackIndex = Math.max(0, Math.min(tracks.length - 1, targetTrackIndex));
      const targetTrack = tracks[targetTrackIndex];

      setDragOverInfo({
        trackId: targetTrack.id,
        targetStartTime: parseFloat(newTime.toFixed(2))
      });
    };

    const handleMouseUp = () => {
      if (draggingClip && dragOverInfo) {
        // Find moving clip
        const sourceTrack = tracks.find(t => t.id === draggingClip.trackId);
        const movingClip = sourceTrack?.clips.find(c => c.id === draggingClip.clipId);

        if (movingClip) {
          // Perform state transformation
          const finalTracks = tracks.map(t => {
            if (t.id === draggingClip.trackId) {
              // filter out clip if it moves to another track
              if (draggingClip.trackId !== dragOverInfo.trackId) {
                return { ...t, clips: t.clips.filter(c => c.id !== draggingClip.clipId) };
              } else {
                // update startTime inside same track
                return {
                  ...t,
                  clips: t.clips.map(c => c.id === draggingClip.clipId ? { ...c, startTime: dragOverInfo.targetStartTime } : c)
                };
              }
            }
            if (t.id === dragOverInfo.trackId && draggingClip.trackId !== dragOverInfo.trackId) {
              // append to new track with updated start time
              const updatedClip = { ...movingClip, startTime: dragOverInfo.targetStartTime };
              return { ...t, clips: [...t.clips, updatedClip] };
            }
            return t;
          });

          setTracks(finalTracks);
          setSelectedClip({ trackId: dragOverInfo.trackId, clipId: draggingClip.clipId });
        }
      }
      setDraggingClip(null);
      setDragOverInfo(null);
    };

    if (draggingClip) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [draggingClip, dragOverInfo, tracks, isPlaying, ZOOM_PX_PER_SECOND]);

  // Mixed multitrack export down to offline context
  const handleExportMix = async () => {
    // 1. Calculate end timeline
    let maxDuration = 5;
    tracks.forEach(track => {
      track.clips.forEach(clip => {
        maxDuration = Math.max(maxDuration, clip.startTime + clip.duration);
      });
    });

    setIsExporting(true);
    setExportProgress(10);
    setShowExportSetup(false);

    const targetSampleRate = exportSampleRate;
    const OfflineContext = window.OfflineAudioContext || (window as any).webkitOfflineAudioContext;
    if (!OfflineContext) {
      alert("当前浏览器不支持离线渲染合成音频。");
      setIsExporting(false);
      setShowExportSetup(false);
      return;
    }

    // 2. Setup offline renderer context
    const totalFrames = Math.ceil(maxDuration * targetSampleRate);
    const offlineCtx = new OfflineContext(2, totalFrames, targetSampleRate);

    // Apply tracks
    setExportProgress(30);
    const hasSolo = tracks.some(t => t.solo && !t.muted);

    tracks.forEach(track => {
      if (track.muted) return;
      if (hasSolo && !track.solo) return;

      const trackGain = offlineCtx.createGain();
      const trackPan = offlineCtx.createStereoPanner();
      trackGain.gain.value = trackVolumeDbToGain(track.volume);
      trackPan.pan.value = track.pan / 100;
      trackGain.connect(trackPan);
      trackPan.connect(offlineCtx.destination);

      track.clips.forEach(clip => {
        if (clip.muted) return;
        const source = offlineCtx.createBufferSource();
        source.buffer = clip.buffer;
        source.playbackRate.setValueAtTime(
          clampPlaybackRate(clip.playbackRate ?? 1),
          clip.startTime,
        );

        // Clip-level gain node for fades during offline mixing export
        const clipGain = offlineCtx.createGain();
        applyFadeEnvelope(clipGain, clip, 0, offlineCtx); // playhead starts at 0 for offline render

        source.connect(clipGain);
        clipGain.connect(trackGain);

        const region = getClipPlaybackRegion(clip);
        if (region.duration > 0) source.start(region.delay, region.offset, region.duration);
      });
    });

    setExportProgress(60);

    try {
      const renderedBuffer = await offlineCtx.startRendering();
      setExportProgress(90);

      const finalBlob = exportFormat === 'mp3'
        ? encodeMp3(renderedBuffer, exportBitrate)
        : encodeWav(renderedBuffer, exportBitDepth);
      setExportProgress(100);

      const downloadUrl = URL.createObjectURL(finalBlob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      const exportLabel = exportFormat === 'mp3'
        ? `${exportSampleRate}_${exportBitrate}kbps`
        : `${exportSampleRate}_${exportBitDepth}bit`;
      link.download = `DAW_混音输出_${exportLabel}_${new Date().toISOString().slice(0, 10)}.${exportFormat}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      // Clean up export status
      setTimeout(() => {
        setIsExporting(false);
        setExportProgress(0);
      }, 1000);
    } catch (err) {
      console.error(err);
      alert("音频渲染混流失败，请重试。");
      setIsExporting(false);
      setShowExportSetup(false);
    }
  };

  // Format second to nice stopwatch text
  const formatTimeStr = (sec: number): string => {
    const mins = Math.floor(sec / 60);
    const secs = Math.floor(sec % 60);
    const cents = Math.floor((sec % 1) * 100);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${cents.toString().padStart(2, '0')}`;
  };

  const formatBarsBeatsStr = (sec: number): string => {
    const totalBeats = Math.max(0, sec) / beatDurationSeconds;
    const wholeBeats = Math.floor(totalBeats);
    const bar = Math.floor(wholeBeats / beatsPerBar) + 1;
    const beat = (wholeBeats % beatsPerBar) + 1;
    const subBeat = Math.round((totalBeats - wholeBeats) * 100);
    return `${bar}.${beat}.${subBeat.toString().padStart(2, '0')}`;
  };

  const formatTimelinePosition = (sec: number): string => (
    rulerMode === 'bars' ? formatBarsBeatsStr(sec) : `${sec.toFixed(2)}s`
  );

  const formatTimelineDuration = (sec: number): string => (
    rulerMode === 'bars' ? `${(sec / barDurationSeconds).toFixed(2)}bar` : `${sec.toFixed(1)}s`
  );

  // Generate ruler grid markings
  const rulerTicks: Array<{ id: string; time: number; label: string; major: boolean }> = [];
  const visibleStart = Math.max(0, (timelineViewport.left - trackHeaderWidth - 100) / ZOOM_PX_PER_SECOND);
  const visibleEnd = Math.min(TIMELINE_MAX_SECONDS, (timelineViewport.left + timelineViewport.width + 100) / ZOOM_PX_PER_SECOND);
  if (rulerMode === 'bars') {
    const totalBeats = Math.ceil(visibleEnd / beatDurationSeconds);
    for (let beatIndex = Math.floor(visibleStart / beatDurationSeconds); beatIndex <= totalBeats; beatIndex += 1) {
      const major = beatIndex % beatsPerBar === 0;
      const barNumber = Math.floor(beatIndex / beatsPerBar) + 1;
      rulerTicks.push({
        id: `bar-${beatIndex}`,
        time: beatIndex * beatDurationSeconds,
        label: major ? String(barNumber) : '',
        major,
      });
    }
  } else {
    const majorStep = timelineTickStep(ZOOM_PX_PER_SECOND);
    const minorStep = majorStep / 5;
    for (let index = Math.floor(visibleStart / minorStep); index <= Math.ceil(visibleEnd / minorStep); index++) {
      const time = Number((index * minorStep).toFixed(6));
      rulerTicks.push({
        id: `time-${index}`,
        time,
        label: index % 5 === 0 ? `${time}s` : '',
        major: index % 5 === 0,
      });
    }
  }

  // Count total clips loaded
  const totalClipsCount = tracks.reduce((sum, t) => sum + t.clips.length, 0);
  const workstationCursor = TOOL_CURSOR_BY_MODE[toolMode];

  return (
    <div
      id="audio-workstation"
      onDragEnter={handleWorkstationDragEnter}
      onDragOver={handleWorkstationDragOver}
      onDragLeave={handleWorkstationDragLeave}
      onDrop={handleWorkstationDrop}
      className={`overflow-hidden rounded-xl border bg-[#0d0e0c] text-zinc-200 shadow-[0_20px_60px_rgba(0,0,0,0.32)] transition-colors ${
        isWorkstationExpanded ? 'fixed inset-4 z-[9997] flex flex-col' : 'relative min-h-full w-full'
      } ${
        isFileDragActive ? 'border-emerald-400 ring-2 ring-emerald-400/40' : 'border-white/[0.08]'
      }`}
    >
      {isFileDragActive && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-emerald-950/35 backdrop-blur-[1px]">
          <div className="flex items-center gap-3 rounded-xl border border-emerald-400/50 bg-slate-950/90 px-5 py-3 text-sm font-black text-emerald-200 shadow-2xl shadow-emerald-950/40">
            <Upload className="h-5 w-5" />
            <span>松开鼠标导入音频到工作站</span>
          </div>
        </div>
      )}

      {/* Application chrome */}
      <div className="border-b border-white/[0.07] bg-[#151614]">
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.05] text-emerald-400 ring-1 ring-inset ring-white/[0.07]">
              <Layers className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-black tracking-tight text-zinc-100">DAW</h2>
                <button
                  type="button"
                  aria-label="重置时间线缩放"
                  title="波形上滚轮缩放；点击恢复 100%"
                  onClick={() => changeTimelineZoom(DEFAULT_TIMELINE_ZOOM, trackHeaderWidth)}
                  className="rounded border border-white/10 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 hover:text-emerald-300"
                >
                  {Math.round(ZOOM_PX_PER_SECOND / DEFAULT_TIMELINE_ZOOM * 100)}%
                </button>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={isDecoding}
              className="flex h-8 items-center gap-2 rounded-full border border-emerald-400/80 bg-emerald-400 px-3 text-xs font-bold text-[#0b120d] shadow-sm transition-all hover:bg-emerald-300 disabled:border-white/[0.06] disabled:bg-white/[0.05] disabled:text-zinc-600 cursor-pointer"
            >
              {isDecoding ? (
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-full border-2 border-slate-400 border-t-transparent animate-spin" />
                  <span>解码中...</span>
                </span>
              ) : (
                <>
                  <Upload className="h-4 w-4" />
                  <span>导入</span>
                </>
              )}
            </button>
            <button
              onClick={() => setShowExportSetup(true)}
              disabled={totalClipsCount === 0 || isExporting}
              className="flex h-8 items-center gap-2 rounded-full border border-white/[0.09] bg-white/[0.045] px-3 text-xs font-bold text-zinc-200 shadow-sm transition-all hover:border-emerald-500/60 hover:bg-white/[0.07] hover:text-emerald-300 disabled:border-white/[0.05] disabled:bg-transparent disabled:text-zinc-700 disabled:cursor-not-allowed cursor-pointer"
            >
              {isExporting ? (
                <span className="flex items-center gap-2">
                  <span className="h-3.5 w-3.5 rounded-full border-2 border-emerald-500 border-t-transparent animate-spin" />
                  <span>混音 {exportProgress}%</span>
                </span>
              ) : (
                <>
                  <Download className="h-4 w-4" />
                  <span>导出</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => setIsWorkstationExpanded(prev => !prev)}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/[0.09] bg-white/[0.045] text-zinc-400 shadow-sm transition-all hover:border-emerald-500/60 hover:bg-white/[0.07] hover:text-emerald-300 cursor-pointer"
              title={isWorkstationExpanded ? '退出放大视图 Esc' : '放大 DAW 视图'}
              aria-label={isWorkstationExpanded ? '退出放大视图' : '放大 DAW 视图'}
            >
              {isWorkstationExpanded ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Main DAW Viewport */}
      <div className={`bg-[#0d0e0c] overflow-hidden text-zinc-200 ${isWorkstationExpanded ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
        
        {/* Top Control Panel Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] bg-[#10110f] px-3 py-2">
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileUpload}
            multiple
            accept="audio/*"
            className="hidden"
          />
          
          {/* Playback Controls */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <button
              onClick={handlePlay}
              className={`h-9 w-9 rounded-full cursor-pointer transition-all flex items-center justify-center border ${
                isPlaying 
                  ? 'border-amber-300/80 bg-amber-400 hover:bg-amber-300 text-[#15110a]'
                  : 'border-emerald-300/80 bg-emerald-400 hover:bg-emerald-300 text-[#0b120d]'
              }`}
              title={isPlaying ? "暂停" : "播放"}
              aria-label={isPlaying ? '暂停' : '播放'}
            >
              {isPlaying ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current ml-0.5" />}
            </button>
            
            <button
              onClick={handleStop}
              className="flex h-9 w-9 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-zinc-400 transition-all hover:bg-white/[0.09] hover:text-zinc-100 cursor-pointer"
              title="重置到起点"
              aria-label="停止并回到起点"
            >
              <Square className="w-5 h-5 fill-current" />
            </button>

            <button type="button" onClick={handleToggleLoop} aria-label="LOOP 循环播放" aria-pressed={loopEnabled}
              title={loopEnabled ? '关闭循环播放' : '循环播放：时间线起点至最后一个音频片段结束'}
              className={`flex h-9 items-center justify-center gap-1 rounded-full border px-3 text-[10px] font-bold transition-all ${loopEnabled
                ? 'border-emerald-300/80 bg-emerald-400 text-[#0b120d] hover:bg-emerald-300'
                : 'border-white/[0.08] bg-white/[0.05] text-zinc-400 hover:bg-white/[0.09] hover:text-zinc-100'}`}>
              <Repeat className="h-4 w-4" />LOOP
            </button>

            {/* Time Indicator */}
            <div className="min-w-32 rounded-full border border-white/[0.08] bg-[#080907] px-4 py-1.5 text-center font-mono text-sm font-black tracking-widest text-emerald-300 shadow-inner">
              {formatTimeStr(currentTime)}
            </div>

            <div className="ml-2 flex items-center rounded-full border border-white/[0.07] bg-[#0b0c0a] p-1">
              {([
                { id: 'select', label: '选择', icon: MousePointer2 },
                { id: 'split', label: '剪刀', icon: Scissors },
                { id: 'erase', label: '橡皮', icon: Eraser },
                { id: 'mute', label: '静音事件', icon: VolumeX },
              ] as const).map(tool => {
                const ToolIcon = tool.icon;
                return (
                  <button
                    key={tool.id}
                    type="button"
                    onClick={() => setToolMode(tool.id)}
                    title={`${tool.label} (${tool.id === 'select' ? '1' : tool.id === 'split' ? '2 / S' : tool.id === 'erase' ? '3' : '4 / M'})`}
                    className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
                      toolMode === tool.id
                        ? 'bg-emerald-400 text-[#0b120d]'
                        : 'text-zinc-500 hover:bg-white/[0.07] hover:text-zinc-200'
                    }`}
                  >
                    <ToolIcon className="h-3.5 w-3.5" />
                  </button>
                );
              })}
            </div>

            <div className="flex h-8 items-center gap-1 rounded-full border border-white/[0.07] bg-[#0b0c0a] px-2">
              <span className="text-[9px] font-black leading-none text-violet-300">移调</span>
              <div
                className={`flex h-6 items-center overflow-hidden rounded-full border ${
                  selectedClip && !isPitchShifting
                    ? 'border-violet-400/30 bg-white/[0.04]'
                    : 'border-white/[0.06] bg-white/[0.025] opacity-55'
                }`}
                onWheel={(e) => {
                  if (!selectedClip || isPitchShifting) return;
                  e.preventDefault();
                  nudgeTransposeSemitones(e.deltaY < 0 ? 1 : -1);
                }}
                title="鼠标滚轮或键盘上下键调整半音"
              >
                <input
                  type="number"
                  min="-12"
                  max="12"
                  step="1"
                  value={transposeSemitones}
                  disabled={!selectedClip || isPitchShifting}
                  onChange={(e) => void handleTransposeValueChange(parseInt(e.target.value, 10))}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      nudgeTransposeSemitones(1);
                    }
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      nudgeTransposeSemitones(-1);
                    }
                  }}
                  aria-label="移调半音数"
                  className="h-full w-8 border-0 bg-transparent px-0 text-center font-mono text-[11px] font-black text-violet-100 outline-none disabled:text-slate-500"
                />
              </div>
              <span className="font-mono text-[9px] font-bold text-violet-300">st</span>
            </div>

            <div
              className={`flex h-8 items-center gap-1 rounded-full border px-2 ${
                selectedClip
                  ? 'border-cyan-400/30 bg-[#0b0c0a]'
                  : 'border-white/[0.06] bg-[#0b0c0a] opacity-55'
              }`}
              title="改变选中片段的播放速度与时间线长度（0.50x - 2.00x）"
            >
              <Gauge className="h-3.5 w-3.5 text-cyan-300" />
              <span className="text-[9px] font-black leading-none text-cyan-300">拉伸</span>
              <input
                type="number"
                min={MIN_CLIP_PLAYBACK_RATE}
                max={MAX_CLIP_PLAYBACK_RATE}
                step="0.05"
                value={Number(clipPlaybackRate.toFixed(2))}
                disabled={!selectedClip}
                onChange={(e) => {
                  const value = parseFloat(e.target.value);
                  if (Number.isFinite(value)) handleClipPlaybackRateChange(value);
                }}
                aria-label="片段拉伸速度"
                className="h-6 w-11 border-0 bg-transparent px-0 text-center font-mono text-[11px] font-black text-cyan-100 outline-none disabled:text-slate-500"
              />
              <span className="font-mono text-[9px] font-bold text-cyan-300">x</span>
            </div>

            <div className="flex h-8 items-center gap-1 rounded-full border border-white/[0.07] bg-[#0b0c0a] px-2" title="工程速度 BPM，默认 120">
              <Music className="h-3.5 w-3.5 text-amber-300" />
              <input
                type="number"
                min={MIN_TEMPO_BPM}
                max={MAX_TEMPO_BPM}
                step="1"
                value={tempoBpm}
                onChange={(e) => handleTempoBpmChange(parseFloat(e.target.value))}
                aria-label="工程速度 BPM"
                className="h-6 w-11 border-0 bg-transparent text-center font-mono text-[11px] font-black text-amber-100 outline-none"
              />
              <span className="text-[9px] font-black text-amber-300">BPM</span>
            </div>

            <button
              type="button"
              onClick={handleToggleMetronome}
              className={`flex h-8 shrink-0 items-center gap-1 rounded-full border px-3 text-[9px] font-black shadow-sm transition-all cursor-pointer ${
                isMetronomeEnabled
                  ? 'border-amber-300 bg-amber-400 text-slate-950 shadow-amber-950/30'
                  : 'border-white/[0.07] bg-[#0b0c0a] text-zinc-500 hover:border-amber-500/50 hover:text-amber-300'
              }`}
              title={isMetronomeEnabled ? '节拍器已开启，播放时按当前 BPM 发声' : '开启节拍器'}
              aria-label={isMetronomeEnabled ? '关闭节拍器' : '开启节拍器'}
              aria-pressed={isMetronomeEnabled}
            >
              <Timer className="h-3.5 w-3.5" />
              <span>节拍</span>
            </button>

            <label
              className="relative flex h-8 items-center rounded-full border border-white/[0.07] bg-[#0b0c0a]"
              title={`工程拍号：当前 ${timeSignature}`}
            >
              <span className="sr-only">工程拍号</span>
              <select
                value={timeSignature}
                onChange={(e) => handleTimeSignatureChange(e.target.value as TimeSignature)}
                aria-label="工程拍号"
                className="h-full cursor-pointer appearance-none border-0 bg-transparent py-0 pl-2.5 pr-6 font-mono text-[11px] font-black text-zinc-100 outline-none hover:text-emerald-200 focus:text-emerald-200"
              >
                {TIME_SIGNATURE_OPTIONS.map(signature => (
                  <option key={signature} value={signature}>{signature}</option>
                ))}
              </select>
              <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[9px] text-zinc-500">▾</span>
            </label>

            <button
              type="button"
              onClick={() => setSnapEnabled(prev => !prev)}
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border shadow-sm transition-all cursor-pointer ${
                snapEnabled
                  ? 'border-sky-400 bg-sky-500 text-slate-950 shadow-sky-950/30'
                  : 'border-white/[0.07] bg-[#0b0c0a] text-zinc-500 hover:border-white/[0.15] hover:text-zinc-300'
              }`}
              title={snapEnabled ? '网格吸附已开启' : '网格吸附已关闭'}
              aria-label={snapEnabled ? '关闭网格吸附' : '开启网格吸附'}
              aria-pressed={snapEnabled}
            >
              <Magnet className="h-3.5 w-3.5" />
            </button>

          </div>
        </div>

        {/* Scrollable Tracks Area */}
        <div
          ref={timelineScrollRef}
          aria-label="音频时间线，滚轮缩放"
          className={`relative flex flex-col overflow-x-auto select-none bg-[#0a0b09] ${
            isWorkstationExpanded ? 'min-h-0 flex-1' : 'min-h-[320px]'
          }`}
          style={{ cursor: workstationCursor }}
        >
          
          {/* Absolute Playhead indicator */}
          <div 
            className="absolute top-8 bottom-0 z-30 w-px bg-emerald-300/90 pointer-events-none transition-transform duration-75"
            style={{ 
              left: `${trackHeaderWidth + currentTime * ZOOM_PX_PER_SECOND}px`,
              boxShadow: '0 0 10px rgba(110, 231, 183, 0.4)'
            }}
          />

          {/* Time ruler (Ruler clicks) */}
          <div className="flex h-8 shrink-0 border-b border-white/[0.07] bg-[#151613]">
            {/* Header placeholder spacer */}
            <div
              className="flex h-full shrink-0 items-center justify-between gap-2 bg-[#151613] px-3"
              style={{ width: `${trackHeaderWidth}px` }}
            >
              <span className="text-[10px] font-bold uppercase tracking-widest font-mono text-zinc-500">
                {rulerMode === 'bars' ? `${timeSignature} · bars` : 'timeline'}
              </span>
              <label className="relative flex items-center">
                <span className="sr-only">时间尺显示模式</span>
                <select
                  value={rulerMode}
                  onChange={(e) => setRulerMode(e.target.value as RulerMode)}
                  title={rulerMode === 'time' ? '时间线：按秒显示和吸附' : `小节线：按 ${timeSignature} 小节与拍显示和吸附`}
                  aria-label="选择时间尺显示模式"
                  className="h-6 cursor-pointer appearance-none rounded-md border border-white/[0.09] bg-[#0b0c0a] py-0 pl-2 pr-6 text-[10px] font-black text-zinc-300 outline-none transition-colors hover:border-emerald-500/60 focus:border-emerald-400 focus:ring-1 focus:ring-emerald-400/20"
                >
                  <option value="time">时间</option>
                  <option value="bars">小节</option>
                </select>
                <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[9px] text-zinc-500">▾</span>
              </label>
            </div>

            {/* Scale markings container */}
            <div 
              onClick={handleRulerClick}
              data-workstation-timeline
              className="relative h-full shrink-0 cursor-ew-resize bg-[#10110f]"
              style={{ width: `${TIMELINE_CONTENT_WIDTH}px` }}
            >
              {rulerTicks.map((tick) => (
                <div 
                  key={tick.id}
                  className={`absolute bottom-0 flex h-full flex-col items-center justify-end font-mono text-[10px] ${
                    tick.major ? 'text-zinc-400' : 'text-zinc-600'
                  }`}
                  style={{ 
                    left: `${tick.time * ZOOM_PX_PER_SECOND}px`, 
                    transform: 'translateX(-50%)',
                    height: '100%'
                  }}
                >
                  {tick.label && <span className="mb-1">{tick.label}</span>}
                  <div className={`${tick.major ? 'h-2 bg-emerald-400/55' : 'h-1 bg-white/15'} w-px`} />
                </div>
              ))}
            </div>
          </div>

          {/* Tracks Lanes */}
          {tracks.length === 0 ? (
            <div
              className="flex flex-1 flex-col items-center justify-center bg-[#0d0e0c] p-12 text-zinc-500"
              onContextMenu={handleTrackAreaContextMenu}
            >
              <Radio className="w-8 h-8 text-zinc-600 mb-2 animate-pulse" />
              <p className="text-xs">无可用音频轨道，请点击“添加音轨”或直接导入音频文件。</p>
            </div>
          ) : (
            <div
              className="flex flex-1 flex-col divide-y divide-white/[0.08] bg-[#0d0e0c]"
              onContextMenu={handleTrackAreaContextMenu}
            >
              {tracks.map((track, trackIndex) => {
                const isDragOverTrack = dragOverInfo?.trackId === track.id;
                const trackHeight = getTrackHeight(track.id);
                const showTrackName = trackHeight >= 72;
                const showTrackPan = trackHeight >= 88;
                const panKnobRotation = (track.pan / 100) * 135;
                const trackAccentClass = TRACK_ACCENT_CLASSES[trackIndex % TRACK_ACCENT_CLASSES.length];

                return (
                  <div 
                    key={track.id}
                    data-workstation-track-row-id={track.id}
                    className="flex shrink-0 relative duration-100 transition-colors"
                    style={{ height: `${trackHeight}px` }}
                  >
                    {/* Cubase-inspired Track Controller Header */}
                    <div
                      className="relative z-10 shrink-0 bg-[#17181b] shadow-[4px_0_16px_rgba(0,0,0,0.2)]"
                      style={{ width: `${trackHeaderWidth}px` }}
                    >
                      <span className={`absolute inset-y-0 left-0 z-20 w-0.5 ${trackAccentClass}`} aria-hidden="true" />
                      <button
                        type="button"
                        aria-label="左右调整轨道控制区宽度"
                        title="左右拖拽调整轨道控制区宽度"
                        onMouseDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setTrackHeaderResizeDrag({ startX: event.clientX, initialWidth: trackHeaderWidth });
                        }}
                        className="absolute right-[-4px] top-0 z-30 h-full w-2 cursor-col-resize bg-transparent"
                      />
                      <div className="flex h-full">
                        <div className="flex w-7 shrink-0 flex-col items-center justify-between border-r border-white/[0.06] bg-[#131417] py-2">
                          <span className="font-mono text-[9px] font-bold text-zinc-500">{trackIndex + 1}</span>
                          <ChevronUp className="h-3 w-3 text-zinc-600" />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col justify-center gap-2 p-2 pl-2.5">
                          {showTrackName && (
                            <div className="flex min-w-0 items-center gap-1">
                              <ChevronUp className="h-3 w-3 shrink-0 text-zinc-500" aria-hidden="true" />
                              <input
                                type="text"
                                value={track.name}
                                onChange={(e) => updateTrackProp(track.id, 'name', e.target.value)}
                                className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-[11px] font-bold text-zinc-100 outline-none hover:border-white/[0.1] hover:bg-white/[0.04] focus:border-emerald-500/70 focus:bg-black/30"
                              />
                              <button
                                type="button"
                                onClick={() => updateTrackProp(track.id, 'muted', !track.muted)}
                                title={track.muted ? '取消静音' : '静音轨道'}
                                aria-label={track.muted ? '取消静音轨道' : '静音轨道'}
                                aria-pressed={track.muted}
                                className={`rounded p-0.5 transition-all cursor-pointer ${track.muted ? 'bg-rose-500/15 text-rose-300' : 'text-zinc-500 hover:bg-white/[0.08] hover:text-zinc-200'}`}
                              >
                                {track.muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                              </button>
                              <button
                                type="button"
                                onClick={() => updateTrackProp(track.id, 'solo', !track.solo)}
                                title={track.solo ? '取消独奏' : '独奏轨道'}
                                aria-label={track.solo ? '取消独奏轨道' : '独奏轨道'}
                                aria-pressed={track.solo}
                                className={`h-4 min-w-4 rounded-full px-1 text-[9px] font-black transition-all cursor-pointer ${track.solo ? 'bg-amber-300 text-[#17120a]' : 'text-zinc-500 hover:bg-white/[0.08] hover:text-zinc-200'}`}
                              >
                                S
                              </button>
                              <span
                                title="录音轨道"
                                aria-label="录音轨道"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  if (recordingTrackId === track.id) {
                                    stopRecording();
                                  } else if (!recordingTrackId) {
                                    void startRecording(track.id);
                                  }
                                }}
                                role="button"
                                tabIndex={recordingTrackId && recordingTrackId !== track.id ? -1 : 0}
                                className={`flex h-4 min-w-4 items-center justify-center rounded-full text-[9px] font-black transition-colors ${
                                  recordingTrackId === track.id
                                    ? 'cursor-pointer bg-rose-400 text-rose-950 shadow-[0_0_0_3px_rgba(251,113,133,0.15)]'
                                    : recordingTrackId
                                      ? 'cursor-not-allowed bg-zinc-700 text-zinc-500'
                                      : 'cursor-pointer bg-zinc-500 text-[#17181b] hover:bg-emerald-300'
                                }`}
                              >
                                R
                              </span>
                            </div>
                          )}

                          <div className="flex items-center gap-2">
                            <input
                              type="range"
                              min={MIN_TRACK_VOLUME_DB}
                              max={MAX_TRACK_VOLUME_DB}
                              step="0.1"
                              value={track.volume}
                              onChange={(e) => updateTrackProp(track.id, 'volume', clampVolumeDb(parseFloat(e.target.value)))}
                              className="min-w-0 flex-1 h-1.5 rounded-full bg-[#292a2e] accent-emerald-400 cursor-pointer"
                              title={`音量 ${formatVolumeDbLabel(track.volume)} dB`}
                              aria-label={`音量 ${formatVolumeDbLabel(track.volume)} dB`}
                            />
                            <span className="min-w-7 rounded bg-[#242529] px-1 py-0.5 text-right font-mono text-[9px] text-zinc-400">
                              {formatVolumeDbLabel(track.volume)}
                            </span>
                            {showTrackPan && (
                              <button
                                type="button"
                                aria-label={`声像 ${formatPanLabel(track.pan)}`}
                                title={`声像 ${formatPanLabel(track.pan)} · 左右拖动或滚轮调整`}
                                onMouseDown={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  setPanKnobDrag({ trackId: track.id, startX: event.clientX, initialPan: track.pan });
                                }}
                                onWheel={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  updateTrackProp(track.id, 'pan', clampPan(track.pan + (event.deltaY > 0 ? -5 : 5)));
                                }}
                                className="relative h-5 w-5 shrink-0 cursor-ew-resize rounded-full border border-white/[0.12] bg-[#242529] shadow-inner transition-all hover:border-white/30 hover:bg-[#2b2c30]"
                              >
                                <span className="absolute left-1/2 top-0.5 h-1 w-px -translate-x-1/2 rounded-full bg-white/30" />
                                <span className="absolute left-1 top-1/2 h-px w-1 -translate-y-1/2 rounded-full bg-white/15" />
                                <span className="absolute right-1 top-1/2 h-px w-1 -translate-y-1/2 rounded-full bg-white/15" />
                                <span
                                  className="absolute left-1/2 top-1/2 h-2 w-0.5 origin-[50%_8px] rounded-full bg-zinc-200/80 shadow-[0_0_5px_rgba(255,255,255,0.2)]"
                                  style={{ transform: `translate(-50%, -100%) rotate(${panKnobRotation}deg)` }}
                                />
                                <span className="absolute left-1/2 top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-zinc-400" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-label="上下调整轨道高度"
                        title="上下拖拽调整当前音轨高度"
                        onMouseDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setTrackHeightResizeDrag({ trackId: track.id, startY: event.clientY, initialHeight: trackHeight });
                        }}
                        className="absolute bottom-[-4px] left-0 right-0 z-30 h-2 cursor-row-resize bg-transparent transition-colors hover:bg-emerald-400/25"
                      />
                    </div>

                    {/* Track Wave Lane content */}
                    <div 
                      data-workstation-track-id={track.id}
                      data-workstation-timeline
                      className={`relative shrink-0 bg-[#0c0d0b] duration-200 overflow-hidden ${
                        isDragOverTrack ? 'bg-white/[0.06] border-y border-emerald-500/20' : ''
                      }`}
                      style={{ width: `${TIMELINE_CONTENT_WIDTH}px`, cursor: workstationCursor }}
                    >
                      <button
                        type="button"
                        aria-label="上下调整轨道高度"
                        title="上下拖拽调整当前音轨高度"
                        onMouseDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setTrackHeightResizeDrag({ trackId: track.id, startY: event.clientY, initialHeight: trackHeight });
                        }}
                        className="absolute bottom-[-4px] left-0 right-0 z-30 h-2 cursor-row-resize bg-transparent transition-colors hover:bg-emerald-400/20"
                      />
                      {/* Grid background ticks lines */}
                      <div className="absolute inset-0 pointer-events-none flex">
                        {rulerTicks.map(tick => (
                          <div 
                            key={tick.id}
                            className={`absolute top-0 bottom-0 w-px border-l ${
                              tick.major ? 'border-emerald-400/[0.13]' : 'border-white/[0.045]'
                            }`}
                            style={{ left: `${tick.time * ZOOM_PX_PER_SECOND}px` }}
                          />
                        ))}
                      </div>

                      {/* Display loaded Audio Clips in this track */}
                      {track.clips.map((clip) => {
                        const isSelected = selectedClip?.trackId === track.id && selectedClip?.clipId === clip.id;
                        const isThisClipDragging = draggingClip?.trackId === track.id && draggingClip?.clipId === clip.id;
                        
                        // Calculate real-time coordinates
                        let startPos = clip.startTime * ZOOM_PX_PER_SECOND;
                        if (isThisClipDragging && dragOverInfo && dragOverInfo.trackId === track.id) {
                          startPos = dragOverInfo.targetStartTime * ZOOM_PX_PER_SECOND;
                        }

                        const widthPos = clip.duration * ZOOM_PX_PER_SECOND;
                        const waveformRate = clampPlaybackRate(clip.playbackRate ?? 1);
                        const waveform = getSourceWaveform(clip.buffer, ZOOM_PX_PER_SECOND / waveformRate);
                        const fadeInPx = clampFade(clip.fadeIn || 0, clip.duration) * ZOOM_PX_PER_SECOND;
                        const fadeOutPx = clampFade(clip.fadeOut || 0, clip.duration) * ZOOM_PX_PER_SECOND;
                        const envelopeStartX = Math.min(widthPos / 2, fadeInPx);
                        const envelopeEndX = Math.max(widthPos / 2, widthPos - fadeOutPx);

                        return (
                          <div
                            key={clip.id}
                            onMouseDown={(e) => onClipMouseDown(e, track.id, clip.id, clip.startTime)}
                            className={`absolute top-1.5 bottom-1.5 rounded-md border px-3 py-1.5 flex flex-col justify-between transition-shadow overflow-hidden group select-none ${
                              clip.color
                            } ${
                              isSelected ? 'ring-2 ring-emerald-500 shadow-md border-transparent' : 'shadow-sm'
                            } ${
                              isThisClipDragging ? 'opacity-40 scale-[0.98]' : ''
                            }`}
                            style={{ 
                              left: `${startPos}px`, 
                              width: `${widthPos}px`,
                              minWidth: '24px',
                              cursor: toolMode === 'select' ? (isThisClipDragging ? 'grabbing' : 'grab') : workstationCursor
                            }}
                          >
                            {/* Waveform graphic inside clip block */}
                            <svg
                              aria-label="音频波形"
                              viewBox={`0 0 ${waveform.width} 100`}
                              preserveAspectRatio="none" 
                              className="absolute top-0 h-full max-w-none opacity-60 pointer-events-none"
                              style={{
                                width: `${clip.buffer.duration * ZOOM_PX_PER_SECOND / waveformRate}px`,
                                left: `${-(clip.sourceOffset ?? 0) / waveformRate * ZOOM_PX_PER_SECOND}px`,
                              }}
                            >
                              <path 
                                d={waveform.path}
                                stroke="currentColor"
                                strokeWidth="1"
                                strokeLinecap="round"
                              />
                            </svg>

                            {/* Cubase-style event fade triangles + envelope line */}
                            <svg
                              className="pointer-events-none absolute inset-0 h-full w-full"
                              viewBox={`0 0 ${Math.max(1, widthPos)} 64`}
                              preserveAspectRatio="none"
                            >
                              {fadeInPx > 0 && (
                                <polygon
                                  points={`0,64 ${envelopeStartX},12 0,12`}
                                  fill="rgba(15,23,42,0.22)"
                                  stroke="rgba(15,23,42,0.28)"
                                  strokeWidth="1"
                                />
                              )}
                              {fadeOutPx > 0 && (
                                <polygon
                                  points={`${envelopeEndX},12 ${widthPos},12 ${widthPos},64`}
                                  fill="rgba(15,23,42,0.22)"
                                  stroke="rgba(15,23,42,0.28)"
                                  strokeWidth="1"
                                />
                              )}
                              {(fadeInPx > 0 || fadeOutPx > 0) && (
                                <path
                                  d={`M 0 58 L ${envelopeStartX} 12 L ${envelopeEndX} 12 L ${widthPos} 58`}
                                  fill="none"
                                  stroke="rgba(15,23,42,0.72)"
                                  strokeWidth="2"
                                  strokeLinecap="round"
                                />
                              )}
                            </svg>

                            <button
                              type="button"
                              onMouseDown={(e) => onFadeHandleMouseDown(e, track.id, clip.id, 'in')}
                              className={`absolute left-0 top-0 z-20 h-4 w-4 cursor-ew-resize border-l border-t border-white/70 bg-white/80 opacity-80 shadow-sm transition-opacity hover:opacity-100 group-hover:opacity-100 ${
                                fadeDrag?.clipId === clip.id && fadeDrag.edge === 'in' ? 'opacity-100 ring-2 ring-emerald-500' : ''
                              }`}
                              style={{ clipPath: 'polygon(0 0, 100% 0, 0 100%)' }}
                              title={`拖动设置淡入：${(clip.fadeIn || 0).toFixed(2)}s`}
                              aria-label="拖动设置淡入"
                            />

                            <button
                              type="button"
                              onMouseDown={(e) => onFadeHandleMouseDown(e, track.id, clip.id, 'out')}
                              className={`absolute right-0 top-0 z-20 h-4 w-4 cursor-ew-resize border-r border-t border-white/70 bg-white/80 opacity-80 shadow-sm transition-opacity hover:opacity-100 group-hover:opacity-100 ${
                                fadeDrag?.clipId === clip.id && fadeDrag.edge === 'out' ? 'opacity-100 ring-2 ring-rose-500' : ''
                              }`}
                              style={{ clipPath: 'polygon(0 0, 100% 0, 100% 100%)' }}
                              title={`拖动设置淡出：${(clip.fadeOut || 0).toFixed(2)}s`}
                              aria-label="拖动设置淡出"
                            />

                            <button
                              type="button"
                              onMouseDown={(e) => onResizeHandleMouseDown(e, track.id, clip.id, 'left')}
                              className={`absolute left-0 top-4 bottom-0 z-20 w-2 cursor-ew-resize bg-slate-950/0 transition-colors hover:bg-slate-950/25 ${
                                resizeDrag?.clipId === clip.id && resizeDrag.edge === 'left' ? 'bg-sky-500/40' : ''
                              }`}
                              title="拖动裁剪左边缘，向外拖动可恢复原音频"
                              aria-label="裁剪事件左边缘"
                            />

                            <button
                              type="button"
                              onMouseDown={(e) => onResizeHandleMouseDown(e, track.id, clip.id, 'right')}
                              className={`absolute right-0 top-4 bottom-0 z-20 w-2 cursor-ew-resize bg-slate-950/0 transition-colors hover:bg-slate-950/25 ${
                                resizeDrag?.clipId === clip.id && resizeDrag.edge === 'right' ? 'bg-sky-500/40' : ''
                              }`}
                              title="拖动裁剪右边缘，向外拖动可恢复原音频"
                              aria-label="裁剪事件右边缘"
                            />

                            {(fadeInPx > 0 || fadeOutPx > 0) && (
                              <div className="pointer-events-none absolute bottom-1 left-2 z-10 rounded bg-black/25 px-1 font-mono text-[8px] text-white/70">
                                FI {(clip.fadeIn || 0).toFixed(1)} / FO {(clip.fadeOut || 0).toFixed(1)}
                              </div>
                            )}

                            {clip.muted && (
                              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-slate-950/45">
                                <span className="rounded bg-black/45 px-2 py-0.5 text-[10px] font-black uppercase tracking-wider text-yellow-200">
                                  Muted
                                </span>
                              </div>
                            )}

                            {/* Clip Title and Info */}
                            <div className="relative z-10 flex items-center justify-between gap-1">
                              <span className="truncate pr-1 text-[10px] font-bold leading-tight text-white/90">
                                {clip.name}
                              </span>
                              <span className="flex shrink-0 items-center gap-1">
                                {Math.abs((clip.playbackRate ?? 1) - 1) > 0.001 && (
                                  <span className="rounded bg-black/20 px-1 font-mono text-[8px] font-black text-white/75">
                                    {(clip.playbackRate ?? 1).toFixed(2)}x
                                  </span>
                                )}
                                <span className="rounded bg-black/20 px-1 font-mono text-[9px] font-medium text-white/75">
                                  {formatTimelineDuration(clip.duration)}
                                </span>
                              </span>
                            </div>

                            {/* Position hint */}
                            <div className="relative z-10 font-mono text-[8px] text-white/60">
                              起: {formatTimelinePosition(clip.startTime)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              <div className="flex h-12 shrink-0 bg-[#0a0b09]">
                <div
                  className="shrink-0 bg-[#151613] px-3 py-2"
                  style={{ width: `${trackHeaderWidth}px` }}
                >
                  <button
                    type="button"
                    onClick={handleAddTrack}
                    className="flex h-full w-full items-center justify-center gap-2 rounded border border-dashed border-white/[0.1] bg-[#0d0e0c] text-[11px] font-bold text-zinc-500 transition-colors hover:border-emerald-500/50 hover:bg-emerald-500/[0.04] hover:text-emerald-300 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>添加音轨</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleAddTrack}
                  className="flex shrink-0 items-center justify-center border-y border-dashed border-white/[0.06] bg-[#0c0d0b] text-[11px] font-bold text-zinc-700 transition-colors hover:border-emerald-500/25 hover:bg-emerald-500/[0.035] hover:text-emerald-300 cursor-pointer"
                  style={{ width: `${TIMELINE_CONTENT_WIDTH}px` }}
                >
                  + Add Audio Track
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {trackContextMenu && (
        <div
          data-workstation-context-menu
          className="fixed z-[10000] w-48 overflow-hidden rounded-lg border border-white/[0.12] bg-[#17181b] p-1.5 text-zinc-200 shadow-2xl shadow-black/50"
          style={{
            left: `${Math.max(8, Math.min(trackContextMenu.x, (typeof window !== 'undefined' ? window.innerWidth - 200 : trackContextMenu.x)))}px`,
            top: `${Math.max(8, Math.min(trackContextMenu.y, (typeof window !== 'undefined' ? window.innerHeight - 220 : trackContextMenu.y)))}px`,
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div className="px-2 pb-1.5 pt-1 text-[10px] font-bold uppercase tracking-[0.14em] text-zinc-500">
            轨道操作
          </div>
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-semibold transition-colors hover:bg-emerald-400/10 hover:text-emerald-200"
            onClick={() => {
              handleAddTrack();
              closeTrackContextMenu();
            }}
          >
            <Plus className="h-3.5 w-3.5 text-emerald-300" />
            <span>新建轨道</span>
          </button>
          <button
            type="button"
            disabled={!trackContextMenu.trackId}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-semibold transition-colors hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
            onClick={() => handleCopyTrack(trackContextMenu.trackId)}
          >
            <Copy className="h-3.5 w-3.5 text-zinc-400" />
            <span>复制轨道</span>
          </button>
          <button
            type="button"
            disabled={!copiedTrack}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-semibold transition-colors hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
            onClick={() => handlePasteTrack(trackContextMenu.trackId)}
          >
            <ClipboardPaste className="h-3.5 w-3.5 text-cyan-300" />
            <span>粘贴轨道</span>
          </button>
          <div className="my-1 border-t border-white/[0.08]" />
          <button
            type="button"
            disabled={!trackContextMenu.trackId}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-semibold text-rose-300 transition-colors hover:bg-rose-400/10 hover:text-rose-200 disabled:cursor-not-allowed disabled:opacity-35"
            onClick={() => {
              if (trackContextMenu.trackId) handleDeleteTrack(trackContextMenu.trackId);
              closeTrackContextMenu();
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>删除轨道</span>
          </button>
        </div>
      )}

      {showExportSetup && (
        <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md overflow-hidden rounded-xl border border-slate-700 bg-[#171c23] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <div>
                <h3 className="text-sm font-black text-slate-100">导出音频</h3>
                <p className="mt-0.5 text-[10px] text-slate-500">选择格式和渲染参数后开始离线导出</p>
              </div>
              <button
                type="button"
                onClick={() => setShowExportSetup(false)}
                className="rounded border border-slate-700 px-2 py-1 text-xs font-bold text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                关闭
              </button>
            </div>

            <div className="space-y-3 p-4">
              <label className="block">
                <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">格式</span>
                <select
                  value={exportFormat}
                  onChange={(e) => setExportFormat(e.target.value as WorkstationExportFormat)}
                  disabled={isExporting}
                  className="w-full rounded-lg border border-slate-700 bg-[#10151c] px-3 py-2 text-sm font-bold text-slate-200 outline-none focus:border-emerald-500 disabled:opacity-50"
                >
                  <option value="wav">WAV</option>
                  <option value="mp3">MP3</option>
                </select>
              </label>

              <label className="block">
                <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">采样率</span>
                <select
                  value={exportSampleRate}
                  onChange={(e) => setExportSampleRate(Number(e.target.value))}
                  disabled={isExporting}
                  className="w-full rounded-lg border border-slate-700 bg-[#10151c] px-3 py-2 text-sm font-bold text-slate-200 outline-none focus:border-emerald-500 disabled:opacity-50"
                >
                  <option value={44100}>44.1 kHz</option>
                  <option value={48000}>48 kHz</option>
                  <option value={96000}>96 kHz</option>
                </select>
              </label>

              {exportFormat === 'mp3' ? (
                <label className="block">
                  <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">比特率</span>
                  <select
                    value={exportBitrate}
                    onChange={(e) => setExportBitrate(Number(e.target.value))}
                    disabled={isExporting}
                    className="w-full rounded-lg border border-slate-700 bg-[#10151c] px-3 py-2 text-sm font-bold text-slate-200 outline-none focus:border-emerald-500 disabled:opacity-50"
                  >
                    <option value={128}>128 kbps</option>
                    <option value={192}>192 kbps</option>
                    <option value={256}>256 kbps</option>
                    <option value={320}>320 kbps</option>
                  </select>
                </label>
              ) : (
                <label className="block">
                  <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500">位深</span>
                  <select
                    value={exportBitDepth}
                    onChange={(e) => setExportBitDepth(Number(e.target.value) as WorkstationBitDepth)}
                    disabled={isExporting}
                    className="w-full rounded-lg border border-slate-700 bg-[#10151c] px-3 py-2 text-sm font-bold text-slate-200 outline-none focus:border-emerald-500 disabled:opacity-50"
                  >
                    <option value={16}>16 bit</option>
                    <option value={24}>24 bit</option>
                    <option value={32}>32 bit</option>
                  </select>
                </label>
              )}

              <div className="rounded-lg border border-slate-800 bg-[#10151c] p-3 font-mono text-[10px] text-slate-500">
                当前：{exportFormat.toUpperCase()} · {exportSampleRate}Hz · {exportFormat === 'mp3' ? `${exportBitrate}kbps` : `${exportBitDepth}bit`}
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-800 px-4 py-3">
              <button
                type="button"
                onClick={() => setShowExportSetup(false)}
                disabled={isExporting}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-bold text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  void handleExportMix();
                  setShowExportSetup(false);
                }}
                disabled={totalClipsCount === 0 || isExporting}
                className="rounded-lg border border-emerald-400 bg-emerald-500 px-4 py-2 text-xs font-black text-slate-950 hover:bg-emerald-400 disabled:border-slate-800 disabled:bg-slate-800 disabled:text-slate-500"
              >
                开始导出
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
