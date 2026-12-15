export const MAX_LISTEN_SECONDS = 1200;
export const createSemanticAnalysisClip = (buffer: AudioBuffer, maxSeconds = MAX_LISTEN_SECONDS, targetSampleRate = 16000) => {
  if (!Number.isFinite(buffer.duration) || buffer.duration <= 0 || buffer.duration > Math.min(maxSeconds, MAX_LISTEN_SECONDS)) {
    throw new Error('单份音频直读支持最长 20 分钟，请分段后分析。');
  }
  const frameCount = Math.max(1, Math.floor(buffer.duration * targetSampleRate));
  const wavBuffer = new ArrayBuffer(44 + frameCount * 2);
  const view = new DataView(wavBuffer);
  const writeString = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + frameCount * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, frameCount * 2, true);

  const channels = Array.from(
    { length: Math.min(buffer.numberOfChannels, 2) },
    (_, index) => buffer.getChannelData(index),
  );
  for (let index = 0; index < frameCount; index += 1) {
    const sourceIndex = Math.min(buffer.length - 1, Math.floor(index * buffer.sampleRate / targetSampleRate));
    const sample = channels.reduce((sum, channel) => sum + (channel[sourceIndex] || 0), 0)
      / Math.max(channels.length, 1);
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7FFF, true);
  }

  return new Blob([view], { type: 'audio/wav' });
};

// Use the same bounded PCM representation for browser and MCP design requests.
export async function createDesignAudioPreview(buffer: AudioBuffer) {
  const bytes = new Uint8Array(await createSemanticAnalysisClip(buffer).arrayBuffer());
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
