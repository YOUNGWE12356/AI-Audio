import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { soundWindows, type SoundWindow } from './listeningParts';
import { supportsDesignAudio } from './aiGateway';
const run = promisify(execFile);

// Paths must already be resolved inside the caller's upload area. Never accept a URL.
export async function extractSoundtrack(binary: string, file: string, start: number, end: number, signal?: AbortSignal) {
  const windows: SoundWindow[] = [];
  if (!supportsDesignAudio()) return windows;
  for (const range of soundWindows(start, end)) {
    try {
      const { stdout } = await run(binary, ['-nostdin','-loglevel','error','-protocol_whitelist','file,pipe',
        '-format_whitelist','mp3,wav,ogg,mov,flac,aac,matroska,webm,avi,asf,mpeg,mpegts,aiff',
        '-ss', String(range.start), '-i', file, '-map', '0:a:0','-vn','-t', String(range.end - range.start),
        '-ar','16000','-ac','1','-f','s16le','pipe:1'], { encoding: 'buffer', windowsHide: true, timeout: 90000, maxBuffer: 1200 * 32000, signal });
      if (!stdout.length) continue;
      const header = Buffer.alloc(44);
      header.write('RIFF'); header.writeUInt32LE(stdout.length + 36, 4); header.write('WAVEfmt ', 8);
      header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
      header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(stdout.length, 40);
      windows.push({ start: range.start, data: Buffer.concat([header, stdout]).toString('base64') });
    } catch (error: any) {
      signal?.throwIfAborted();
      if (/matches no streams|does not contain any stream/i.test(error.stderr?.toString())) return [];
      throw Object.assign(new Error('原声音轨解码失败，请检查媒体格式。'), { status: 422 });
    }
  }
  return windows;
}
