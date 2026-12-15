export type HostedVideo = { blob: Blob; extension: string; hasAudio: boolean };
export type VideoReadEvidence = { frameTimes: number[]; audioStarts: number[] };
type Gateway = { apiKey: string; baseUrl: string; model: string };
export type VideoReference = { id: string };
export type FallbackFrame = { mimeType: string; data: string; label: string; soundtrack?: import('./listeningParts').SoundWindow[] };
export type ResolvedVideo = HostedVideo & { fallback: (signal: AbortSignal) => Promise<FallbackFrame[]> };
type Resolver = (reference: VideoReference) => Promise<ResolvedVideo>;
let resolveVideo: Resolver | undefined;
export function setVideoResolver(resolver?: Resolver) { resolveVideo = resolver; }
export const VIDEO_REFERENCE = 'video/reference';
export const unsupportedVideo = () => Object.assign(new Error('当前网关不支持原生视频读取。'), { code: 'VIDEO_UNSUPPORTED' });

// Resolve only opaque, user-scoped upload IDs. No client-supplied paths or provider IDs.
export async function getVideo(reference: VideoReference) {
  if (!resolveVideo) throw new Error('原始视频读取服务未配置。');
  return resolveVideo(reference);
}

// Avoid resending large videos to a gateway that has no Files API. Re-probe after five minutes.
const unavailableUntil = new Map<string, number>();
export async function withUploadedVideo<T>(gateway: Gateway, video: HostedVideo, signal: AbortSignal,
  run: (id: string) => Promise<T>): Promise<T> {
  const headers = { Authorization: `Bearer ${gateway.apiKey}` };
  const url = `${gateway.baseUrl}/files`;
  signal.throwIfAborted();
  if ((unavailableUntil.get(url) ?? 0) > Date.now()) throw unsupportedVideo();
  const form = new FormData();
  form.append('purpose', 'user_data');
  form.append('expires_after[anchor]', 'created_at');
  form.append('expires_after[seconds]', '3600');
  form.append('file', video.blob, `source.${video.extension}`);
  const response = await fetch(url, { method: 'POST', headers, body: form, signal, redirect: 'error' });
  const file = await response.json().catch(() => null);
  if ([404, 405, 501].includes(response.status)) unavailableUntil.set(url, Date.now() + 300_000);
  if ([404, 405, 413, 415, 501].includes(response.status) ||
    (response.status === 400 && /unsupported|not supported|invalid file format/i.test(file?.error?.message))) throw unsupportedVideo();
  if (!response.ok || typeof file?.id !== 'string' || !/^file-[\w-]+$/.test(file.id)) {
    throw Object.assign(new Error(`原生视频上传失败（Files HTTP ${response.status}）。`), { status: [401, 403, 429].includes(response.status) ? response.status : 502 });
  }
  try {
    signal.throwIfAborted();
    return await run(file.id);
  } finally {
    const removed = await fetch(`${url}/${file.id}`, { method: 'DELETE', headers, redirect: 'error',
      signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!removed?.ok && removed?.status !== 404) console.warn('[native-video] provider cleanup unconfirmed');
  }
}

export function verifyVideoRead(items: any[], hasAudio: boolean, fileId: string, single: boolean): VideoReadEvidence {
  const ids = new Set(items.filter(item => item.type === 'video_read_call' && item.status === 'completed'
    && (item.file_id === fileId || (single && !item.file_id)) && item.execution === 'server' && item.call_id).map(item => item.call_id));
  const frameTimes: number[] = [], audioStarts: number[] = [];
  for (const item of items) {
    if (item.type !== 'video_read_call_output' || !ids.has(item.call_id) || item.status !== 'completed') continue;
    const output = item.output;
    if (Array.isArray(output?.frames)) for (const frame of output.frames) {
      if (Number.isFinite(frame?.timestamp_seconds) && frame.timestamp_seconds >= 0) frameTimes.push(frame.timestamp_seconds);
    }
    const start = output?.audio?.start_seconds;
    if (Number.isFinite(start) && start >= 0) audioStarts.push(start);
  }
  if (!frameTimes.length || (hasAudio && !audioStarts.length)) {
    throw Object.assign(new Error(`无法确认模型读取了视频${!frameTimes.length ? '画面' : '原声'}，未自动重复计费。`), { status: 502 });
  }
  return { frameTimes, audioStarts };
}
