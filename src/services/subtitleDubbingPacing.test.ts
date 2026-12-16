import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitSubtitleSpeech, paceSubtitleDubbing } from './subtitleDubbingPacing';

const defaults = { start: 0, subtitleEnd: 2, nextSubtitleStart: 2, videoEnd: 10, sourceDuration: 2, manualSpeed: 1 };

test('long subtitle retains the normal rate, and a slightly short read can be slowed gently', () => {
  assert.deepEqual(paceSubtitleDubbing({ ...defaults, subtitleEnd: 4, nextSubtitleStart: 4 }), { autoSpeed: 1, duration: 2, clipped: false });
  assert.deepEqual(paceSubtitleDubbing({ ...defaults, sourceDuration: 1.9 }), { autoSpeed: .95, duration: 2, clipped: false });
});

test('dense subtitles can accelerate modestly and borrow only the available gap', () => {
  assert.deepEqual(paceSubtitleDubbing({ ...defaults, sourceDuration: 2.4 }), { autoSpeed: 1.2, duration: 2, clipped: false });
  assert.deepEqual(paceSubtitleDubbing({ ...defaults, sourceDuration: 3, nextSubtitleStart: 3 }), { autoSpeed: 1.25, duration: 2.4, clipped: false });
  assert.deepEqual(paceSubtitleDubbing({ ...defaults, sourceDuration: 3 }), { autoSpeed: 1.25, duration: 2, clipped: true });
});

test('the final short cue stays at normal speed, with a warning if the picture itself ends early', () => {
  const cue = { ...defaults, start: 7, subtitleEnd: 7.4, nextSubtitleStart: undefined };
  assert.deepEqual(paceSubtitleDubbing(cue), { autoSpeed: 1, duration: 2, clipped: false });
  assert.deepEqual(paceSubtitleDubbing({ ...cue, videoEnd: 8 }), { autoSpeed: 1, duration: 1, clipped: true });
});

test('a tight subtitle uses the existing speech, trims measured silence, then fits without cutting words', () => {
  const samples = new Float32Array(4240);
  samples.fill(.3, 0, 1950);
  samples.fill(.2, 2140, 4010);
  const fit = fitSubtitleSpeech([samples], 1000, 2.5, 1.25);
  assert.ok(fit?.changed);
  assert.deepEqual(fit.channels[0].filter(sample => sample > .012), samples.filter(sample => sample > .012));
  const pacing = paceSubtitleDubbing({ ...defaults, subtitleEnd: 2.5, nextSubtitleStart: 2.5, sourceDuration: fit.duration, allowSpeechFit: true });
  assert.ok(pacing && pacing.autoSpeed > 1.25 && pacing.autoSpeed <= 1.6);
  assert.equal(pacing.clipped, false);
  assert.equal(pacing.duration, 2.5);
});
