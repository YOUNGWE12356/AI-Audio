import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { studioWorkspaceStore } from './studioWorkspaceServer';
import { StudioConversation, type StudioView } from './studioConversation';
import { originalMix } from './studioMix';
import { snapshot, relink, StudioWorkspace } from './studioWorkspace';
import { recoverRequest } from './studioSession';

const original = { videoUrl: '/uploads/movie.mp4', duration: 5, mix: originalMix('movie.mp4', 5, true), category: '游戏' as const };
const first = { ...original, videoUrl: '/uploads/v1.mp4', audioUrl: '/uploads/v1.mp3' };
const source = { fileName: 'movie.mp4', digest: 'abc', title: '测试', sourceId: randomUUID() };
const ready: StudioView = { takes: [original, first], turns: [], version: 1, busy: false };
const turn = { category: original.category, time: 0, instruction: '制作音效', id: randomUUID(), status: '正在制作', base: first };

test('legacy failed job restores skipped music and a partial retry reuses its base without duplicating clips', async t => {
  const saved = snapshot(source, '游戏', { ...ready, turns: [{ ...turn, state: 'failed', submitted: true, result: {
    edits: [], mode: 'auto', message: '未通过校验，已跳过', plan: { schemaVersion: 1, videoDuration: 5, timingBasis: '动作', soundDirection: '牧场',
      phases: [{ start: 0, end: 5, focus: '开场' }], recovery: { reason: 'invalid', skipped: ['日系田园背景配乐（0–5 秒，格式 /searchQuery maxLength）'] },
      scope: { music: true, soundEffects: true, voiceOver: false, originalAudio: true }, events: [{ eventId: 'evt', picture: '草地', layers: [
        { layerId: 'pop', trackType: 'sfx', priority: 'core', attack: 1, hit: null, actionEnd: 2, tailEnd: 2, requirement: 'pop', role: '气泡', exclude: [] }] }] } } }] });
  const views: StudioView[] = [];
  const jobs: any[] = [];
  const mixes: any[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/delivery')) {
      mixes.push(body.clips);
      return Response.json({ videoUrl: '/uploads/test.mp4', audioUrl: '/uploads/test.mp3' });
    }
    jobs.push(body);
    return Response.json({ status: 'completed', layers: body.layerIds.map((id: string) => id === 'recovered-score' && jobs.length === 1
      ? { layerId: id, status: 'failed', message: '配乐超时' }
      : { layerId: id, status: 'completed', assets: [{ id, duration: 5, onset: 0, peak: .1, decayEnd: 4.9, url: `/uploads/${id}.wav` }] }) });
  });
  const create = () => new StudioConversation(source.fileName, original, view => views.push(view), () => {});
  const session = create();
  session.restore(saved);
  session.retry(turn.id, 'CG');
  await setImmediate();
  assert.equal(views.at(-1)?.turns[0].retryable, true);
  const restored = create();
  restored.restore(snapshot(source, '游戏', views.at(-1)!));
  restored.retry(turn.id);
  await setImmediate();
  assert.deepEqual(jobs.map(j => [j.requestId, j.category, j.retryAttempt]), [[turn.id, '游戏', 1], [turn.id, '游戏', 2]]);
  assert.deepEqual(jobs[0].layerIds, ['pop', 'recovered-score']);
  assert.equal(jobs[0].plan.recovery, undefined);
  assert.deepEqual(mixes.map(clips => clips.length), [2, 3]);
  assert.equal(views.at(-1)?.turns[0].status, '已完成');
});

test('lost save response recovers the exact revision without overwriting changes by another tab', async t => {
  const project = snapshot(source, 'CG', ready);
  let writes = 0;
  const revisions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'PUT') {
      revisions.push(JSON.parse(String(init.body)).revision);
      if (++writes === 1) throw new TypeError('Failed to fetch');
      return new Response(null, {status:409});
    }
    return Response.json({revision: writes ? 'saved' : 'base', project: writes ? project : null, expiresAt: 456});
  });
  const workspace = new StudioWorkspace();
  await workspace.load(new AbortController().signal);
  await workspace.save(project);
  assert.equal(workspace.expiresAt, 456);
  await assert.rejects(workspace.save({ ...project, category: '影视' }), /另一个窗口/);
  assert.deepEqual(revisions, ['base','base','saved']);
});

test('lost job poll retries the same receipt, never submits another paid job', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    if (calls.length === 1) throw new TypeError('Failed to fetch');
    return Response.json({status:'completed'});
  });
  const value = await recoverRequest(`jobs/${turn.id}`, new AbortController().signal);
  assert.deepEqual(value, {status:'completed'});
  assert.deepEqual(calls, Array(2).fill(`GET /api/video/production/jobs/${turn.id}`));
});

test('three days from the last save, reads never extend expiry and stale tabs cannot revive the project', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-expiry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ttl = 72 * 3600000;
  let clock = Date.now();
  const store = studioWorkspaceStore(dir, () => clock);
  const data = snapshot(source, 'CG', ready);
  const first = store.save('alice', '', data);
  clock += ttl - 1;
  assert.equal(store.read('alice').expiresAt, clock + 1);
  const last = store.save('alice', first, { ...data, category: '游戏' });
  clock += ttl - 1;
  assert.ok(store.retained('alice').has('v1.mp4'));
  clock++;
  assert.throws(() => store.save('alice', last, data), { status: 409 });
  const expired = store.read('alice');
  assert.equal(expired.project, null);
  assert.equal(expired.expiredSourceId, source.sourceId);
  assert.equal(store.retained('alice').size, 0);
  store.save('alice', expired.revision, data);
  assert.ok(store.read('alice').project);
});

test('sweep clears closed legacy workspaces by last modification time without waiting for a visit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-legacy-expiry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = studioWorkspaceStore(dir);
  const project = snapshot(source, 'CG', ready);
  store.save('bob', '', project);
  const file = join(dir, 'studio-workspaces', 'alice.json');
  writeFileSync(file, JSON.stringify({ revision: randomUUID(), project }));
  utimesSync(file, 1, 1);
  store.sweep();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).project, null);
  assert.ok(store.read('bob').project);
});

test('owner-specific workspace survives restart and retains only current media and outstanding jobs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const user = join(dir, 'alice');
  mkdirSync(user);
  const store = studioWorkspaceStore(dir);
  const data = snapshot(source, 'CG', { ...ready, turns: [{ ...turn, state: 'producing', submitted: true, result: { message: '处理中', mode: 'auto', edits: [] } }] });
  const rev = store.save(user, '', data);
  const receipt = `production-job-${turn.id}.json`;
  writeFileSync(join(user, receipt), JSON.stringify({ layers: [{ assets: [{ url: '/uploads/out.wav' }] }] }));
  assert.equal(studioWorkspaceStore(dir).read(user).project?.version, 1);
  assert.equal(store.read(join(dir, 'bob')).project, null);
  assert.deepEqual(store.retained(user), new Set(['movie.mp4', 'v1.mp4', 'v1.mp3', receipt, 'out.wav']));
  assert.throws(() => store.save(user, '', null), { status: 409 });
  assert.throws(() => store.save(user, rev, { ...data, fileName: '../invalid.mp4' }), { status: 400 });
  const replacement = relink(data, 'fresh.mp4', '/uploads/fresh.mp4');
  const next = store.save(user, rev, replacement);
  assert.equal(replacement.takes[1].mix.clips[0].audioUrl, '/uploads/fresh.mp4');
  assert.equal(replacement.takes[1].videoUrl, first.videoUrl);
  assert.equal(store.retained(user).has('movie.mp4'), false);
  store.save(user, next, null);
  assert.equal(store.read(user).project, null);
  assert.equal(store.retained(user).size, 0);
  assert.throws(() => store.save(user, next, data), { status: 409 });
});

test('resume only reads the existing job and remixes its result, retaining old versions', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(`${options.method ?? 'GET'} ${url}`);
    if (url.endsWith('/delivery')) return Response.json({ videoUrl: '/uploads/v2.mp4', audioUrl: '/uploads/v2.mp3' });
    return Response.json({ status: 'completed', layers: [{ layerId: 'pop', status: 'completed', assets: [{ id: 'test', duration: .5, onset: 0,
      peak: .1, decayEnd: .48, url: '/uploads/pop.wav' }] }] });
  });
  const views: StudioView[] = [];
  const session = new StudioConversation(source.fileName, original, view => views.push(view), () => {});
  const saved = snapshot(source, '游戏', { ...ready, turns: [{ ...turn, state: 'producing', submitted: true, result: {
    edits: [], mode: 'auto', message: '完成', plan: { schemaVersion: 1, videoDuration: 5, timingBasis: '动作', soundDirection: '游戏', phases: [],
      scope: { music: false, soundEffects: true, voiceOver: false, originalAudio: true }, events: [{ eventId: 'evt', picture: '气泡', layers: [
        { layerId: 'pop', trackType: 'sfx', priority: 'core', attack: 1, hit: null, actionEnd: 2, tailEnd: 2, requirement: 'pop', role: '气泡', exclude: [] }] }] } } }] });
  session.restore(JSON.parse(JSON.stringify(saved)));
  await setImmediate();
  assert.deepEqual(calls, [`GET /api/video/production/jobs/${turn.id}`, 'POST /api/video/production/delivery']);
  assert.equal(views.at(-1)?.version, 2);
  assert.equal(views.at(-1)?.takes[1].videoUrl, first.videoUrl);
  assert.equal(views.at(-1)?.takes[2].mix.clips.length, 2);
});

test('a false interruption on the current base recovers once without another paid request', async t => {
  const saved = snapshot(source, '游戏', { ...ready, turns: [{ ...turn, status: '制作已中断，可继续制作未完成的层。',
    state: 'failed', submitted: true, result: { edits: [], mode: 'auto', message: '完成', plan: {
      schemaVersion: 1, videoDuration: 5, timingBasis: '动作', soundDirection: '游戏', phases: [],
      scope: { music: false, soundEffects: true, voiceOver: false, originalAudio: true }, events: [{ eventId: 'evt', picture: '气泡', layers: [
        { layerId: 'pop', trackType: 'sfx', priority: 'core', attack: 1, hit: null, actionEnd: 2, tailEnd: 2, requirement: 'pop', role: '气泡', exclude: [] }] }] } } }] });
  let project = structuredClone(saved);
  let attempt = 0, deliveries = 0, reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/workspace')) return Response.json({ revision: 'rev', project });
    if (url.endsWith('/delivery')) {
      deliveries++;
      return Response.json({ videoUrl: '/uploads/v2.mp4', audioUrl: '/uploads/v2.mp3' });
    }
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(url, `/api/video/production/jobs/${turn.id}`);
    reads++;
    return Response.json({ requestId: turn.id, attempt, status: 'completed', layers: [{ layerId: 'pop', status: 'completed',
      assets: [{ id: 'test', duration: .5, onset: 0, peak: .1, decayEnd: .48, url: '/uploads/pop.wav' }] }] });
  });
  const load = () => new StudioWorkspace().load(new AbortController().signal);
  project.version = 0;
  assert.equal((await load())?.turns[0].state, 'failed');
  project.version = 1;
  project.turns[0].status = '混音失败';
  assert.equal((await load())?.turns[0].state, 'failed');
  assert.equal(reads, 0);
  project = saved;
  attempt = 1;
  assert.equal((await load())?.turns[0].state, 'failed');
  attempt = 0;
  const session = new StudioConversation(source.fileName, original, view => { project = snapshot(source, '游戏', view); }, () => {});
  session.restore((await load())!);
  await setImmediate();
  assert.equal(project.version, 2);
  assert.equal(project.turns[0].state, 'done');
  session.restore((await load())!);
  await setImmediate();
  assert.equal(deliveries, 1);
  assert.equal(reads, 3);
});

test('analysis reconnect does not repeat the original paid request when the record is unavailable', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => { calls.push(url); return new Response(null, { status: 404 }); });
  const views: StudioView[] = [];
  const session = new StudioConversation(source.fileName, original, view => views.push(view), () => {});
  const id = randomUUID();
  session.restore(snapshot(source, '游戏', { ...ready, turns: [{ ...turn, state: 'analyzing', analysisId: id }] }));
  await setImmediate();
  assert.deepEqual(calls, [`/api/video/production/conversation/${id}`]);
  assert.equal(views.at(-1)?.turns[0].state, 'failed');
  assert.equal(views.at(-1)?.turns[0].base, views.at(-1)?.takes[1]);
});
