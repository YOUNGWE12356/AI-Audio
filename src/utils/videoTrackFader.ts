export const VIDEO_TRACK_FADER_UNITY = 0.8;
export const VIDEO_TRACK_FADER_MAX = VIDEO_TRACK_FADER_UNITY * 10 ** (6 / 20);

export function normalizeVideoTrackFader(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(VIDEO_TRACK_FADER_MAX, value))
    : VIDEO_TRACK_FADER_UNITY;
}

export function videoTrackFaderToGain(value: unknown) {
  return normalizeVideoTrackFader(value) / VIDEO_TRACK_FADER_UNITY;
}

// Keep 0 dB at 80% of the slider travel, independent of the gain above unity.
export function videoTrackFaderToSlider(value: number) {
  return value <= VIDEO_TRACK_FADER_UNITY ? value : VIDEO_TRACK_FADER_UNITY
    + (value - VIDEO_TRACK_FADER_UNITY) * (1 - VIDEO_TRACK_FADER_UNITY) / (VIDEO_TRACK_FADER_MAX - VIDEO_TRACK_FADER_UNITY);
}

export function videoTrackSliderToFader(position: number) {
  return position <= VIDEO_TRACK_FADER_UNITY ? position : VIDEO_TRACK_FADER_UNITY
    + (position - VIDEO_TRACK_FADER_UNITY) * (VIDEO_TRACK_FADER_MAX - VIDEO_TRACK_FADER_UNITY) / (1 - VIDEO_TRACK_FADER_UNITY);
}
