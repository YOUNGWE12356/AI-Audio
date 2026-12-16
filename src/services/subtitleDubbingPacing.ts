const MIN_AUTO_SPEECH_RATE = 0.9;
const MAX_AUTO_SPEECH_RATE = 1.25;
const MAX_FIT_SPEECH_RATE = 1.6;

/** Trim audio padding and shorten only measured pauses, keeping the original spoken samples. */
export function fitSubtitleSpeech(channels: readonly Float32Array[], sampleRate: number, available: number, targetSpeed: number) {
  const length = channels[0]?.length ?? 0;
  if (!length || sampleRate <= 0 || available <= 0 || targetSpeed <= 0) return null;
  const windowSize = Math.max(1, Math.round(.01 * sampleRate));
  const quiet = (start: number, end: number) => channels.every(channel => {
    for (let i = start; i < end; i++) if (Math.abs(channel[i]) > .012) return false;
    return true;
  });
  const cuts: Array<{ start: number; end: number }> = [];
  const edgePad = 4 * windowSize;
  let quietStart = 0;
  const keepPause = 7 * windowSize;
  for (let start = 0; start < length; start += windowSize) {
    if (quiet(start, Math.min(length, start + windowSize))) {
      if (quietStart < 0) quietStart = start;
    } else if (quietStart >= 0) {
      if (quietStart === 0 && start > edgePad) cuts.push({ start: 0, end: start - edgePad });
      else if (start - quietStart >= 11 * windowSize) {
        const chunk = Math.floor(keepPause / 2);
        cuts.push({ start: quietStart + chunk, end: start - (keepPause - chunk) });
      }
      quietStart = -1;
    }
  }
  if (quietStart === 0) return null;
  if (quietStart > 0 && length - quietStart > edgePad) cuts.push({ start: quietStart + edgePad, end: length });
  const removable = cuts.reduce((sum, cut) => sum + cut.end - cut.start, 0);
  const budget = Math.min(removable, Math.max(0, length - Math.floor(available * targetSpeed * sampleRate)));
  if (budget === 0) return { channels, duration: length / sampleRate, changed: false };
  const output = channels.map(channel => {
    let cursor = 0;
    let written = 0;
    let remaining = budget;
    const samples = new Float32Array(length - budget);
    for (const cut of cuts) {
      if (remaining <= 0) break;
      const remove = Math.min(remaining, cut.end - cut.start);
      const start = cut.end === length ? cut.end - remove : cut.start;
      samples.set(channel.subarray(cursor, start), written);
      written += start - cursor;
      cursor = start + remove;
      remaining -= remove;
    }
    samples.set(channel.subarray(cursor), written);
    return samples;
  });
  return { channels: output, duration: (length - budget) / sampleRate, changed: budget > 0 };
}

export function paceSubtitleDubbing(input: {
  start: number;
  subtitleEnd: number;
  nextSubtitleStart?: number;
  videoEnd: number;
  sourceDuration: number;
  manualSpeed: number;
  allowSpeechFit?: boolean;
}) {
  const { start, subtitleEnd, nextSubtitleStart, videoEnd, sourceDuration, manualSpeed } = input;
  const hasNext = nextSubtitleStart !== undefined && nextSubtitleStart > start && nextSubtitleStart < videoEnd;
  const available = (hasNext ? nextSubtitleStart : videoEnd) - start;
  const subtitleDuration = Math.min(subtitleEnd - start, available);
  if (!(sourceDuration > 0 && Number.isFinite(sourceDuration) && manualSpeed > 0 && subtitleDuration > 0)) return null;

  const naturalDuration = sourceDuration / manualSpeed;
  let autoSpeed = 1;
  // The final cue keeps normal delivery and can continue after the caption goes away.
  if (hasNext && naturalDuration > subtitleDuration) {
    // Borrow a gap before the next cue if an exact fit would require too much acceleration.
    const target = Math.min(available, Math.max(subtitleDuration, naturalDuration / MAX_AUTO_SPEECH_RATE));
    autoSpeed = naturalDuration / target;
  } else if (hasNext && naturalDuration / subtitleDuration >= MIN_AUTO_SPEECH_RATE) {
    autoSpeed = naturalDuration / subtitleDuration;
  }
  autoSpeed = Math.min(MAX_AUTO_SPEECH_RATE, autoSpeed);
  if (input.allowSpeechFit && naturalDuration / autoSpeed > available) {
    autoSpeed = Math.min(MAX_FIT_SPEECH_RATE, naturalDuration / available);
  }
  const effectiveSpeed = Math.min(4, autoSpeed * manualSpeed);
  const fittedDuration = sourceDuration / effectiveSpeed;
  return { autoSpeed, duration: Math.min(fittedDuration, available), clipped: fittedDuration - available > 0.015 };
}
