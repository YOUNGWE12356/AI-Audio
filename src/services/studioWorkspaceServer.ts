import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { StudioProject } from './studioWorkspace';
import type { ConversationResult } from './videoProductionConversation';
import { isStudioCategory } from './studioCategories';

const media = /^\/uploads\/([a-zA-Z0-9_-]+\.(?:mp4|mov|m4v|webm|wav|mp3))$/i;
const validId = /^[a-f0-9-]{36}$/;
const retentionMs = 72 * 60 * 60 * 1000;
type RecordFile = { revision: string; project: StudioProject | null; expiresAt?: number; expiredSourceId?: string };

function valid(project: StudioProject) {
  return project?.schema === 1 && typeof project.title === 'string' && typeof project.digest === 'string'
    && validId.test(project.sourceId) && /^[\w-]+\.(mp4|mov|m4v|webm)$/i.test(project.fileName)
    && isStudioCategory(project.category) && Array.isArray(project.takes) && Number.isInteger(project.version) && !!project.takes[project.version]
    && project.takes.every(t => t && typeof t.videoUrl === 'string' && media.test(t.videoUrl) && (!t.audioUrl || media.test(t.audioUrl))
      && Number.isFinite(t.duration) && t.duration > 0 && t.duration <= 3600 && isStudioCategory(t.category)
      && Array.isArray(t.mix?.tracks) && Array.isArray(t.mix.clips) && t.mix.clips.every(c => c && media.test(c.audioUrl)))
    && Array.isArray(project.turns) && project.turns.every(t => t && validId.test(t.id) && typeof t.instruction === 'string'
      && (!t.analysisId || validId.test(t.analysisId)) && (!['waiting','producing'].includes(t.state) || Array.isArray(t.result?.edits))
      && ['queued','analyzing','waiting','producing','done','failed'].includes(t.state) && (!t.version || !!project.takes[t.version]));
}

// One account-scoped manifest outside the temporary uploads tree. Never use user-provided paths for disk I/O.
export function studioWorkspaceStore(dataDir: string, now = Date.now) {
  const root = path.join(dataDir, 'studio-workspaces');
  const location = (directory: string) => path.join(root, `${path.basename(directory)}.json`);
  function read(directory: string): RecordFile {
    try {
      const file = location(directory);
      const record: RecordFile = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record.project) return record;
      // Existing manifests predate expiresAt. Opening them must not restart their clock.
      record.expiresAt ??= fs.statSync(file).mtimeMs + retentionMs;
      if (record.expiresAt > now()) return record;
      return write(directory, null, record.project.sourceId);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: '', project: null };
      throw error;
    }
  }
  function write(directory: string, project: StudioProject | null, expiredSourceId?: string): RecordFile {
    const next = randomUUID();
    const record = { revision: next, project, expiresAt: project ? now() + retentionMs : undefined, expiredSourceId };
    const data = JSON.stringify(record);
    if (Buffer.byteLength(data) > 16 * 1024 * 1024) throw Object.assign(new Error('工程过大'), { status: 413 });
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const target = location(directory);
    const temp = `${target}.${next}.tmp`;
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    // Windows can briefly lock the previous revision during a rapid sequence of saves.
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temp, target); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          try { fs.unlinkSync(temp); } catch { /* keep the original error */ }
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (attempt + 1));
      }
    }
    return record;
  }
  function saveRecord(directory: string, revision: string, project: StudioProject | null) {
    if (project !== null && !valid(project)) throw Object.assign(new Error('工程内容无效'), { status: 400 });
    if (read(directory).revision !== revision) throw Object.assign(new Error('工作区已更新'), { status: 409 });
    return write(directory, project);
  }
  function save(directory: string, revision: string, project: StudioProject | null) {
    return saveRecord(directory, revision, project).revision;
  }
  function sweep() {
    if (!fs.existsSync(root)) return;
    for (const file of fs.readdirSync(root, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      try {
        if (fs.statSync(path.join(root, file.name)).mtimeMs + retentionMs <= now()) read(file.name.slice(0, -5));
      } catch { console.warn('[studio] 无法检查工作区过期时间'); }
    }
  }
  function retained(directory: string) {
    const files = new Set<string>();
    const { project } = read(directory);
    if (!project) return files;
    files.add(project.fileName);
    const add = (url?: string) => { const name = url && media.exec(url)?.[1]; if (name) files.add(name); };
    for (const take of project.takes) {
      add(take.videoUrl); add(take.audioUrl);
      for (const clip of take.mix.clips) add(clip.audioUrl);
    }
    for (const turn of project.turns) {
      if ((turn.state === 'done' && !turn.retryable) || !validId.test(turn.id)) continue;
      if (turn.analysisId && validId.test(turn.analysisId)) files.add(`studio-analysis-${turn.analysisId}.json`);
      const receipt = `production-job-${turn.id}.json`;
      files.add(receipt);
      try {
        const run = JSON.parse(fs.readFileSync(path.join(directory, receipt), 'utf8'));
        for (const layer of run.layers) for (const asset of layer.assets ?? []) add(asset.url);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return files;
  }
  return { read, save, saveRecord, retained, sweep };
}

export function studioWorkspaceRoutes(store: ReturnType<typeof studioWorkspaceStore>, directory: () => string) {
  const router = express.Router();
  router.get('/workspace', (_req, res) => res.set('Cache-Control', 'no-store').json(store.read(directory())));
  router.put('/workspace', (req, res) => {
    const { revision, project } = req.body ?? {};
    const saved = store.saveRecord(directory(), revision, project);
    res.json({ revision: saved.revision, expiresAt: saved.expiresAt });
  });
  // A tab may close while OCR or picture analysis is running. Reattach to the original promise, never bill another analysis on read.
  const analyses = new Map<string, Promise<ConversationResult>>();
  function analyze(id: string | undefined, start: () => Promise<ConversationResult>) {
    if (!id || !validId.test(id)) return start();
    const key = `${directory()}:${id}`;
    const existing = analyses.get(key);
    if (existing) return existing;
    const file = path.join(directory(), `studio-analysis-${id}.json`);
    const task = start().then(async result => {
      await fs.promises.writeFile(file, JSON.stringify(result), { flag: 'wx' }).catch(() => undefined);
      return result;
    });
    analyses.set(key, task);
    const expire = () => setTimeout(() => analyses.delete(key), 60 * 60_000).unref();
    void task.then(expire, expire);
    return task;
  }
  router.get('/conversation/:id', (req, res, next) => {
    const task = analyses.get(`${directory()}:${req.params.id}`);
    if (!task) {
      if (!validId.test(req.params.id)) return res.status(404).end();
      const file = path.join(directory(), `studio-analysis-${req.params.id}.json`);
      if (!fs.existsSync(file)) return res.status(404).end();
      return res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
    }
    void task.then(result => res.json(result), next);
  });
  return { router, analyze };
}
