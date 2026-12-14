import { soundWindows, type SoundWindow } from './listeningParts';
import { decodeAudioFile } from './audioAnalysisClient';
import { createDesignAudioPreview } from '../utils/audioPreview';

export async function prepareSoundtrack(file: File, start = 0, end = Infinity): Promise<SoundWindow[]> {
  if (file.size > 80 * 1024 * 1024) throw new Error('长视频请使用服务器解码。');
  const buffer = await decodeAudioFile(file, 16000);
  const rate = buffer.sampleRate;
  const windows = soundWindows(start, Math.min(end, buffer.duration));
  return Promise.all(windows.map(async range => {
    const offset = Math.round(range.start * rate);
    const length = Math.min(buffer.length - offset, Math.round((range.end - range.start) * rate));
    const slice = { sampleRate: rate, duration: length / rate, length, numberOfChannels: buffer.numberOfChannels,
      getChannelData: (n: number) => buffer.getChannelData(n).subarray(offset, offset + length) } as AudioBuffer;
    return { start: range.start, data: await createDesignAudioPreview(slice) };
  }));
}
