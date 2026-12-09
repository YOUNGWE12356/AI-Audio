import { logEvent } from './safeLogging';
import { getMediaStorage } from './mediaStorage';
import { isCdnUrl } from './cdnStorage';
import { uploadDirectory, currentUserId, type UploadDirectory } from './serverSecurity';
import { randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
import multer from 'multer';

const MODEL_SLUG = 'roformer-model-bs-roformer-sw-by-jarredou';
const RUNNER_EVENT_PREFIX = '__MUSIC_SEPARATION__';
const EXPECTED_STEMS = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'] as const;
const DELIVERABLE_STEMS = [...EXPECTED_STEMS, 'instrumental'];
const STEM_LABELS: Record<(typeof DELIVERABLE_STEMS)[number], string> = {
  vocals: '人声',
  instrumental: '伴奏',
  drums: '鼓',
  bass: '贝斯',
  guitar: '吉他',
  piano: '钢琴',
  other: '其他乐器',
};
const VOCAL_DOWNLOAD_LABELS = {
  vocals: '纯人声',
  instrumental: '无人声伴奏',
} as const;

const decodeMultipartFileName = (name: string) => {
  if (Array.from(name).some(character => character.codePointAt(0)! > 0xff)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? name : decoded;
};

const normalizeSourceName = (name: string) => (
  path.win32.basename(name)
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .trim()
    .slice(0, 180) || 'audio'
);

const getDownloadBaseName = (sourceName: string) => {
  const name = normalizeSourceName(sourceName);
  return path.basename(name, path.extname(name)).slice(0, 80) || 'audio';
};

const getVocalDownloadName = (sourceName: string, stemId: keyof typeof VOCAL_DOWNLOAD_LABELS) => (
  `${getDownloadBaseName(sourceName)}_${VOCAL_DOWNLOAD_LABELS[stemId]}.wav`
);
const JOB_MANIFEST_FILE = 'job.json';
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WAVEFORM_POINTS = 96;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

type MusicSeparationStatus =
  | 'queued'
  | 'preparing'
  | 'separating'
  | 'analyzing'
  | 'packaging'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled';

type MusicStem = {
  id: string;
  name: string;
  fileName: string;
  audioUrl: string;
  size: number;
  duration: number;
  sampleRate: number;
  rmsDb: number | null;
  peakDb: number | null;
  waveform: number[];
};

type MusicSeparationJob = {
  id: string;
  owner: string;
  mode?: 'stems' | 'vocals';
  status: MusicSeparationStatus;
  stage: string;
  progress: number;
  message: string;
  sourceName: string;
  createdAt: string;
  updatedAt: string;
  directoryPath: string;
  sourcePath: string;
  childProcess?: ChildProcess;
  cancelRequested?: boolean;
  error?: string;
  duration?: number;
  sampleRate?: number;
  stems: MusicStem[];
  zipUrl?: string;
  storageStatus?: 'temporary';
};

type PersistedMusicSeparationJob = Omit<MusicSeparationJob, 'childProcess'> & {
  version: 1;
};

type WaveInfo = {
  duration: number;
  sampleRate: number;
  channels: number;
  audioFormat: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataSize: number;
};

type RunnerStem = {
  id?: unknown;
  name?: unknown;
  filePath?: unknown;
  size?: unknown;
  duration?: unknown;
  sampleRate?: unknown;
  rmsDb?: unknown;
  peakDb?: unknown;
  waveform?: unknown;
};

type RunnerEvent = {
  type?: unknown;
  stage?: unknown;
  progress?: unknown;
  message?: unknown;
  duration?: unknown;
  sampleRate?: unknown;
  stems?: unknown;
  [key: string]: unknown;
};

type EngineProbe = {
  installed: boolean;
  cudaAvailable: boolean;
  modelCached: boolean;
  ready: boolean;
  packageVersion?: string;
  torchVersion?: string;
  cudaVersion?: string;
  gpuName?: string;
  checkpointPath?: string;
  error?: string;
};

type MusicSeparationRouterOptions = {
  uploadsDir: UploadDirectory;
  ffmpegBinary: string;
  maxUploadBytes: number;
  reservePoints?: (req: express.Request, res: express.Response) => Promise<(success: boolean) => void>;
};

const parseRunnerEvent = (line: string): RunnerEvent | null => {
  const markerIndex = line.indexOf(RUNNER_EVENT_PREFIX);
  if (markerIndex < 0) return null;
  try {
    return JSON.parse(line.slice(markerIndex + RUNNER_EVENT_PREFIX.length)) as RunnerEvent;
  } catch {
    return null;
  }
};

const clampProgress = (value: unknown, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : fallback;
};

const asFiniteNumber = (value: unknown, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizeWaveform = (value: unknown) => {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, WAVEFORM_POINTS)
    .map(point => Math.max(0, Math.min(4, asFiniteNumber(point))));
};

const sanitizeExtension = (fileName: string, mimeType: string) => {
  const candidate = path.extname(fileName).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(candidate)) return candidate;
  if (mimeType.startsWith('video/')) return '.mp4';
  return '.wav';
};

const isSupportedMedia = (file: Express.Multer.File) => (
  file.mimetype.startsWith('audio/')
  || file.mimetype.startsWith('video/')
  || /\.(aac|aif|aiff|flac|m4a|mp3|mp4|mov|mkv|ogg|opus|wav|webm)$/i.test(file.originalname)
);

const isPathInside = (root: string, candidate: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
};

const trimProcessOutput = (value: string, limit = 8_000) => (
  value.length > limit ? value.slice(-limit) : value
);

const readWaveInfo = (filePath: string): WaveInfo | null => {
  const stat = fs.statSync(filePath);
  const headerSize = Math.min(stat.size, 1024 * 1024);
  if (headerSize < 44) return null;
  const header = Buffer.allocUnsafe(headerSize);
  const descriptor = fs.openSync(filePath, 'r');
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  const riff = header.toString('ascii', 0, 4);
  if ((riff !== 'RIFF' && riff !== 'RF64') || header.toString('ascii', 8, 12) !== 'WAVE') return null;

  let sampleRate = 0;
  let channels = 0;
  let audioFormat = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let dataOffset = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= header.length) {
    const chunkId = header.toString('ascii', offset, offset + 4);
    const chunkSize = header.readUInt32LE(offset + 4);
    const contentOffset = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && contentOffset + 16 <= header.length) {
      audioFormat = header.readUInt16LE(contentOffset);
      channels = header.readUInt16LE(contentOffset + 2);
      sampleRate = header.readUInt32LE(contentOffset + 4);
      blockAlign = header.readUInt16LE(contentOffset + 12);
      bitsPerSample = header.readUInt16LE(contentOffset + 14);
    } else if (chunkId === 'data') {
      dataOffset = contentOffset;
      dataSize = chunkSize === 0xffffffff
        ? Math.max(0, stat.size - dataOffset)
        : Math.min(chunkSize, Math.max(0, stat.size - dataOffset));
      break;
    }
    const nextOffset = contentOffset + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset || nextOffset > header.length) break;
    offset = nextOffset;
  }
  if (!sampleRate || !channels || !bitsPerSample || !blockAlign || !dataOffset || !dataSize) return null;
  return {
    duration: dataSize / (sampleRate * blockAlign),
    sampleRate,
    channels,
    audioFormat,
    bitsPerSample,
    blockAlign,
    dataOffset,
    dataSize,
  };
};

const readWaveformPeaks = (filePath: string, info: WaveInfo) => {
  const bytesPerSample = Math.ceil(info.bitsPerSample / 8);
  const supported = info.audioFormat === 3 && info.bitsPerSample === 32
    || info.audioFormat === 1 && [8, 16, 24, 32].includes(info.bitsPerSample);
  const totalFrames = Math.floor(info.dataSize / info.blockAlign);
  if (!supported || totalFrames <= 0 || bytesPerSample * info.channels > info.blockAlign) {
    return Array.from({ length: WAVEFORM_POINTS }, () => 0);
  }

  const readSample = (buffer: Buffer, offset: number) => {
    if (info.audioFormat === 3) return buffer.readFloatLE(offset);
    if (info.bitsPerSample === 8) return (buffer.readUInt8(offset) - 128) / 128;
    if (info.bitsPerSample === 16) return buffer.readInt16LE(offset) / 32_768;
    if (info.bitsPerSample === 24) return buffer.readIntLE(offset, 3) / 8_388_608;
    return buffer.readInt32LE(offset) / 2_147_483_648;
  };

  const maxWindowFrames = 2_048;
  const sampleBuffer = Buffer.allocUnsafe(maxWindowFrames * info.blockAlign);
  const peaks = Array.from({ length: WAVEFORM_POINTS }, () => 0);
  const descriptor = fs.openSync(filePath, 'r');
  try {
    for (let pointIndex = 0; pointIndex < WAVEFORM_POINTS; pointIndex += 1) {
      const pointStart = Math.floor((pointIndex * totalFrames) / WAVEFORM_POINTS);
      const pointEnd = Math.max(pointStart + 1, Math.floor(((pointIndex + 1) * totalFrames) / WAVEFORM_POINTS));
      const pointFrames = pointEnd - pointStart;
      const windowFrames = Math.min(maxWindowFrames, pointFrames);
      const windowStarts = new Set([
        pointStart,
        pointStart + Math.max(0, Math.floor((pointFrames - windowFrames) / 2)),
        Math.max(pointStart, pointEnd - windowFrames),
      ]);
      let pointPeak = 0;
      windowStarts.forEach(windowStart => {
        const bytesToRead = windowFrames * info.blockAlign;
        const bytesRead = fs.readSync(
          descriptor,
          sampleBuffer,
          0,
          bytesToRead,
          info.dataOffset + windowStart * info.blockAlign,
        );
        const framesRead = Math.floor(bytesRead / info.blockAlign);
        for (let frameIndex = 0; frameIndex < framesRead; frameIndex += 1) {
          const frameOffset = frameIndex * info.blockAlign;
          for (let channelIndex = 0; channelIndex < info.channels; channelIndex += 1) {
            const sample = readSample(sampleBuffer, frameOffset + channelIndex * bytesPerSample);
            if (Number.isFinite(sample)) pointPeak = Math.max(pointPeak, Math.abs(sample));
          }
        }
      });
      peaks[pointIndex] = Number(pointPeak.toFixed(6));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return peaks;
};

export function createMusicSeparationRouter({
  uploadsDir,
  ffmpegBinary,
  maxUploadBytes,
  reservePoints,
}: MusicSeparationRouterOptions) {
  const getUploadsDir = () => uploadDirectory(uploadsDir);
  const jobKey = (id: string) => `${currentUserId()}:${id}`;
  const router = express.Router();
  const jobs = new Map<string, MusicSeparationJob>();
  const vocalRecoveries = new Map<string, Promise<MusicSeparationJob>>();
  const settlements = new Map<string, (success: boolean) => void>();
  const queue: string[] = [];
  let activeJobId: string | null = null;
  let cachedProbe: { value: EngineProbe; expiresAt: number } | null = null;
  let pendingProbe: Promise<EngineProbe> | null = null;

  const toolDir = path.resolve(process.cwd(), 'tools', 'music-separation');
  const defaultPython = process.platform === 'win32'
    ? path.join(toolDir, '.venv', 'Scripts', 'python.exe')
    : path.join(toolDir, '.venv', 'bin', 'python');
  const pythonPath = path.resolve(process.env.MUSIC_SEPARATION_PYTHON || defaultPython);
  const runnerPath = path.resolve(
    process.env.MUSIC_SEPARATION_SCRIPT || path.join(toolDir, 'separate_stems.py'),
  );
  const modelsDir = path.resolve(
    process.env.MUSIC_SEPARATION_MODELS_DIR || path.join(toolDir, 'models'),
  );
  const timeoutMs = Math.max(
    60_000,
    Math.min(12 * 60 * 60_000, Number(process.env.MUSIC_SEPARATION_TIMEOUT_MS) || 2 * 60 * 60_000),
  );

  const validStatuses = new Set<MusicSeparationStatus>([
    'queued',
    'preparing',
    'separating',
    'analyzing',
    'packaging',
    'completed',
    'failed',
    'cancelling',
    'cancelled',
  ]);

  const getManifestPath = (directoryPath: string) => {
    const storage = getMediaStorage();
    if (!storage) return path.resolve(directoryPath, JOB_MANIFEST_FILE);
    const folder = path.join(storage.dataDir, 'media-jobs', path.basename(path.dirname(directoryPath)));
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return path.join(folder, `${path.basename(directoryPath)}.json`);
  };

  const persistJob = (job: MusicSeparationJob) => {
    if (!fs.existsSync(job.directoryPath)) return;
    const manifestPath = getManifestPath(job.directoryPath);
    if (!getMediaStorage() && !isPathInside(job.directoryPath, manifestPath)) return;
    const temporaryPath = `${manifestPath}.${process.pid}.tmp`;
    const { childProcess: _childProcess, ...serializableJob } = job;
    const persisted: PersistedMusicSeparationJob = { version: 1, ...serializableJob };
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(persisted), 'utf8');
      fs.renameSync(temporaryPath, manifestPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch {}
      logEvent('src/services/musicSeparationServer.ts:382', 'warn', error);
    }
  };

  const updateJob = (job: MusicSeparationJob, patch: Partial<MusicSeparationJob>) => {
    if (patch.status && TERMINAL_STATUSES.has(patch.status)) {
      settlements.get(`${job.owner}:${job.id}`)?.(patch.status === 'completed');
      settlements.delete(`${job.owner}:${job.id}`);
    }
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    persistJob(job);
  };

  const restorePersistedJob = (id: string): MusicSeparationJob | null => {
    if (!JOB_ID_PATTERN.test(id)) return null;
    const directoryPath = path.resolve(getUploadsDir(), `music-stems-${id}`);
    if (!isPathInside(getUploadsDir(), directoryPath)) return null;
    const manifestPath = getManifestPath(directoryPath);
    if (!fs.existsSync(manifestPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<PersistedMusicSeparationJob>;
      const status = raw.status as MusicSeparationStatus;
      if (raw.version !== 1 || raw.id !== id || raw.owner !== currentUserId() || !validStatuses.has(status)) return null;
      const outputDir = path.resolve(directoryPath, 'stems');
      const validIds = new Set<string>(DELIVERABLE_STEMS);
      const stems = Array.isArray(raw.stems) ? raw.stems.flatMap((stem): MusicStem[] => {
        if (!stem || typeof stem !== 'object') return [];
        const idValue = typeof stem.id === 'string' ? stem.id : '';
        const fileName = typeof stem.fileName === 'string' ? stem.fileName : '';
        const filePath = fileName ? path.resolve(outputDir, fileName) : '';
        if (
          !validIds.has(idValue)
          || !fileName
          || path.basename(fileName) !== fileName
          || !filePath
          || !isPathInside(outputDir, filePath)
          || (!isCdnUrl(stem.audioUrl) && !fs.existsSync(filePath))
        ) return [];
        const stemSize = isCdnUrl(stem.audioUrl) ? Number(stem.size) || 0 : fs.statSync(filePath).size;
        const persistedWaveform = normalizeWaveform(stem.waveform);
        const waveInfo = persistedWaveform.length === 0 && fs.existsSync(filePath) ? readWaveInfo(filePath) : null;
        return [{
          id: idValue,
          name: typeof stem.name === 'string' ? stem.name : STEM_LABELS[idValue as keyof typeof STEM_LABELS],
          fileName,
          audioUrl: isCdnUrl(stem.audioUrl) ? String(stem.audioUrl) : `/uploads/${encodeURIComponent(path.basename(directoryPath))}/stems/${encodeURIComponent(fileName)}`,
          size: stemSize,
          duration: asFiniteNumber(stem.duration),
          sampleRate: asFiniteNumber(stem.sampleRate, 44_100),
          rmsDb: typeof stem.rmsDb === 'number' && Number.isFinite(stem.rmsDb) ? stem.rmsDb : null,
          peakDb: typeof stem.peakDb === 'number' && Number.isFinite(stem.peakDb) ? stem.peakDb : null,
          waveform: persistedWaveform.length > 0
            ? persistedWaveform
            : waveInfo ? readWaveformPeaks(filePath, waveInfo) : [],
        }];
      }) : [];
      const zipPath = path.resolve(directoryPath, `music-stems-${id}.zip`);
      if (status === 'completed' && (stems.length === 0 || (!isCdnUrl(raw.zipUrl) && !fs.existsSync(zipPath)))) return null;
      const rawSourcePath = typeof raw.sourcePath === 'string' ? path.resolve(raw.sourcePath) : '';
      const sourcePath = rawSourcePath && isPathInside(directoryPath, rawSourcePath)
        ? rawSourcePath
        : path.resolve(directoryPath, 'source');
      fs.mkdirSync(directoryPath, { recursive: true });
      const directoryStat = fs.statSync(manifestPath);
      const job: MusicSeparationJob = {
        id, owner: currentUserId(),
        mode: raw.mode === 'vocals' ? 'vocals' : 'stems',
        status,
        stage: typeof raw.stage === 'string' ? raw.stage : status,
        progress: clampProgress(raw.progress, status === 'completed' ? 100 : 0),
        message: typeof raw.message === 'string' ? raw.message : '已恢复分轨任务。',
        sourceName: typeof raw.sourceName === 'string'
          ? normalizeSourceName(decodeMultipartFileName(raw.sourceName))
          : '已恢复的音乐素材',
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : directoryStat.birthtime.toISOString(),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : directoryStat.mtime.toISOString(),
        directoryPath,
        sourcePath,
        cancelRequested: Boolean(raw.cancelRequested),
        error: typeof raw.error === 'string' ? raw.error : undefined,
        duration: raw.duration === undefined ? undefined : asFiniteNumber(raw.duration),
        sampleRate: raw.sampleRate === undefined ? undefined : asFiniteNumber(raw.sampleRate, 44_100),
        stems,
        storageStatus: raw.storageStatus === 'temporary' ? 'temporary' : undefined,
        zipUrl: status === 'completed' ? (isCdnUrl(raw.zipUrl) ? String(raw.zipUrl) : `/api/audio/music-separation/jobs/${id}/download`) : undefined,
      };
      jobs.set(jobKey(id), job);
      persistJob(job);
      if (!TERMINAL_STATUSES.has(job.status)) {
        updateJob(job, {
          status: 'failed',
          stage: 'failed',
          progress: 0,
          message: '服务重启导致本次任务中断。',
          error: '本次分轨未完整完成，请重新选择原素材后重试。',
          cancelRequested: false,
        });
      }
      return job;
    } catch (error) {
      logEvent('src/services/musicSeparationServer.ts:476', 'warn', error);
      return null;
    }
  };

  const getJob = (id: string) => {
    if (!currentUserId()) return null;
    return jobs.get(jobKey(id)) || restorePersistedJob(id);
  };

  const publicJob = (job: MusicSeparationJob) => ({
    id: job.id,
    mode: job.mode || 'stems',
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    message: job.message,
    sourceName: job.sourceName,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    queuePosition: job.status === 'queued'
      ? Math.max(1, queue.filter(id => jobs.get(id)?.status === 'queued').indexOf(`${job.owner}:${job.id}`) + 1)
      : 0,
    duration: job.duration,
    sampleRate: job.sampleRate,
    stems: job.stems,
    zipUrl: job.zipUrl,
    storageStatus: job.storageStatus,
    error: job.error,
    canCancel: !TERMINAL_STATUSES.has(job.status),
  });

  const performProbe = async (force = false): Promise<EngineProbe> => {
    if (!force && cachedProbe && cachedProbe.expiresAt > Date.now()) return cachedProbe.value;
    if (!fs.existsSync(pythonPath) || !fs.existsSync(runnerPath)) {
      const value: EngineProbe = {
        installed: false,
        cudaAvailable: false,
        modelCached: false,
        ready: false,
        error: '本地高质量分轨环境尚未安装。',
      };
      cachedProbe = { value, expiresAt: Date.now() + 10_000 };
      return value;
    }

    const value = await new Promise<EngineProbe>((resolve) => {
      execFile(
        pythonPath,
        [runnerPath, '--probe', '--models-dir', modelsDir],
        { timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const event = String(stdout || '')
            .split(/\r?\n/)
            .map(parseRunnerEvent)
            .find(item => item?.type === 'probe');
          if (event) {
            resolve({
              installed: Boolean(event.installed),
              cudaAvailable: Boolean(event.cudaAvailable),
              modelCached: Boolean(event.modelCached),
              ready: Boolean(event.ready),
              packageVersion: typeof event.packageVersion === 'string' ? event.packageVersion : undefined,
              torchVersion: typeof event.torchVersion === 'string' ? event.torchVersion : undefined,
              cudaVersion: typeof event.cudaVersion === 'string' ? event.cudaVersion : undefined,
              gpuName: typeof event.gpuName === 'string' ? event.gpuName : undefined,
              checkpointPath: typeof event.checkpointPath === 'string' ? event.checkpointPath : undefined,
              error: typeof event.error === 'string' ? event.error : undefined,
            });
            return;
          }
          resolve({
            installed: false,
            cudaAvailable: false,
            modelCached: false,
            ready: false,
            error: `运行环境检测失败，请重试：${trimProcessOutput(String(stderr || error?.message || '检测进程没有返回结果。'))}`,
          });
        },
      );
    });
    cachedProbe = { value, expiresAt: Date.now() + 10_000 };
    return value;
  };

  const runProbe = (force = false): Promise<EngineProbe> => {
    if (pendingProbe) return pendingProbe;
    pendingProbe = performProbe(force).finally(() => { pendingProbe = null; });
    return pendingProbe;
  };

  const runFfmpeg = (args: string[]) => new Promise<void>((resolve, reject) => {
    execFile(
      ffmpegBinary,
      args,
      { timeout: 20 * 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        reject(new Error(
          /ENOENT|not recognized|not found/i.test(`${error.message}\n${stderr}`)
            ? '本地 FFmpeg 不可用，无法提取待分轨音频。'
            : `音频预处理失败：${trimProcessOutput(String(stderr || error.message)).split(/\r?\n/).filter(line => line.trim()).slice(-1)[0] || error.message}`,
        ));
      },
    );
  });

  const createZip = (job: MusicSeparationJob) => {
    const zip = new JSZip();
    job.stems.forEach((stem, index) => {
      const filePath = path.resolve(job.directoryPath, 'stems', stem.fileName);
      const fileName = job.mode === 'vocals' && stem.id in VOCAL_DOWNLOAD_LABELS
        ? getVocalDownloadName(job.sourceName, stem.id as keyof typeof VOCAL_DOWNLOAD_LABELS)
        : `${String(index + 1).padStart(2, '0')}_${stem.id}.wav`;
      zip.file(fileName, fs.createReadStream(filePath));
    });
    return zip;
  };

  const generateZip = async (job: MusicSeparationJob, zipPath: string) => {
    const zip = createZip(job);
    await new Promise<void>((resolve, reject) => {
      const output = fs.createWriteStream(zipPath);
      const zipStream = zip.generateNodeStream({
        type: 'nodebuffer',
        streamFiles: true,
        compression: 'STORE',
      });
      zipStream.on('error', reject);
      output.on('error', reject);
      output.on('finish', resolve);
      zipStream.pipe(output);
    });
  };

  const completeVocalResult = async (job: MusicSeparationJob) => {
    const vocal = job.stems.find(stem => stem.id === 'vocals');
    const instrumental = job.stems.find(stem => stem.id === 'instrumental');
    if (!vocal) throw new Error('任务中没有可用的人声轨。');
    if (job.mode === 'vocals' && instrumental) return job;

    const backingStems = job.stems.filter(stem => stem.id !== 'vocals' && stem.id !== 'instrumental');
    if (backingStems.length === 0) throw new Error('任务中没有可用于合成伴奏的轨道，请重新上传原素材。');
    const outputDir = path.resolve(job.directoryPath, 'stems');
    const instrumentalPath = path.resolve(outputDir, 'mixture_instrumental.wav');
    const backingPaths = backingStems.map(stem => path.resolve(outputDir, stem.fileName));
    if (backingPaths.some(filePath => !isPathInside(outputDir, filePath) || !fs.existsSync(filePath))) {
      throw new Error('伴奏轨道文件已失效，请重新上传原素材。');
    }
    const filters = backingStems.map((_, index) => `[${index}:a]`).join('');
    await runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      ...backingPaths.flatMap(filePath => ['-i', filePath]),
      '-filter_complex', `${filters}amix=inputs=${backingStems.length}:duration=longest:normalize=0[out]`,
      '-map', '[out]', '-c:a', 'pcm_f32le', instrumentalPath,
    ]);
    const waveInfo = readWaveInfo(instrumentalPath);
    if (!waveInfo || Math.abs(waveInfo.duration - vocal.duration) > 0.05) {
      throw new Error('伴奏轨生成后无法验证时长，请重新处理原素材。');
    }
    const completedStem: MusicStem = {
      id: 'instrumental',
      name: '伴奏',
      fileName: path.basename(instrumentalPath),
      audioUrl: `/uploads/${encodeURIComponent(path.basename(job.directoryPath))}/stems/${encodeURIComponent(path.basename(instrumentalPath))}`,
      size: fs.statSync(instrumentalPath).size,
      duration: waveInfo.duration,
      sampleRate: waveInfo.sampleRate,
      rmsDb: null,
      peakDb: null,
      waveform: readWaveformPeaks(instrumentalPath, waveInfo),
    };
    // The normal job archives both tracks after packaging. Existing completed jobs can also
    // make a new accompaniment through the recovery endpoint.
    const storage = getMediaStorage();
    let storageStatus = job.storageStatus;
    if (storage && job.status === 'completed') {
      const delivery = await storage.publishForDelivery(job.owner, completedStem.audioUrl);
      completedStem.audioUrl = delivery.url;
      if (delivery.temporary) storageStatus = 'temporary';
    }
    updateJob(job, {
      mode: 'vocals',
      message: job.status === 'completed' ? '本地人声分离完成' : '正在整理人声与伴奏',
      stems: [vocal, completedStem],
      storageStatus,
    });
    return job;
  };

  const runModel = (
    job: MusicSeparationJob,
    inputPath: string,
    outputDir: string,
  ) => new Promise<RunnerEvent>((resolve, reject) => {
    const child = spawn(
      pythonPath,
      [runnerPath, '--input', inputPath, '--output-dir', outputDir, '--models-dir', modelsDir],
      {
        cwd: toolDir,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          BS_ROFORMER_MODELS_PATH: modelsDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    job.childProcess = child;
    let stdoutBuffer = '';
    let stderrTail = '';
    let resultEvent: RunnerEvent | null = null;
    let runnerError = '';
    let settled = false;

    const handleLine = (line: string) => {
      const event = parseRunnerEvent(line);
      if (!event) return;
      if (event.type === 'stage') {
        const stage = typeof event.stage === 'string' ? event.stage : job.stage;
        const status: MusicSeparationStatus = stage === 'analyzing' ? 'analyzing' : 'separating';
        updateJob(job, {
          status,
          stage,
          progress: clampProgress(event.progress, job.progress),
          message: typeof event.message === 'string' ? event.message : job.message,
        });
      } else if (event.type === 'result') {
        resultEvent = event;
      } else if (event.type === 'error') {
        runnerError = typeof event.message === 'string' ? event.message : '';
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      lines.forEach(handleLine);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = trimProcessOutput(stderrTail + chunk);
    });

    const timer = setTimeout(() => {
      child.kill();
      if (!settled) {
        settled = true;
        reject(new Error('高质量分轨超过最大运行时间，任务已停止。'));
      }
    }, timeoutMs);

    child.once('error', (error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      job.childProcess = undefined;
      if (stdoutBuffer) handleLine(stdoutBuffer);
      if (settled) return;
      settled = true;
      if (job.cancelRequested) {
        reject(Object.assign(new Error('任务已取消。'), { code: 'JOB_CANCELLED' }));
      } else if (code !== 0) {
        reject(new Error(runnerError || stderrTail.split(/\r?\n/).filter(Boolean).slice(-1)[0] || '本地模型分轨失败。'));
      } else if (!resultEvent) {
        reject(new Error('本地模型已退出，但没有返回有效的分轨结果。'));
      } else {
        resolve(resultEvent);
      }
    });
  });

  const processJob = async (job: MusicSeparationJob) => {
    const inputDir = path.resolve(job.directoryPath, 'input');
    const outputDir = path.resolve(job.directoryPath, 'stems');
    const normalizedInputPath = path.resolve(inputDir, 'mixture.wav');
    const zipPath = path.resolve(job.directoryPath, `music-stems-${job.id}.zip`);

    try {
      if (job.cancelRequested) throw Object.assign(new Error('任务已取消。'), { code: 'JOB_CANCELLED' });
      await fs.promises.mkdir(inputDir, { recursive: true });
      await fs.promises.mkdir(outputDir, { recursive: true });
      updateJob(job, {
        status: 'preparing',
        stage: 'preparing',
        progress: 6,
        message: '正在提取并标准化音频',
      });
      await runFfmpeg([
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-i', job.sourcePath,
        '-map', '0:a:0',
        '-vn',
        '-sn',
        '-map_metadata', '-1',
        '-ac', '2',
        '-ar', '44100',
        '-c:a', 'pcm_f32le',
        normalizedInputPath,
      ]);
      await fs.promises.unlink(job.sourcePath).catch(() => undefined);
      if (job.cancelRequested) throw Object.assign(new Error('任务已取消。'), { code: 'JOB_CANCELLED' });

      updateJob(job, { status: 'separating', stage: 'separating', progress: 10, message: '正在启动本地分轨模型' });
      const result = await runModel(job, normalizedInputPath, outputDir);
      if (job.cancelRequested) throw Object.assign(new Error('任务已取消。'), { code: 'JOB_CANCELLED' });
      const runnerStems = Array.isArray(result.stems) ? result.stems as RunnerStem[] : [];
      const validIds = new Set<string>(DELIVERABLE_STEMS);
      const stems = runnerStems.flatMap((stem): MusicStem[] => {
        const id = typeof stem.id === 'string' ? stem.id : '';
        const filePath = typeof stem.filePath === 'string' ? path.resolve(stem.filePath) : '';
        if (!validIds.has(id) || !filePath || !isPathInside(outputDir, filePath) || !fs.existsSync(filePath)) return [];
        const fileName = path.basename(filePath);
        const runnerWaveform = normalizeWaveform(stem.waveform);
        const waveInfo = runnerWaveform.length === 0 ? readWaveInfo(filePath) : null;
        return [{
          id,
          name: typeof stem.name === 'string' ? stem.name : id,
          fileName,
          audioUrl: `/uploads/${encodeURIComponent(path.basename(job.directoryPath))}/stems/${encodeURIComponent(fileName)}`,
          size: asFiniteNumber(stem.size, fs.statSync(filePath).size),
          duration: asFiniteNumber(stem.duration),
          sampleRate: asFiniteNumber(stem.sampleRate, 44_100),
          rmsDb: asFiniteNumber(stem.rmsDb, -80),
          peakDb: asFiniteNumber(stem.peakDb, -80),
          waveform: runnerWaveform.length > 0
            ? runnerWaveform
            : waveInfo ? readWaveformPeaks(filePath, waveInfo) : [],
        }];
      });
      if (stems.length === 0) throw new Error('模型没有返回可用的独立轨道。');

      let deliveredStems = stems;
      if (job.mode === 'vocals') {
        updateJob(job, { status: 'analyzing', stage: 'analyzing', progress: 92, message: '正在合成无人声伴奏', stems });
        await completeVocalResult(job);
        if (job.cancelRequested) throw Object.assign(new Error('任务已取消。'), { code: 'JOB_CANCELLED' });
        deliveredStems = job.stems;
        await Promise.all(stems.filter(stem => stem.id !== 'vocals').map(stem =>
          fs.promises.unlink(path.resolve(outputDir, stem.fileName)).catch(() => undefined),
        ));
      }

      updateJob(job, {
        status: 'packaging',
        stage: 'packaging',
        progress: 94,
        message: '正在整理 WAV 轨道与 ZIP',
        duration: asFiniteNumber(result.duration),
        sampleRate: asFiniteNumber(result.sampleRate, 44_100),
        stems: deliveredStems,
      });
      await generateZip(job, zipPath);
      const mediaStorage = getMediaStorage();
      let zipUrl = `/api/audio/music-separation/jobs/${job.id}/download`;
      let temporary = false;
      if (mediaStorage) {
        for (const stem of job.stems) {
          const delivery = await mediaStorage.publishForDelivery(job.owner, stem.audioUrl);
          stem.audioUrl = delivery.url;
          temporary ||= delivery.temporary === true;
        }
        const zip = await mediaStorage.publishForDelivery(job.owner, `/uploads/${path.basename(job.directoryPath)}/${path.basename(zipPath)}`);
        temporary ||= zip.temporary === true;
        if (!zip.temporary) zipUrl = zip.url;
      }
      if (job.cancelRequested) throw Object.assign(new Error('任务已取消。'), { code: 'JOB_CANCELLED' });
      await fs.promises.unlink(normalizedInputPath).catch(() => undefined);
      updateJob(job, {
        status: 'completed',
        stage: 'completed',
        progress: 100,
        message: job.mode === 'vocals' ? '本地人声分离完成' : `高质量分轨完成，共生成 ${stems.length} 条有效轨道`,
        zipUrl,
        storageStatus: temporary ? 'temporary' : undefined,
      });
    } catch (error) {
      const isCancelled = job.cancelRequested || (error as { code?: string })?.code === 'JOB_CANCELLED';
      const failedStage = ({ preparing: '音频预处理', separating: '模型推理', analyzing: '轨道分析', packaging: '打包轨道' } as Record<string, string>)[job.stage] || '分轨处理';
      updateJob(job, isCancelled ? {
        status: 'cancelled',
        stage: 'cancelled',
        progress: 0,
        message: '任务已取消。',
        error: undefined,
      } : {
        status: 'failed',
        stage: job.stage,
        message: `${failedStage}失败。`,
        error: error instanceof Error ? error.message : String(error),
      });
      await fs.promises.unlink(job.sourcePath).catch(() => undefined);
      await fs.promises.unlink(normalizedInputPath).catch(() => undefined);
      await fs.promises.unlink(zipPath).catch(() => undefined);
      logEvent('src/services/musicSeparationServer.ts:858', 'error', error);
    }
  };

  const startNextJob = () => {
    if (activeJobId) return;
    const nextJobId = queue.shift();
    if (!nextJobId) return;
    const job = jobs.get(nextJobId);
    if (!job || job.status !== 'queued' || job.cancelRequested) {
      startNextJob();
      return;
    }
    activeJobId = job.id;
    void processJob(job).finally(() => {
      activeJobId = null;
      startNextJob();
    });
  };

  const storage = multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, getUploadsDir()),
    filename: (_req, file, callback) => {
      callback(null, `music-separation-upload-${randomUUID()}${sanitizeExtension(file.originalname, file.mimetype)}`);
    },
  });
  const upload = multer({ storage, limits: { fileSize: maxUploadBytes } });

  router.get('/engine', async (req, res, next) => {
    try {
      const probe = await runProbe(req.query.refresh === '1');
      return res.json({
        ...probe,
        engine: 'bs-roformer-sw-local',
        model: MODEL_SLUG,
        stemCount: EXPECTED_STEMS.length,
        stems: [...EXPECTED_STEMS],
        concurrency: 1,
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post(['/jobs', '/vocal-jobs'], upload.single('media'), async (req, res, next) => {
    const uploadedPath = req.file?.path;
    let settle: ((success: boolean) => void) | undefined;
    try {
      if (!req.file) return res.status(400).json({ error: '请选择需要分轨的音频或视频。' });
      if (!isSupportedMedia(req.file)) {
        await fs.promises.unlink(req.file.path).catch(() => undefined);
        return res.status(415).json({ error: '文件不是受支持的音频或视频格式。' });
      }
      const mode = req.path.endsWith('/vocal-jobs') || req.body?.mode === 'vocals' ? 'vocals' : 'stems';
      const submittedName = typeof req.body?.originalName === 'string' && req.body.originalName.trim()
        ? req.body.originalName
        : decodeMultipartFileName(req.file.originalname);
      const operationId = typeof req.body?.assistantOperationId === 'string' && JOB_ID_PATTERN.test(req.body.assistantOperationId)
        ? req.body.assistantOperationId : undefined;
      const existingJob = operationId ? getJob(operationId) : undefined;
      if (existingJob) {
        await fs.promises.unlink(req.file.path).catch(() => undefined);
        return res.status(202).json(publicJob(existingJob));
      }
      const owner = currentUserId();
      if (!owner) return res.status(401).json({ error: 'Authentication required' });
      if (queue.length >= 32 || [...jobs.values()].filter(job => job.owner === owner && !TERMINAL_STATUSES.has(job.status)).length >= 2) {
        await fs.promises.unlink(req.file.path).catch(() => undefined);
        return res.status(429).json({ error: 'Task queue full' });
      }
      const probe = await runProbe();
      if (!probe.ready) {
        await fs.promises.unlink(req.file.path).catch(() => undefined);
        const reason = probe.error || (!probe.installed
          ? '本地分轨环境尚未安装。'
          : !probe.cudaAvailable
            ? 'CUDA 不可用，当前高质量方案需要 NVIDIA GPU。'
            : '高质量 6 轨模型尚未下载完成。');
        return res.status(503).json({ code: 'MUSIC_SEPARATION_NOT_READY', error: reason, engine: probe });
      }

      settle = await reservePoints?.(req, res);
      const id = operationId || randomUUID();
      const directoryPath = path.resolve(getUploadsDir(), `music-stems-${id}`);
      if (!isPathInside(getUploadsDir(), directoryPath)) throw new Error('无法创建安全的分轨任务目录。');
      await fs.promises.mkdir(directoryPath, { recursive: true });
      const sourcePath = path.resolve(directoryPath, `source${sanitizeExtension(req.file.originalname, req.file.mimetype)}`);
      await fs.promises.rename(req.file.path, sourcePath);
      const now = new Date().toISOString();
      const job: MusicSeparationJob = {
        id, owner: currentUserId(),
        mode,
        status: 'queued',
        stage: 'queued',
        progress: 0,
        message: activeJobId ? '任务已进入 GPU 串行队列' : '任务已创建，等待本地 GPU',
        sourceName: normalizeSourceName(submittedName),
        createdAt: now,
        updatedAt: now,
        directoryPath,
        sourcePath,
        stems: [],
      };
      jobs.set(jobKey(id), job);
      if (settle) settlements.set(jobKey(id), settle);
      persistJob(job);
      queue.push(jobKey(id));
      startNextJob();
      return res.status(202).json(publicJob(job));
    } catch (error) {
      settle?.(false);
      if (uploadedPath) await fs.promises.unlink(uploadedPath).catch(() => undefined);
      return next(error);
    }
  });

  router.get('/jobs/:id', (req, res) => {
    const job = getJob(req.params.id);
    if (!job) return res.status(404).json({ error: '分轨任务不存在或服务已重启。' });
    return res.json(publicJob(job));
  });

  router.post('/jobs/:id/complete-vocals', async (req, res) => {
    const job = getJob(req.params.id);
    if (!job || job.status !== 'completed') {
      return res.status(404).json({ error: '已完成的分离任务不存在。' });
    }
    let recovery = vocalRecoveries.get(jobKey(job.id));
    if (!recovery) {
      recovery = completeVocalResult(job);
      vocalRecoveries.set(jobKey(job.id), recovery);
    }
    try {
      return res.json(publicJob(await recovery));
    } catch (error) {
      return res.status(422).json({ error: error instanceof Error ? error.message : '伴奏补全失败。' });
    } finally {
      if (vocalRecoveries.get(jobKey(job.id)) === recovery) vocalRecoveries.delete(jobKey(job.id));
    }
  });

  router.delete('/jobs/:id', async (req, res, next) => {
    try {
      const job = getJob(req.params.id);
      if (!job) return res.status(404).json({ error: '分轨任务不存在或服务已重启。' });
      if (TERMINAL_STATUSES.has(job.status)) return res.json(publicJob(job));
      job.cancelRequested = true;
      if (job.status === 'queued') {
        const queueIndex = queue.indexOf(jobKey(job.id));
        if (queueIndex >= 0) queue.splice(queueIndex, 1);
        updateJob(job, { status: 'cancelled', stage: 'cancelled', progress: 0, message: '任务已取消。' });
        await fs.promises.rm(job.directoryPath, { recursive: true, force: true });
      } else {
        updateJob(job, { status: 'cancelling', stage: 'cancelling', message: '正在停止本地模型任务' });
        job.childProcess?.kill();
      }
      return res.json(publicJob(job));
    } catch (error) {
      return next(error);
    }
  });

  router.get('/jobs/:id/stems/:stemId/download', (req, res) => {
    const job = getJob(req.params.id);
    const stemId = req.params.stemId;
    if (!job || job.mode !== 'vocals' || job.status !== 'completed' || !(stemId in VOCAL_DOWNLOAD_LABELS)) {
      return res.status(404).json({ error: '人声分离音轨不存在。' });
    }
    const stem = job.stems.find(item => item.id === stemId);
    if (!stem) return res.status(404).json({ error: '人声分离音轨不存在。' });
    if (isCdnUrl(stem.audioUrl)) return res.redirect(302, stem.audioUrl);
    const filePath = path.resolve(job.directoryPath, 'stems', stem.fileName);
    if (!isPathInside(job.directoryPath, filePath) || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: '音轨文件已失效，请重新处理。' });
    }
    return res.download(filePath, getVocalDownloadName(job.sourceName, stemId as keyof typeof VOCAL_DOWNLOAD_LABELS));
  });

  router.get('/jobs/:id/download', (req, res, next) => {
    const job = getJob(req.params.id);
    if (!job || job.status !== 'completed') return res.status(404).json({ error: '分轨压缩包尚未生成。' });
    if (isCdnUrl(job.zipUrl)) return res.redirect(302, job.zipUrl!);
    const zipPath = path.resolve(job.directoryPath, `music-stems-${job.id}.zip`);
    if (!isPathInside(job.directoryPath, zipPath) || !fs.existsSync(zipPath)) {
      return res.status(404).json({ error: '分轨压缩包已失效，请重新处理。' });
    }
    const baseName = getDownloadBaseName(job.sourceName);
    if (job.mode === 'vocals') {
      res.attachment(`${baseName}_人声分离.zip`);
      const zipStream = createZip(job).generateNodeStream({
        type: 'nodebuffer',
        streamFiles: true,
        compression: 'STORE',
      });
      zipStream.on('error', next);
      return zipStream.pipe(res);
    }
    return res.download(zipPath, `${baseName}_stems.zip`);
  });

  return router;
}
