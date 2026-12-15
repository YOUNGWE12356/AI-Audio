import type { AudioDesignResult } from './aiService';

export const AUDIO_DESIGN_MODEL_TIMEOUT_MS = 90_000;
export const AUDIO_DESIGN_JOB_TIMEOUT_MS = 90_000;
export const AUDIO_DESIGN_RETENTION_MS = 60 * 60_000;
export const AUDIO_DESIGN_JOBS_ENDPOINT = '/api/ai/audio-design/jobs';

export interface AudioDesignJob {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  message: string;
  createdAt: number;
  result?: AudioDesignResult;
  error?: string;
}

/** Full-video overview fallback. Fast action and subtitle jobs have dedicated sampling plans. */
export function overviewFrameCount(duration: number) {
  return Math.min(96, Math.max(32, Math.ceil(duration * 2)));
}
