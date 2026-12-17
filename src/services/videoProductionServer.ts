import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import express, { type Request, type Response } from 'express';
import Ajv from 'ajv';
import type { AssistantAsset } from './assistantAgentTypes';
import type { generateAiContent } from './aiGateway';
import { produceMcpSoundEffect } from './mcpSfxProduction';
import { requestLimitMessage } from './requestLimitErrors';
import { VIDEO_USAGE_HEADER } from './videoPointBilling';
import { existingBatchSearchQuery } from './sfxBatch';
import { logSafeError } from './serverSecurity';
import { applyVideoDubbingEmotion } from './videoDubbingEmotion';
import { MAX_PRODUCTION_LAYERS, verifyVideoProductionTiming, videoProductionPlanSchema, type VideoProductionPlan, type VideoSoundLayer } from './videoProductionPlan';
import { prepareVideoScorePrompt } from './videoProductionPlanner';
import { readProductionAudio } from './productionMedia';
import { reviewStudioSounds, studioSoundFilter } from './studioSfxReview';
import { isStudioLoop, studioLoopFilter, studioScoreFilter } from './studioLoop';
import { isStudioCategory, studioLoopSeconds } from './studioCategories';
import { analyzeProductionSignal, productionLayers, type ProductionAsset, type ProductionMode, type ProductionRun } from './videoProductionWorkflow';

const exec = promisify(execFile);
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const fail = (message: string, status = 422) => Object.assign(new Error(message), { status });
const layerFailure = (code: string, cause?: unknown) => Object.assign(new Error(requestLimitMessage(code, '制作失败。'), { cause }), { code });
const validatePlan = new Ajv({ strict: false }).compile(videoProductionPlanSchema);
const productionTimeout = 45 * 60_000;

// Local previews share a directory, but not their in-memory jobs. Worker information
// stays on disk. Older receipts have no PID, so allow their full execution window.
function serializeRun(run: ProductionRun, status = run.status) {
  return JSON.stringify({ ...run, status, workerPid: status === 'running' ? process.pid : undefined });
}

async function readReceipt(file: string): Promise<ProductionRun | undefined> {
  const handle = await fs.open(file, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return;
  try {
    const { workerPid, ...run }: ProductionRun & { workerPid?: number } = JSON.parse(await handle.readFile('utf8'));
    if (run.status !== 'running') return run;
    const age = Date.now() - (await handle.stat()).mtimeMs;
    let live = age < productionTimeout + 60_000;
    if (live && workerPid && Number.isSafeInteger(workerPid) && workerPid > 0) {
      try { process.kill(workerPid, 0); } // Existence check only. EPERM does not imply exit.
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') live = false; }
    }
    if (!live) {
      run.status = 'failed';
      for (const layer of run.layers) if (layer.status === 'running' || layer.status === 'queued') {
        Object.assign(layer, productionFailure(undefined, 'VIDEO_PRODUCTION_INTERRUPTED').failure);
      }
    }
    return run;
  } finally { await handle.close(); }
}

// Serialize the short read/replace step only, never the paid work. Recheck the
// receipt under the lock so two previews cannot both accept a retry.
async function claimRun(file: string, saved: ProductionRun | undefined, run: ProductionRun) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try { await fs.mkdir(lock); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (i >= 40) throw fail('正在确认制作任务，请稍后重试。', 503);
      const stat = await fs.stat(lock).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > 60_000) await fs.rmdir(lock).catch(() => undefined);
      await delay(25);
    }
  }
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const latest = await readReceipt(file);
    if (latest?.status === 'running' || JSON.stringify(latest) !== JSON.stringify(saved)) {
      if (!latest) throw fail('制作记录已更新，请刷新重试。', 409);
      return latest;
    }
    await fs.writeFile(temp, serializeRun(run), { flag: 'wx' });
    await replaceReceipt(temp, file);
    return run;
  } finally {
    await fs.unlink(temp).catch(() => undefined);
    await fs.rmdir(lock);
  }
}

async function replaceReceipt(temp: string, file: string) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(temp, file); return; }
    catch (error) {
      if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

// The receipt is server-owned. Never accept candidate URLs or completion state from a retry request.
export async function resumeProductionLayers(directory: string, layers: VideoSoundLayer[], saved?: ProductionRun) {
  const prior = new Map(saved?.layers.map(row => [row.layerId, row]));
  const requested = new Set(layers.map(layer => layer.layerId));
  if (saved?.layers.some(row => !requested.has(row.layerId))) throw fail('制作计划与原任务不符。', 409);
  return Promise.all(layers.map(async ({ layerId }) => {
    const row = prior.get(layerId);
    if (row?.status === 'completed' && row.assets?.length) {
      const available = await Promise.all(row.assets.map(async asset => {
        const name = /^\/uploads\/([\w-]+\.wav)$/.exec(asset.url)?.[1];
        if (!name) return false;
        const stat = await fs.lstat(path.join(directory, name)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        return stat?.isFile() && stat.size > 0;
      }));
      const assets = row.assets.filter((_, i) => available[i]);
      if (assets.length) return { ...row, assets };
    }
    return { layerId, status: 'queued' as const };
  }));
}

function productionFailure(error: unknown, fallback: string) {
  const detail = error as { code?: string; status?: number; name?: string } | null;
  const hardStop = [401, 402, 403, 429].includes(detail?.status ?? 0)
    || ['AUTH_REQUIRED', 'COMPANY_POINTS_EXCEEDED', 'STORAGE_LIMIT_EXCEEDED', 'ELEVENLABS_QUOTA', 'ELEVENLABS_AUTH'].includes(detail?.code ?? '');
  const statusCode = ({ 401: 'AUTH_REQUIRED', 403: 'VIDEO_PRODUCTION_FORBIDDEN', 429: 'VIDEO_PRODUCTION_LIMITED' } as Record<number, string>)[detail?.status ?? 0];
  const code = detail?.code && requestLimitMessage(detail.code, '') ? detail.code
    : statusCode || (detail?.name === 'TimeoutError' ? 'VIDEO_PRODUCTION_TIMEOUT' : fallback);
  return { hardStop, failure: { status: 'failed' as const, code, message: requestLimitMessage(code, '制作失败。') } };
}

function assertPlan(plan: VideoProductionPlan) {
  if (!plan || plan.schemaVersion !== 1) throw fail('请选择有效的制作计划。');
  const { soundDirection, timingBasis, phases, events, scope } = plan;
  if (!validatePlan({ soundDirection, timingBasis, phases, events }) || !scope
    || ![scope.music, scope.soundEffects, scope.voiceOver, scope.originalAudio].every(value => typeof value === 'boolean')
    || plan.videoDuration > 3600 || events.reduce((sum, event) => sum + event.layers.length, 0) > MAX_PRODUCTION_LAYERS) {
    throw fail('制作计划格式无效，或声音层超过 100 条。');
  }
  try { verifyVideoProductionTiming(plan); }
  catch (error) { throw fail((error as Error).message); }
}

export function createVideoProductionRouter(options: {
  port: number;
  origin: string;
  ffmpeg: string;
  owner: (res: Response) => string;
  directory: () => string;
  resolveMedia: (url: unknown) => { filePath: string };
  resolveVideo: (name: unknown) => Promise<{ videoPath: string }>;
  generate: typeof generateAiContent;
  audioReviewEnabled?: boolean;
  usageToken?: string;
}) {
  const router = express.Router();
  const active = new Map<string, ProductionRun>();
  const assetPath = (directory: string, id: string) => path.join(directory, `production-${id}.json`);

  async function measure(filePath: string, signal: AbortSignal) {
    const { stdout } = await exec(options.ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', filePath,
      '-vn', '-t', '602', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
    { encoding: 'buffer', signal, windowsHide: true, timeout: 45000, maxBuffer: 21 * 1024 * 1024 });
    return analyzeProductionSignal(stdout);
  }

  async function loadAsset(directory: string, id: unknown): Promise<ProductionAsset> {
    if (!isId(id)) throw fail('素材标识无效。');
    try { return JSON.parse(await fs.readFile(assetPath(directory, id), 'utf8')); }
    catch { throw fail('找不到工程里的声音素材。', 404); }
  }

  async function produce(req: Request, run: ProductionRun, directory: string, layers: VideoSoundLayer[], plan: VideoProductionPlan) {
    type VoiceSelection = { voiceId?: string; voiceSource?: string; publicOwnerId?: string; voiceName?: string };
    const { mode: requestedMode, voiceId, voiceSource, publicOwnerId, voiceName, voiceByLayer, dialogueByLayer, sourceByLayer, searchByLayer } = req.body as VoiceSelection & {
      mode: ProductionMode; voiceByLayer?: Record<string, VoiceSelection>; dialogueByLayer?: Record<string, string>;
      sourceByLayer?: Record<string, string>; searchByLayer?: Record<string, string>;
    };
    // The lab always searches for source effects, even with an older draft that says generate.
    const mode = requestedMode === 'search' ? 'search' : 'auto';
    const signal = AbortSignal.timeout(productionTimeout);
    const cookie = req.get('cookie') || '';
    const resultByLayer = new Map<string, ProductionAsset>();
    const receipt = path.join(directory, `production-job-${run.requestId}.json`);
    const saveReceipt = async (status = run.status) => {
      const tempReceipt = `${receipt}.tmp`;
      try {
        await fs.writeFile(tempReceipt, serializeRun(run, status));
        await replaceReceipt(tempReceipt, receipt);
      } catch (error) {
        logSafeError('video_production_receipt_write_failed', error);
        throw layerFailure('VIDEO_PRODUCTION_STORAGE_FAILED', error);
      } finally { await fs.unlink(tempReceipt).catch(() => undefined); }
    };
    const saveAsset = async (filePath: string, name: string, metadata: Omit<ProductionAsset, 'id' | 'url' | 'name' | 'onset' | 'peak' | 'decayEnd' | 'duration'>, loop = false, music = false, scoreLength?: number) => {
      const analysis = await measure(filePath, signal).catch(error => {
        signal.throwIfAborted();
        logSafeError('video_production_signal_read_failed', error);
        throw Object.assign(layerFailure('VIDEO_PRODUCTION_AUDIO_INVALID', error), { status: 422 });
      });
      const id = randomUUID();
      // The batch capture endpoint already writes immutable 48 kHz stereo PCM.
      // Keep its URL so workspace retention also protects the original capture.
      const reuseCapture = metadata.method === 'online_search' && !loop && !scoreLength
        && path.dirname(filePath) === directory && /^batch_sfx_[a-f0-9-]{36}\.wav$/.test(path.basename(filePath));
      const filename = reuseCapture ? path.basename(filePath) : `production_${id}.wav`;
      const output = path.join(directory, filename);
      const selection = loop ? ['-filter_complex', studioLoopFilter(analysis.onset, analysis.decayEnd, music), '-map', '[bed]']
        : scoreLength ? ['-map', '0:a:0', '-af', studioScoreFilter(analysis.duration, scoreLength)]
        : ['-map', '0:a:0', '-t', String(analysis.duration)];
      if (!reuseCapture) await exec(options.ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', filePath,
        '-vn', ...selection, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', output],
      { signal, windowsHide: true, timeout: 45000, maxBuffer: 1024 * 1024 });
      const measured = loop || scoreLength ? await measure(output, signal) : analysis;
      if (scoreLength && Math.abs(measured.duration - scoreLength) > .0001) throw fail('配乐长度校验失败。');
      if (loop && measured.duration !== studioLoopSeconds) throw fail('循环素材长度校验失败。');
      const asset = { ...measured, ...metadata, ...(loop && { loop: true }), id, name, url: `/uploads/${filename}` };
      await fs.writeFile(assetPath(directory, id), JSON.stringify(asset), { flag: 'wx' });
      return asset;
    };
    const request = async (endpoint: string, body?: Record<string, unknown> | FormData, method?: string) => {
      const response = await fetch(`http://127.0.0.1:${options.port}${endpoint}`, {
        method: method || (body ? 'POST' : 'GET'), headers: { cookie, origin: options.origin, 'content-type': 'application/json',
          ...(options.usageToken && { [VIDEO_USAGE_HEADER]: options.usageToken }) },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]), redirect: 'error',
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw Object.assign(new Error(error.error || `服务请求失败 (${response.status})`), {
          status: response.status, code: error.code, retryAfterMs: error.retryAfterMs,
        });
      }
      if (response.headers.get('content-type')?.includes('json')) return response.json();
      return Buffer.from(await response.arrayBuffer());
    };
    let batchId: string | undefined;
    let stopped: ReturnType<typeof productionFailure>['failure'] | undefined;
    let searchBatchFailure: typeof stopped;
    let finalStatus: 'completed' | 'failed' = 'completed';
    try {
      const searchIds = layers.filter((layer, index) => run.layers[index].status !== 'completed'
        && !layer.sourceLayerId && (layer.trackType ?? 'sfx') === 'sfx').map(layer => layer.layerId);
      // Reuse the platform's search batch charge and its capture/fallback policy.
      if (searchIds.length) {
        try { batchId = (await request('/api/ai/sfx-batch/search-batches', { itemIds: searchIds })).batchId; }
        catch (error) {
          logSafeError('video_production_search_batch_failed', error);
          const { hardStop, failure } = productionFailure(error, 'VIDEO_PRODUCTION_SFX_FAILED');
          searchBatchFailure = failure;
          if (hardStop) stopped = failure;
        }
      }
      for (const [index, layer] of layers.entries()) {
        const item = run.layers[index];
        if (item.status === 'completed') {
          resultByLayer.set(layer.layerId, item.assets![0]);
          continue;
        }
        const type = layer.trackType ?? 'sfx';
        if (stopped || signal.aborted) {
          Object.assign(item, stopped || productionFailure(signal.reason, 'VIDEO_PRODUCTION_TIMEOUT').failure);
          continue;
        }
        if (searchBatchFailure && type === 'sfx' && !layer.sourceLayerId) {
          Object.assign(item, searchBatchFailure);
          continue;
        }
        item.status = 'running';
        await saveReceipt();
        const description = `${layer.requirement}${layer.singleFootstep ? '\n单次落脚，只要一个接触声和它的余响。不要连续脚步。' : ''}${layer.exclude.length ? `\n排除：${layer.exclude.join('、')}` : ''}${run.note ? `\n返修要求：${run.note}` : ''}`;
        const loop = isStudioLoop(req.body.category, layer);
        const duration = loop ? (type === 'bgm' ? 60 : 30) : Math.max(type === 'bgm' ? 0 : .5, layer.tailEnd - layer.attack);
        const generated = async (data: Buffer, name: string) => {
          const temporary = path.join(directory, `.production-input-${randomUUID()}.bin`);
          try {
            await fs.writeFile(temporary, data, { flag: 'wx' });
            return await saveAsset(temporary, name, { method: 'ai_generation' }, loop);
          } finally { await fs.unlink(temporary).catch(() => undefined); }
        };
        try {
          let assets: ProductionAsset[];
          if (type === 'sfx' && layer.sourceLayerId) {
            const source = resultByLayer.get(layer.sourceLayerId) || (sourceByLayer?.[layer.sourceLayerId] && await loadAsset(directory, sourceByLayer[layer.sourceLayerId]));
            if (!source) throw layerFailure('VIDEO_PRODUCTION_SOURCE_MISSING');
            const sourcePath = options.resolveMedia(source.url).filePath;
            const temporary = path.join(directory, `.production-ambience-${randomUUID()}.wav`);
            const roomLength = Math.min(15, duration);
            const firstReflection = Math.min(.09, roomLength / 4);
            try {
              await exec(options.ffmpeg, ['-nostdin', '-v', 'error', '-ss', String(Math.max(source.onset, source.peak - .025)), '-i', sourcePath,
                '-vn', '-af', `atrim=duration=0.16,adelay=${Math.round(firstReflection * 1000)}:all=1,aecho=0.8:0.55:85|170|333|585:0.65|0.48|0.33|0.2,lowpass=f=2600,volume=0.5,atrim=duration=${roomLength},afade=t=out:st=${Math.max(0, Math.min(roomLength, .82) - .2)}:d=0.2`, temporary],
              { signal, windowsHide: true, timeout: 30000 });
              assets = [await saveAsset(temporary, layer.role, { method: 'derived', sourceAssetId: source.id, sourceUrl: source.sourceUrl, sourceName: source.sourceName, license: source.license, preview: source.preview })];
              item.message = '已从撞击信号生成独立的空间余响。';
            } finally { await fs.unlink(temporary).catch(() => undefined); }
          } else if (type === 'bgm') {
            if (duration > 600.000001) throw fail('单段配乐超过 600 秒，请调整制作计划。');
            const category = isStudioCategory(req.body.category) ? req.body.category : undefined;
            const prompt = await prepareVideoScorePrompt(plan, layer, description, signal, options.generate, loop, category).catch(error => {
              signal.throwIfAborted();
              if (productionFailure(error, '').hardStop) throw error;
              logSafeError('video_production_score_prompt_failed', error);
              throw layerFailure('VIDEO_PRODUCTION_SCORE_PROMPT_FAILED', error);
            });
            const result = await request('/api/video/generate-clip', { trackId: `lab-${randomUUID()}`, trackType: 'bgm', prompt, duration, preserveArrangement: true });
            assets = [await saveAsset(options.resolveMedia(result.audioUrl).filePath, layer.role, { method: 'ai_generation' }, loop, true,
              !loop && isStudioCategory(req.body.category) ? duration : undefined)];
          } else if (type === 'dubbing') {
            const dialogue = String(dialogueByLayer?.[layer.layerId] ?? layer.dialogue ?? '').trim();
            const voice = voiceByLayer?.[layer.layerId] ?? { voiceId, voiceSource, publicOwnerId, voiceName };
            if (!dialogue || dialogue.length > 1800 || typeof voice.voiceId !== 'string' || !/^[a-zA-Z0-9_-]{10,64}$/.test(voice.voiceId)) throw fail('请填写本层台词并选择配音声线。');
            assets = [await generated(await request('/api/ai/elevenlabs/voice', {
              text: applyVideoDubbingEmotion(dialogue, layer.dubbingEmotion), fallbackText: dialogue,
              voiceId: voice.voiceId, languageCode: layer.languageCode, voiceSource: voice.voiceSource,
              publicOwnerId: voice.publicOwnerId, voiceName: voice.voiceName,
            }), layer.role)];
          } else {
            const captured = new Map<string, ProductionAsset>();
            const acceptTitle = studioSoundFilter(layer);
            let generatedAsset: ProductionAsset | undefined;
            const hint = String(searchByLayer?.[layer.layerId] || layer.searchQuery || '').trim();
            const query = /^[a-z]+(?:['-][a-z]+)*(?:\s+[a-z]+(?:['-][a-z]+)*)?$/i.test(hint)
              ? existingBatchSearchQuery(hint) : null;
            const output = await produceMcpSoundEffect({ signal, request, wait: ms => delay(ms, undefined, { signal }),
              progress: message => { item.message = message; },
              acceptTitle,
              reviewAssets: options.audioReviewEnabled === false ? undefined : async ids => {
                const candidates = ids.map(id => captured.get(id)!).filter(asset => acceptTitle(asset.name));
                item.message = '正在试听候选音效…';
                try {
                  return await reviewStudioSounds(layer, candidates, signal, (asset, start, length) =>
                    readProductionAudio(options.ffmpeg, options.resolveMedia(asset.url).filePath, signal, start, length), options.generate);
                } catch (error) {
                  signal.throwIfAborted();
                  if (productionFailure(error, '').hardStop) throw error;
                  // An inconclusive review is not a rejection and must not start a paid generation.
                  logSafeError('video_production_review_failed', error);
                  throw layerFailure('VIDEO_PRODUCTION_REVIEW_FAILED', error);
                }
              },
              register: async (url, name) => {
                const { filePath } = options.resolveMedia(url);
                const source = await fs.readFile(`${filePath}.source.json`, 'utf8').then(JSON.parse).catch(() => ({}));
                const asset = await saveAsset(filePath, source.title || name, {
                  method: 'online_search', sourceUrl: source.sourceUrl, sourceName: source.source,
                  license: source.license || source.licenseName || source.licenseUrl, preview: true,
                }, loop);
                captured.set(asset.id, asset);
                return { ...asset, mimeType: 'audio/wav', size: Math.ceil(asset.duration * 192000) } as AssistantAsset;
              },
            }, { name: layer.role, keywords: hint || layer.role, description, searchQuery: query || undefined,
              exactSearchQuery: Boolean(query), duration: Math.min(30, duration), mode, searchBatchId: batchId, searchBatchItemId: layer.layerId },
            async args => {
              const text = loop ? `Continuous seamless looping ambience, steady texture, no fades or isolated hits. ${args.prompt}` : args.prompt;
              const asset = await generated(await request('/api/ai/elevenlabs/sound-effect', { text, duration: loop ? 30 : args.duration, usageSource: 'sfx-batch' }), layer.role);
              generatedAsset = asset;
              return { asset: { ...asset, size: Math.ceil(asset.duration * 192000) } };
            });
            if (output.status === 'needs_clarification') throw layerFailure('VIDEO_PRODUCTION_SFX_UNCLEAR');
            if (output.status === 'no_matches') throw layerFailure('VIDEO_PRODUCTION_NO_MATCHES');
            assets = 'candidates' in output && output.candidates
              ? output.candidates.flatMap(entry => {
                const asset = entry.asset && captured.get(entry.asset.id);
                return asset ? [asset] : [];
              })
              : generatedAsset ? [generatedAsset] : [];
            item.message = 'fallbackReason' in output ? output.fallbackReason : options.audioReviewEnabled === false
              ? '当前模型不支持听音，已按标题与声音要求筛选。' : '已按声音要求试听筛选。';
          }
          if (!assets.length) throw layerFailure('VIDEO_PRODUCTION_NO_ASSET');
          Object.assign(item, { status: 'completed', assets });
          resultByLayer.set(layer.layerId, assets[0]);
        } catch (error) {
          const fallback = type === 'bgm' ? 'VIDEO_PRODUCTION_MUSIC_FAILED'
            : type === 'dubbing' ? 'VIDEO_PRODUCTION_DUBBING_FAILED' : 'VIDEO_PRODUCTION_SFX_FAILED';
          const { failure, hardStop } = productionFailure(error, fallback);
          logSafeError('video_production_layer_failed', { ...failure, status: (error as { status?: number } | null)?.status });
          Object.assign(item, failure);
          if (hardStop) stopped = failure;
        }
        await saveReceipt();
      }
    } catch (error) {
      logSafeError('video_production_run_interrupted', error);
      finalStatus = 'failed';
      const { failure } = productionFailure(error, 'VIDEO_PRODUCTION_INTERRUPTED');
      for (const item of run.layers) if (item.status === 'running' || item.status === 'queued') {
        Object.assign(item, failure);
      }
    } finally {
      try { await saveReceipt(finalStatus); }
      finally { run.status = finalStatus; }
    }
  }

  router.post('/jobs', async (req, res, next) => {
    try {
      const { requestId, plan, layerIds, mode, note, videoName, retryAttempt = 0 } = req.body ?? {};
      if (!isId(requestId) || !Array.isArray(layerIds) || !['auto', 'search', 'generate'].includes(mode)
        || !Number.isSafeInteger(retryAttempt) || retryAttempt < 0
        || typeof note !== 'string' || note.length > 1600) throw fail('制作任务参数无效。', 400);
      const directory = options.directory();
      const receipt = path.join(directory, `production-job-${requestId}.json`);
      const owner = options.owner(res);
      const current = active.get(owner);
      if (current?.requestId === requestId) return res.json(current);
      const saved = await readReceipt(receipt);
      if (saved && (saved.status === 'running' || retryAttempt <= (saved.attempt ?? 0))) return res.json(saved);
      if (current?.status === 'running') throw fail('本账号正在制作另一个声音草稿。', 409);
      assertPlan(plan);
      await options.resolveVideo(videoName);
      const layers = productionLayers(plan, layerIds, Boolean(note));
      const rows = await resumeProductionLayers(directory, layers, saved);
      const latest = active.get(owner);
      if (latest?.requestId === requestId) return res.json(latest);
      if (latest?.status === 'running') throw fail('本账号正在制作另一个声音草稿。', 409);
      if (saved && rows.every(row => row.status === 'completed')) return res.json({ ...saved, status: 'completed', layers: rows });
      const run: ProductionRun = { requestId, status: 'running', note, layers: rows, attempt: retryAttempt };
      active.set(owner, run);
      try {
        const claimed = await claimRun(receipt, saved, run);
        if (claimed !== run) {
          active.delete(owner);
          return res.json(claimed);
        }
      }
      catch (error) {
        active.delete(owner);
        throw error;
      }
      res.status(202).json(run);
      void produce(req, run, directory, layers, plan).then(() => {
        if (active.get(owner) === run) active.delete(owner);
      }, error => {
        // Keep the terminal result available after a failed disk write. Limit retention
        // and allow an explicitly requested new job to proceed once storage recovers.
        logSafeError('video_production_final_receipt_failed', error);
        setTimeout(() => { if (active.get(owner) === run) active.delete(owner); }, 15 * 60_000).unref();
      });
    } catch (error) { next(error); }
  });

  // The caller supplies the exact, already-selected clip for a local revision.
  // Return a new asset so the previous mix and every other layer stay editable.
  router.post('/revise-clip', async (req, res, next) => {
    try {
      const { audioUrl, offset, length, gainDb, fadeOut } = req.body ?? {};
      if (typeof audioUrl !== 'string' || typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0 || offset > 3600
        || typeof length !== 'number' || !Number.isFinite(length) || length < .05 || length > 60
        || typeof gainDb !== 'number' || !Number.isFinite(gainDb) || gainDb < -12 || gainDb > 8
        || typeof fadeOut !== 'number' || !Number.isFinite(fadeOut) || fadeOut < 0 || fadeOut > length) {
        throw fail('局部返修参数无效。', 400);
      }
      const { filePath } = options.resolveMedia(audioUrl);
      const id = randomUUID();
      const filename = `production_${id}.wav`;
      const directory = options.directory();
      const output = path.join(directory, filename);
      const signal = AbortSignal.timeout(45_000);
      const filters = [
        ...(gainDb > 0 ? ['equalizer=f=180:t=q:w=0.85:g=2.5'] : []),
        `volume=${gainDb}dB`,
        ...(fadeOut > 0 ? [`afade=t=out:st=${length - fadeOut}:d=${fadeOut}:curve=exp`] : []),
      ];
      try {
        await exec(options.ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-ss', String(offset), '-i', filePath,
          '-vn', '-map', '0:a:0', '-t', String(length), '-af', filters.join(','), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', output],
        { signal, windowsHide: true, timeout: 45_000 });
        const analysis = await measure(output, signal);
        const asset: ProductionAsset = { ...analysis, id, url: `/uploads/${filename}`, name: '局部返修音频', method: 'derived' };
        await fs.writeFile(assetPath(directory, id), JSON.stringify({ ...asset, parent: { audioUrl, offset, length, gainDb, fadeOut } }), { flag: 'wx' });
        return res.json(asset);
      } catch (error) {
        await fs.unlink(output).catch(() => undefined);
        throw error;
      }
    } catch (error) { next(error); }
  });

  router.get('/jobs/:id', async (req, res, next) => {
    try {
      if (!isId(req.params.id)) throw fail('任务标识无效。', 400);
      const current = active.get(options.owner(res));
      if (current?.requestId === req.params.id) return res.json(current);
      const receipt = path.join(options.directory(), `production-job-${req.params.id}.json`);
      const saved = await readReceipt(receipt);
      if (!saved) throw fail('找不到制作任务。', 404);
      return res.json(saved);
    } catch (error) { next(error); }
  });

  return router;
}
