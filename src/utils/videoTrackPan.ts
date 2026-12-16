export function normalizeVideoTrackPan(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

/** StereoPanner's equal-power stereo matrix, applied after the input is converted to stereo. */
export function buildVideoTrackPanFilter(value: unknown): string {
  const pan = normalizeVideoTrackPan(value);
  if (!pan) return '';
  const angle = Math.abs(pan) * Math.PI / 2;
  const cross = Math.sin(angle).toFixed(6);
  const side = Math.cos(angle).toFixed(6);
  return pan < 0
    ? `,pan=stereo|c0=c0+${cross}*c1|c1=${side}*c1`
    : `,pan=stereo|c0=${side}*c0|c1=c1+${cross}*c0`;
}
