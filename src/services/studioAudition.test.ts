import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StudioAudition } from './studioAudition';
import type { RenderClip } from './studioExport';

const speech: RenderClip = { audioUrl: '/uploads/line.wav', startTime: 35.25, duration: 2, speed: 1.485,
  sourceOffset: .12, volume: 1, trackType: 'dubbing', trackPan: 0, fadeIn: 0, fadeOut: 0 };

test('waveform, solo, selection and mix seek share tempo-correct audio on the subtitle clock', async t => {
  const requests: Array<{ url: string; body?: string }> = [];
  const starts: Array<{ rate: number; offset: number; buffer: AudioBuffer }> = [];
  const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {} });
  class Context {
    currentTime = 0;
    async resume() {}
    async close() {}
    async decodeAudioData() { return { duration: 2 }; }
    createGain() { return { gain: param(), connect: (next: unknown) => next }; }
    createStereoPanner() { return { ...this.createGain(), pan: param() }; }
    createDynamicsCompressor() { return { ...this.createGain(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }; }
    createBufferSource() {
      return { ...this.createGain(), buffer: null as AudioBuffer | null, playbackRate: param(), stop() {}, disconnect() {},
        start(_time: number, offset: number) { starts.push({ rate: this.playbackRate.value, offset, buffer: this.buffer! }); } };
    }
  }
  const mocks = { AudioContext: Context, OfflineAudioContext: Context, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    async fetch(url: string, options: { body?: string }) {
      requests.push({ url, body: options.body });
      return new Response(new ArrayBuffer(1));
    } };
  for (const [name, value] of Object.entries(mocks)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else Reflect.deleteProperty(globalThis, name); });
  }
  const player = new StudioAudition([{ clip: { id: 'line', name: 'voice' }, render: speech }], 45,
    { line: { start: .25, end: 1.75, fadeIn: .1, fadeOut: .1 } }, () => {});
  const [wave, repeated] = await Promise.all([player.load(speech), player.load({ ...speech, startTime: 0 })]);
  assert.equal(wave.offset, 0);
  assert.equal(wave.audio, repeated.audio);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  player.play('line'); await flush();
  player.play('line', .75); await flush();
  player.toggleMix(); await flush();
  player.seek(36.5); await flush();
  assert.deepEqual(starts.map(s => s.offset), [.25, .75, .25, 1.25]);
  assert.ok(starts.every(s => s.buffer === wave.audio && s.rate === 1));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/video/production/audition');
  assert.deepEqual(JSON.parse(requests[0].body!), { audioUrl: speech.audioUrl, duration: 2, speed: 1.485, sourceOffset: .12 });
  for (const change of [{ speed: .9 }, { sourceOffset: .22 }, { duration: 1 }]) {
    assert.notEqual((await player.load({ ...speech, ...change })).audio, wave.audio);
  }
  const plain = await player.load({ ...speech, speed: 1 });
  assert.equal(plain.offset, .12);
  const loop = await player.load({ ...speech, loop: true });
  assert.equal(loop.offset, 0);
  assert.equal(plain.audio, loop.audio);
  assert.equal(requests.length, 5);
  assert.equal(requests.at(-1)?.url, speech.audioUrl);
  player.dispose();
});
