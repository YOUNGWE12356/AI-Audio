export const createSemanticAnalysisClip = (buffer: AudioBuffer, maxSeconds = 36, targetSampleRate = 16000) => {
  const segmentCount = buffer.duration > maxSeconds ? 3 : 1;
  const totalDuration = Math.min(buffer.duration, maxSeconds);
  const segmentDuration = Math.max(totalDuration / segmentCount, 1 / targetSampleRate);
  const segmentStarts = segmentCount === 1
    ? [0]
    : [
        0,
        Math.max(0, (buffer.duration - segmentDuration) / 2),
        Math.max(0, buffer.duration - segmentDuration),
      ];
  const frameCount = Math.max(1, Math.floor(totalDuration * targetSampleRate));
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
    const outputSeconds = index / targetSampleRate;
    const segmentIndex = Math.min(segmentStarts.length - 1, Math.floor(outputSeconds / segmentDuration));
    const segmentOffsetSeconds = outputSeconds - segmentIndex * segmentDuration;
    const sourceSeconds = segmentStarts[segmentIndex] + segmentOffsetSeconds;
    const sourceIndex = Math.min(buffer.length - 1, Math.floor(sourceSeconds * buffer.sampleRate));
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
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
