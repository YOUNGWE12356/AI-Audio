import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import ffmpeg from 'ffmpeg-static';
import { sanitizeResponse } from './serverSecurity';
import type { VideoProductionPlan, VideoSoundLayer } from './videoProductionPlan';
import { createVideoProductionRouter } from './videoProductionServer';
import { studioSoundFilter } from './studioSfxReview';
import type { ProductionRun } from './videoProductionWorkflow';

test('two local previews share a running receipt and claim an abandoned attempt only once', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'production-previews-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const receipt = path.join(directory, 'production-job-shared.json');
  const plan = { schemaVersion: 1, videoDuration: 3, timingBasis: '动作', soundDirection: '游戏反馈',
    scope: { music: false, soundEffects: true, voiceOver: false, originalAudio: true }, phases: [{ start: 0, end: 3, focus: '气泡' }],
    events: [{ eventId: 'one', picture: '出现气泡', layers: [{ layerId: 'pop', trackType: 'sfx', priority: 'core', role: '气泡',
      attack: 1, hit: null, actionEnd: 2, tailEnd: 2, requirement: '气泡破裂的声音', exclude: [] }] }] };
  let batches = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  t.after(finish);
  app.use(express.json());
  app.post('/api/ai/sfx-batch/search-batches', async (_req, res) => {
    batches++;
    await gate;
    res.status(403).json({});
  });
  for (const name of ['a', 'b']) app.use(`/${name}`, createVideoProductionRouter({ port: address.port, origin: base,
    owner: () => 'test', directory: () => directory, ffmpeg: '', resolveVideo: async () => ({ videoPath: 'video.mp4' }),
    resolveMedia: () => assert.fail(), generate: async () => assert.fail() }));
  const post = (name: string, retryAttempt: number) => fetch(`${base}/${name}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'shared', plan, layerIds: ['pop'], note: '', mode: 'auto', videoName: 'video.mp4', retryAttempt }) });
  const read = async (name: string) => (await fetch(`${base}/${name}/jobs/shared`)).json();
  const legacy = { requestId: 'shared', status: 'running', layers: [{ layerId: 'pop', status: 'running' }], note: '' };
  await fs.writeFile(receipt, JSON.stringify(legacy));
  assert.equal((await read('b')).status, 'running');
  await fs.utimes(receipt, 1, 1);
  assert.equal((await read('a')).layers[0].code, 'VIDEO_PRODUCTION_INTERRUPTED');
  await fs.writeFile(receipt, JSON.stringify({ ...legacy, workerPid: 2147483647 }));
  assert.equal((await read('b')).status, 'failed');
  const starts = await Promise.all([post('a', 1), post('b', 1)]);
  assert.deepEqual(starts.map(s => s.status).sort(), [200, 202]);
  const other = starts[0].status === 202 ? 'b' : 'a';
  const live = await read(other);
  assert.equal(live.status, 'running');
  assert.equal(live.workerPid, undefined);
  const duplicate = await post(other, 2);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).attempt, 1);
  finish();
  for (let i = 0; i < 100 && (await read(other)).status === 'running'; i++) await delay(20);
  assert.equal((await read(other)).status, 'completed');
  assert.equal(batches, 1);
});

test('picture jobs shorten search hints, survive a layer failure and a transient receipt lock, and can reuse prior assets', async t => {
  assert.ok(ffmpeg);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'video-production-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const wave = Buffer.alloc(44 + 16000 * 2);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(16000, 24); wave.writeUInt32LE(32000, 28); wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 0; i < 12000; i++) wave.writeInt16LE(Math.round(9000 * Math.sin(i / 8) * (1 - i / 12000)), 44 + i * 2);
  await fs.writeFile(path.join(directory, 'sample.wav'), wave);

  const app = express();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const originalRename = fs.rename;
  let renameBlocked = false;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (!renameBlocked && String(to).endsWith('production-job-first.json')) {
      renameBlocked = true;
      throw Object.assign(new Error('test fixture: temporary file lock'), { code: 'EPERM' });
    }
    return originalRename(from, to);
  });
  app.use(express.json());
  const preparation: Array<Record<string, unknown>> = [];
  let generationCalls = 0;
  let searchError = 0;
  let failFireGeneration = true;
  let rejectScorePrompt = false;
  let exhausted = false;
  let scoreCalls = 0;
  let approvals = [1];
  let listens = 0;
  let capturedIds: string[] = [];
  let reviewFailure = 0;
  const scorePrompt = `${'Use restrained medieval strings in a dark hall. '.repeat(8)}At 1.2 seconds, thin the texture so the iron-chain strike stays clear. Let the phrase decay naturally.`;
  app.post('/api/video/generate-clip', (req, res) => {
    scoreCalls++;
    assert.equal(req.get('x-video-production-call'), 'fixture-only');
    assert.equal(req.body.trackType, 'bgm');
    assert.equal(req.body.prompt, scorePrompt);
    assert.equal(req.body.preserveArrangement, true);
    return res.json({ audioUrl: '/uploads/sample.wav' });
  });
  const batches: string[][] = [];
  app.post('/api/ai/sfx-batch/search-batches', (req, res) => {
    batches.push(req.body.itemIds);
    res.json({ batchId: 'test-batch' });
  });
  app.post('/api/ai/sfx-batch/search-query', (req, res) => {
    preparation.push(req.body);
    res.json({ searchQuery: req.body.searchQuery || 'fire crackle', generationPrompt: 'Brazier fire in a great hall' });
  });
  app.post('/api/ai/sfx-batch/search', (req, res) => {
    if (searchError) return res.status(searchError).json({ error: 'search failed' });
    if (req.body.query === 'explosion') return res.json({ items: [
      { id: 'vocal', title: 'mouth, foley, cartoon, animation, human, punch, explosion' },
      { id: 'toon', title: 'Bomb, Explosion, Cartoon' },
      { id: 'first', title: 'Explosion one' }, { id: 'second', title: 'Explosion two' },
    ] });
    return res.json({ items: req.body.query === 'fire crackle' ? [] : [{ id: 'chain', title: 'Iron chain' }] });
  });
  const capture = 'batch_sfx_7df991e6-01eb-419a-a9ba-e237366e7b63.wav';
  await fs.copyFile(path.join(directory, 'sample.wav'), path.join(directory, capture));
  app.post('/api/ai/sfx-batch/capture', (req, res) => {
    capturedIds.push(req.body.id);
    res.json({ url: `/uploads/${capture}` });
  });
  app.post('/api/ai/elevenlabs/sound-effect', (_req, res) => {
    generationCalls++;
    if (failFireGeneration) return res.status(502).json({ error: 'private upstream details' });
    return res.type('wav').send(wave);
  });
  app.use('/production', (_req, res, next) => {
    const json = res.json.bind(res);
    res.json = body => json(sanitizeResponse(body));
    next();
  }, createVideoProductionRouter({ port: address.port, origin: base, ffmpeg, usageToken: 'fixture-only',
    owner: () => 'test-owner', directory: () => directory,
    resolveVideo: async () => ({ videoPath: path.join(directory, 'video.mp4') }),
    resolveMedia: url => ({ filePath: path.join(directory, path.basename(String(url))) }),
    generate: async request => {
      if (exhausted) throw Object.assign(new Error('fixture'), { code: 'COMPANY_POINTS_EXCEEDED', status: 429 });
      if (request.audioWav) {
        listens++;
        if (reviewFailure) throw Object.assign(new Error('audio review unavailable'), { status: reviewFailure });
        assert.equal(request.audioWav.toString('ascii', 0, 4), 'RIFF');
        assert.equal(request.audioWav.readUInt32LE(40), request.audioWav.length - 44);
        assert.ok(request.audioWav.subarray(44).some(v => v));
        return { modelVersion: 'fixture', text: JSON.stringify({ accepted: approvals }) };
      }
      assert.match(String(request.contents), /铁链收紧/);
      assert.match(String(request.contents), /"seconds":1\.2/);
      assert.match(String(request.contents), /中世纪暗色弦乐/);
      return { modelVersion: 'gpt-6.2-sol', text: JSON.stringify({ prompt: rejectScorePrompt ? '阴暗配乐' : scorePrompt }) };
    },
  }));
  const sfx = (layerId: string, role: string, searchQuery?: string): VideoSoundLayer => ({
    layerId, role, trackType: 'sfx', priority: 'core', attack: 1, hit: 1.2, actionEnd: 1.5, tailEnd: 2.2,
    searchQuery, requirement: `${role}，保留材质和自然余响。`, exclude: ['音乐'],
  });
  const fire = sfx('fire', '火盆', 'large indoor fire crackle');
  const chain = sfx('chain', '铁链', 'iron chain');
  const tail = { ...sfx('tail', '铁链余响'), attack: 1.5, hit: null, actionEnd: 1.6, sourceLayerId: 'chain' };
  const score: VideoSoundLayer = { ...sfx('score', '配乐'), trackType: 'bgm', attack: 0, hit: null, tailEnd: 3,
    requirement: '使用中世纪暗色弦乐，铁链收紧时留白，尾音自然。' };
  const plan: VideoProductionPlan = { schemaVersion: 1, videoDuration: 3,
    scope: { music: true, soundEffects: true, voiceOver: false, originalAudio: false },
    soundDirection: '城堡内的动作音效', timingBasis: '画面', phases: [{ start: 0, end: 3, focus: '铁链' }],
    events: [{ eventId: 'castle', picture: '火盆燃烧，铁链收紧。', layers: [fire, chain, tail, score].map(layer => {
      if (!layer.searchQuery) delete layer.searchQuery;
      return layer;
    }) }],
  };
  const submit = async (requestId: string, layerIds: string[], sourceByLayer?: Record<string, string>, mode = 'auto') => {
    const response = await fetch(`${base}/production/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, layerIds, plan, sourceByLayer, mode, note: '', videoName: 'video.mp4' }),
    });
    assert.equal(response.status, 202, await response.text());
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = await fetch(`${base}/production/jobs/${requestId}`);
      assert.equal(status.status, 200);
      const run = await status.json() as ProductionRun;
      if (run.status !== 'running') return run;
      await delay(25);
    }
    assert.fail('production job did not finish');
  };
  const first = await submit('first', ['fire', 'chain', 'tail']);
  assert.ok(renameBlocked);
  assert.equal(first.layers[0].code, 'VIDEO_PRODUCTION_SFX_FAILED');
  assert.match(first.layers[0].message ?? '', /本层音效未能制作完成/);
  assert.deepEqual(first.layers.map(layer => layer.status), ['failed', 'completed', 'completed']);
  assert.equal(preparation[0].searchQuery, '');
  assert.equal(preparation[0].keywords, 'large indoor fire crackle');
  assert.match(String(preparation[0].description), /火盆.*材质/);
  assert.equal(preparation[1].searchQuery, 'iron chain');
  assert.equal(first.layers[2].assets?.[0].method, 'derived');
  assert.equal(first.layers[1].assets?.[0].url, `/uploads/${capture}`);
  assert.equal((await fs.readdir(directory)).filter(file => file.startsWith('production_')).length, 1);

  failFireGeneration = false;
  const retried = await submit('retry', ['fire', 'tail'], { chain: first.layers[1].assets![0].id });
  assert.deepEqual(retried.layers.map(layer => [layer.layerId, layer.status]), [['fire', 'completed'], ['tail', 'completed']]);
  assert.equal(retried.layers[1].assets?.[0].sourceAssetId, first.layers[1].assets?.[0].id);
  assert.equal(generationCalls, 2);
  assert.equal(retried.layers[0].assets?.[0].method, 'ai_generation');
  const legacy = await submit('legacy', ['chain'], undefined, 'generate');
  assert.equal(legacy.layers[0].assets?.[0].method, 'online_search');
  assert.equal(preparation.at(-1)?.intentMode, 'auto');
  assert.equal((await submit('only-search', ['fire'], undefined, 'search')).layers[0].code, 'VIDEO_PRODUCTION_NO_MATCHES');
  assert.equal(generationCalls, 2);
  searchError = 503;
  assert.equal((await submit('search-down', ['chain'])).layers[0].assets?.[0].method, 'ai_generation');
  assert.equal(generationCalls, 3);
  searchError = 403;
  assert.equal((await submit('no-access', ['chain'])).layers[0].code, 'VIDEO_PRODUCTION_FORBIDDEN');
  assert.equal(generationCalls, 3);
  assert.equal((await submit('score', ['score'])).layers[0].status, 'completed');
  rejectScorePrompt = true;
  const failedScore = await submit('invalid-score', ['score']);
  assert.equal(failedScore.layers[0].code, 'VIDEO_PRODUCTION_SCORE_PROMPT_FAILED');
  exhausted = true;
  const noPoints = await submit('no-points', ['score']);
  assert.equal(noPoints.layers[0].code, 'COMPANY_POINTS_EXCEEDED');
  assert.match(noPoints.layers[0].message!, /积分不足/);
  exhausted = false;
  assert.equal(scoreCalls, 1);

  // A pre-upgrade receipt contains no attempt number and was missing its score.
  rejectScorePrompt = false;
  searchError = 0;
  delete first.attempt;
  await fs.writeFile(path.join(directory, 'production-job-first.json'), JSON.stringify(first));
  const retry = (retryAttempt: number) => fetch(`${base}/production/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'first', retryAttempt, plan, layerIds: ['chain', 'fire', 'tail', 'score'], mode: 'auto', note: '', videoName: 'video.mp4' }) });
  const before = generationCalls;
  assert.equal((await retry(0)).status, 200);
  const responses = await Promise.all([retry(1), retry(1)]);
  assert.equal(responses.filter(r => r.status === 202).length, 1);
  for (let i = 0; i < 200; i++) {
    const run = await (await fetch(`${base}/production/jobs/first`)).json() as ProductionRun;
    if (run.status === 'running') { assert.ok(i < 199, 'retry timed out'); await delay(25); continue; }
    assert.deepEqual(run.layers.map(row => row.status), Array(4).fill('completed'));
    assert.deepEqual(run.layers.find(row => row.layerId === 'chain')?.assets, first.layers[1].assets);
    assert.deepEqual(run.layers.find(row => row.layerId === 'tail')?.assets, first.layers[2].assets);
    assert.equal(run.attempt, 1);
    break;
  }
  assert.equal((await retry(1)).status, 200);
  assert.equal((await retry(2)).status, 200);
  assert.deepEqual(batches.at(-1), ['fire']);
  assert.equal(generationCalls, before + 1);
  assert.equal(scoreCalls, 2);

  const boom = { ...sfx('boom', '爆炸', 'explosion'), requirement: '真实爆炸，不要人声拟音', exclude: ['口技'] };
  plan.events[0].layers.push(boom);
  assert.equal(studioSoundFilter({ ...boom, requirement: '用口技模仿爆炸', exclude: [] })('Mouth Foley Explosion'), true);
  assert.equal(studioSoundFilter({ ...boom, requirement: '卡通爆炸' })('Mouth Foley Explosion'), false);
  assert.equal(studioSoundFilter({ ...boom, requirement: '卡通爆炸' })('Explosion Cartoon'), true);
  assert.equal(studioSoundFilter(boom)('Foley - Iron chain'), true);
  capturedIds = [];
  const baseline = generationCalls, heard = listens;
  approvals = [2];
  const accepted = await submit('listened', ['boom']);
  assert.deepEqual(capturedIds, ['first', 'second']);
  assert.equal(listens, heard + 1);
  assert.equal(accepted.layers[0].assets?.length, 1);
  assert.equal(accepted.layers[0].assets?.[0].name, '爆炸_2.wav');
  approvals = [3];
  assert.equal((await submit('bad-review', ['boom'])).layers[0].code, 'VIDEO_PRODUCTION_REVIEW_FAILED');
  reviewFailure = 504;
  assert.equal((await submit('review-timeout', ['boom'])).layers[0].code, 'VIDEO_PRODUCTION_REVIEW_FAILED');
  reviewFailure = 429;
  assert.equal((await submit('review-limited', ['boom'])).layers[0].code, 'VIDEO_PRODUCTION_LIMITED');
  reviewFailure = 0;
  approvals = [];
  assert.equal((await submit('search-review', ['boom'], undefined, 'search')).layers[0].code, 'VIDEO_PRODUCTION_NO_MATCHES');
  assert.equal(generationCalls, baseline);
  const rejected = await submit('all-rejected', ['boom']);
  assert.deepEqual(rejected.layers[0].assets?.map(a => a.method), ['ai_generation']);
  assert.equal(generationCalls, baseline + 1);
});
