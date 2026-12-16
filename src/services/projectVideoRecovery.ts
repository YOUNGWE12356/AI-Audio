import { createClientTaskId } from '../utils/clientId';

export const MAX_PROJECT_VIDEO_BYTES = 100 * 1024 * 1024;

async function videoSourceTransaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('ai-audio-project-video-sources-v1', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('sources');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction('sources', mode);
      const request = operation(transaction.objectStore('sources'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

function sourceKey(owner: string, sourceId: string) {
  return JSON.stringify([owner, sourceId]);
}

export async function saveProjectVideoSource(owner: string, sourceId: string, file: File) {
  await videoSourceTransaction('readwrite', store => store.put(file, sourceKey(owner, sourceId)));
}

export async function forgetProjectVideoSource(owner: string, sourceId: string) {
  await videoSourceTransaction('readwrite', store => store.delete(sourceKey(owner, sourceId)));
}

export async function readProjectVideoSource(owner: string, sourceId: string): Promise<File | undefined> {
  const file = await videoSourceTransaction('readonly', store => store.get(sourceKey(owner, sourceId)));
  return file instanceof File && file.size > 0 && file.size <= MAX_PROJECT_VIDEO_BYTES ? file : undefined;
}

export async function uploadRecoveredProjectVideo(file: File, signal: AbortSignal) {
  async function send(path: string, form: FormData) {
    signal.throwIfAborted();
    const response = await fetch(path, { method: 'POST', body: form, signal });
    if (!response.ok) throw new Error('视频同步失败，请重新打开工程或手动关联原视频。');
    return response.json() as Promise<{ completed?: boolean; fileName?: string }>;
  }

  const chunkSize = 2 * 1024 * 1024;
  if (file.size > 1024 * 1024) {
    const total = Math.ceil(file.size / chunkSize);
    const uploadId = createClientTaskId();
    for (let index = 0; index < total; index++) {
      const form = new FormData();
      form.append('file', file.slice(index * chunkSize, (index + 1) * chunkSize), `${file.name}.chunk`);
      form.append('chunkIndex', String(index));
      form.append('totalChunks', String(total));
      form.append('fileName', file.name);
      form.append('uploadId', uploadId);
      const result = await send('/api/sfx/upload-chunk', form);
      if (result.completed && result.fileName) return result.fileName;
    }
  } else {
    const form = new FormData();
    form.append('file', file);
    const result = await send('/api/sfx/upload', form);
    if (result.fileName) return result.fileName;
  }
  throw new Error('服务器未确认视频已同步。');
}

export function relinkSavedVideoProduction(projectId: string, previousName: string, nextName: string) {
  if (previousName === nextName) return;
  for (const prefix of ['plan', 'workflow', 'conversation:v1']) {
    const key = `video-audio-lab:${prefix}:${projectId}`;
    try {
      const saved = JSON.parse(localStorage.getItem(key) || 'null');
      if (saved?.videoName === previousName) localStorage.setItem(key, JSON.stringify({ ...saved, videoName: nextName }));
    } catch { /* Saved project media is usable even if optional browser state cannot be updated. */ }
  }
}
