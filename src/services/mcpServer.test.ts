import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomBytes, scryptSync } from 'node:crypto';
import express from 'express';
import ffmpeg from 'ffmpeg-static';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpAccess, createMcpAccessRouter, isMcpApiAllowed } from './mcpAccess';
import { optimizeImportMetadata } from './aiService';
import { createAudioMcp } from './mcpServer';
import { createSearchBillingBatches } from './searchBillingBatches';
import { createServerSecurity, currentUserId, currentUploadDirectory } from './serverSecurity';
import { configureMediaStorage, MediaStorage } from './mediaStorage';
import { MCP_EXECUTION_POLICY_VERSION, mcpFailureResult, withMcpExecutionPolicy } from './mcpExecutionPolicy';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 't1-audio-mcp-'));
const user = (id: string) => ({ id: `account:${id}`, displayName: id, identitySource: 'account' as const });
const jsonResult = (result: any) => { assert.ok(!result.isError, JSON.stringify(result)); return JSON.parse(result.content[0].text); };

test('personal tokens persist hashes only, expire and revoke; route scopes exclude local engines and administration', t => {
  const dir = temp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const access = createMcpAccess(dir, () => now), alice = access.issue(user('alice'), 'test', 1);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8'), new RegExp(alice.token));
  assert.equal(createMcpAccess(dir, () => now).verify(alice.token)?.id, 'account:alice');
  access.revoke('account:bob', alice.id); assert.ok(access.verify(alice.token));
  access.revoke('account:alice', alice.id); assert.equal(access.verify(alice.token), null);
  const second = access.issue(user('alice'), 'expires', 1); now += 86400_001; assert.equal(access.verify(second.token), null);
  for (const endpoint of ['/api/ai/local/voice-clone', '/api/audio-to-midi/convert', '/api/audio/music-separation/jobs', '/api/usage/quotas', '/api/auth/login', '/api/mcp/access', '/api/ai/assistant/jobs']) {
    for (const method of ['GET', 'POST', 'PUT']) assert.equal(isMcpApiAllowed(method, endpoint), false, `${method} ${endpoint}`);
  }
  assert.ok(isMcpApiAllowed('POST', '/api/sfx/online/search'));
  assert.ok(isMcpApiAllowed('POST', '/api/ai/sfx-batch/search-batches'));
  assert.ok(isMcpApiAllowed('POST', '/api/ai/elevenlabs/voice'));
});

for (const cdn of [false, true]) test(`official MCP client (${cdn ? 'CDN' : 'local'}): authentication, FFmpeg trim, downloads, jobs and account isolation`, async t => {
  const dir = temp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previousDomain = process.env.QINIU_CDN_DOMAIN;
  const domain = 'https://cdn.example.test';
  process.env.QINIU_CDN_DOMAIN = domain;
  const remote = new Map<string, Buffer>();
  let uploadAttempts = 0;
  let cdnUnavailable = false;
  const storage = cdn ? new MediaStorage(path.join(dir, 'data'), async file => {
    uploadAttempts++;
    if (cdnUnavailable) throw Object.assign(new Error('CDN upload failed'), { code: 'CDN_UPLOAD_FAILED', status: 502 });
    const url = `${domain}/ai-audio/${path.basename(file)}`;
    remote.set(url, fs.readFileSync(file)); return url;
  }, async (url, file) => {
    assert(remote.has(url)); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, remote.get(url)!);
  }) : undefined;
  configureMediaStorage(path.join(dir, 'data'), storage || null);
  t.after(() => {
    configureMediaStorage(dir, null);
    if (storage) fs.rmSync(storage.cacheRoot, { recursive: true, force: true });
    if (previousDomain === undefined) delete process.env.QINIU_CDN_DOMAIN; else process.env.QINIU_CDN_DOMAIN = previousDomain;
  });
  const origin = 'https://audio.example.test', password = 'test-account-only-long-password', salt = randomBytes(16);
  const passwordHash = `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64, { N: 32768, maxmem: 64 * 1024 * 1024 }).toString('hex')}`;
  const access = createMcpAccess(path.join(dir, 'mcp'));
  const security = createServerSecurity({ privateRoot: path.join(dir, 'private'), uploadRoot: storage?.cacheRoot, machineIdentity: access.authenticate,
    env: { APP_ORIGIN: origin, AUTH_USERS_JSON: JSON.stringify([{ id: 'alice', displayName: 'alice', passwordHash }]) } });
  const app = express();
  app.post('/fixture/responses', express.json({ limit: '1mb' }), (req, res) => {
    const heard = req.body.input[0].content.some((part: any) => part.type === 'input_audio');
    const item = { id: 'card', name: '卡牌翻转', fileName: 'UIMvmt_Card Flip 01.wav', category: '系统与界面', tags: ['卡牌'] };
    res.json({ output_text: JSON.stringify({ items: heard ? [item] : [] }) });
  });
  app.use('/auth', security.router); app.use(security.authenticate); app.use(security.resourceLimits); app.use(express.json({ limit: '15mb' }));
  if (storage) app.use(storage.middleware(currentUserId));
  app.use('/api/mcp/access', createMcpAccessRouter(access, security.adminExpiresAt));
  app.use(createAudioMcp({ directory: path.join(dir, 'workspaces'), origin, access, ffmpeg: ffmpeg! }));
  let voiceCalls = 0, searchCalls = 0, sfxCalls = 0, batchSearchCalls = 0, batchSearchStatus = 200, sfxStatus = 200;
  const searchBatches = createSearchBillingBatches();
  let batchCharges = 0;
  app.post('/api/ai/optimize-metadata', async (req, res) => {
    res.json({ items: await optimizeImportMetadata(req.body.items) });
  });
  app.post('/api/ai/audio-analysis/review', (req, res) => {
    const files = req.body.files.map((f: any) => Buffer.from(f.data, 'base64'));
    res.json({ task: req.body.task, sizes: files.map((file: Buffer) => file.length), rates: files.map((file: Buffer) => file.readUInt32LE(24)) });
  });
  app.post('/api/ai/sfx-requirements', (req, res) => {
    const [clip] = req.body.screenshot.soundtrack;
    res.json({ status: 'completed', result: { start: clip.start, size: Buffer.from(clip.data, 'base64').length } });
  });
  app.post('/api/ai/audio-design', (req, res) => {
    const reference = req.body.files[0];
    const clip = Buffer.from(reference.data, 'base64');
    res.json({ source: reference.audioMetrics.sourceName, duration: reference.audioMetrics.analyzedSeconds,
      format: clip.toString('ascii', 8, 12), rate: clip.readUInt32LE(24), size: clip.length, nonSilent: clip.subarray(44).some(byte => byte !== 0) });
  });
  app.post('/api/ai/sfx-batch/search-batches', (req, res) => res.json(searchBatches.create(currentUserId(), req.body.itemIds)));
  app.get('/api/usage/quota', (_req, res) => res.json({ owner: currentUserId(), remaining: 42 }));
  app.post('/api/ai/sfx-batch/search-query', (req, res) => {
    if (req.body.intentMode === 'generate') return res.json({ generationPrompt: 'A single firm door slam.' });
    assert.equal(req.body.searchQuery, 'door slam'); res.json({ searchQuery: req.body.searchQuery });
  });
  app.post('/api/sfx/online/search', (req, res) => { searchCalls++; assert.equal(req.body.query, 'door slam'); fs.rmSync(path.join(currentUploadDirectory(), 'online_sfx_preview.wav'), { force: true }); res.json({ items: [{ id: 'ticket', source: 'envato', sourceUrl: 'https://example.test/item' }] }); });
  app.post('/api/sfx/online/capture', (_req, res) => {
    const file = path.join(currentUploadDirectory(), 'online_sfx_preview.wav'); fs.writeFileSync(file, wav);
    fs.writeFileSync(`${file}.source.json`, JSON.stringify({ source: 'envato', sourceUrl: 'https://example.test/item' }));
    res.json({ url: '/uploads/online_sfx_preview.wav' });
  });
  app.post('/api/ai/elevenlabs/voice', async (req, res, next) => {
    voiceCalls++;
    assert.equal(req.body.languageCode, 'zh');
    if (storage) {
      const filename = `generated_${voiceCalls}.wav`;
      const file = path.join(currentUploadDirectory(), filename);
      fs.writeFileSync(file, wav);
      try {
        res.setHeader('X-Audio-CDN-URL', await storage.publish(currentUserId(), `/uploads/${filename}`));
      } catch (error) {
        if ((error as { code?: string }).code !== 'CDN_UPLOAD_FAILED') return next(error);
        fs.unlinkSync(file);
        res.setHeader('X-Audio-Storage-Status', 'unarchived');
      }
    }
    res.type('audio/wav').send(wav);
  });
  let busyResponses = 0, activeSearches = 0, maxActiveSearches = 0;
  app.post('/api/ai/sfx-batch/search', async (req, res) => {
    batchSearchCalls++;
    if (busyResponses-- > 0) return res.set('Retry-After', '1').status(429).json({
      error: 'busy', code: 'SFX_SEARCH_BUSY', retryAfterMs: 1000 });
    activeSearches++; maxActiveSearches = Math.max(maxActiveSearches, activeSearches);
    await new Promise(resolve => setTimeout(resolve, 10));
    activeSearches--;
    let batch: ReturnType<typeof searchBatches.claim>;
    try { batch = searchBatches.claim(currentUserId(), req.body.searchBatchId, req.body.searchBatchItemId); }
    catch { res.status(400).json({ error: '搜索批次无效。' }); return; }
    if (batchSearchStatus !== 200) return res.status(batchSearchStatus).json({ error: '搜索服务失败。' });
    if (batch.markSuccessful()) batchCharges++;
    res.json({ items: [{ id: 'batch-ticket' }] });
  });
  app.post('/api/ai/sfx-batch/capture', (_req, res) => {
    fs.writeFileSync(path.join(currentUploadDirectory(), 'batch-preview.wav'), wav);
    res.json({ url: '/uploads/batch-preview.wav' });
  });
  app.post('/api/ai/elevenlabs/sound-effect', (_req, res) => {
    sfxCalls++;
    if (sfxStatus !== 200) return res.status(sfxStatus).json({ error: '处理失败', code: 'ELEVENLABS_QUOTA' });
    res.type('audio/wav').send(wav);
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'alice', password }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const created = await fetch(`${base}/api/mcp/access`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'client', days: 7 }) });
  assert.equal(created.status, 200); const alice = await created.json();
  const bob = access.issue(user('bob'), 'client', 7);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${alice.token}`, origin: 'https://evil.test', 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/ai/local/voice-clone`, { method: 'POST', headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${base}/api/mcp/access`, { headers: { authorization: `Bearer ${alice.token}` } })).status, 401);
  const connect = async (token: string) => { const client = new Client({ name: 'test-client', version: '1' }); await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); t.after(() => client.close()); return client; };
  const client = await connect(alice.token), other = await connect(bob.token);
  const names = (await client.listTools()).tools.map(t => t.name);
  for (const name of ['generate_speech', 'generate_speech_batch', 'generate_music', 'generate_sound_effect', 'produce_sound_effect', 'sound_requirements', 'analyze_sfx_batch', 'produce_sfx_batch', 'search_online_sound_effects', 'capture_online_sound_effect', 'audio_design', 'analyze_video', 'analyze_audio', 'process_audio', 'mix_timeline', 'export_timeline_stems', 'library_search', 'library_import', 'start_audio_job']) assert.ok(names.includes(name), name);
  for (const name of ['clone_voice', 'clone_dialogue', 'local_separation', 'audio_to_midi', 'open_module']) assert.ok(!names.includes(name), name);
  // This client never calls inspect_tools: cached schemas still get current policy.
  const infoResponse = await client.callTool({ name: 'engine_status', arguments: { module: 'quota' } });
  const info = jsonResult(infoResponse); assert.equal(info.owner, 'account:alice');
  assert.equal(info.executionPolicy.version, MCP_EXECUTION_POLICY_VERSION);
  assert.deepEqual(infoResponse.structuredContent, info);
  const wav = Buffer.alloc(44 + 48000 * 2); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < 48000; i++) wav.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / 48000) * 10000), 44 + i * 2);
  const uploaded = jsonResult(await client.callTool({ name: 'upload_asset', arguments: { name: '测试.wav', base64: wav.toString('base64') } })).asset;
  assert.equal(uploaded.name, '测试.wav'); assert.equal(uploaded.duration, 1);
  const design = jsonResult(await client.callTool({ name: 'audio_design', arguments: { assetIds: [uploaded.id], requirements: '参考音频设计' } }));
  assert.equal(design.source, uploaded.name); assert.equal(design.duration, 1);
  assert.equal(design.format, 'WAVE'); assert.equal(design.rate, 16000);
  assert.equal(design.size, 32044); assert.equal(design.nonSilent, true);
  const review = jsonResult(await client.callTool({ name:'review_audio', arguments:{ task:'compare', assetId:uploaded.id, comparisonAssetId:uploaded.id } }));
  assert.equal(review.task, 'compare'); assert.deepEqual(review.sizes, [32044,32044]); assert.deepEqual(review.rates,[16000,16000]);
  const env = { ...process.env };
  try {
    delete process.env.OPENAI_API_KEY; delete process.env.ARK_API_KEY;
    process.env.TOKENHUB_API_KEY = 'fixture'; process.env.TOKENHUB_MODEL = 'ark/gpt-6.3-astra';
    process.env.TOKENHUB_BASE_URL = base + '/fixture';
    const metadata = jsonResult(await client.callTool({ name: 'ucs_metadata', arguments: {
      items: [{ id: 'card', assetId: uploaded.id, originalName: '卡牌翻转 01.wav' }],
    } }));
    assert.equal(metadata.items[0].fileName, 'UIMvmt_Card_Flip_01.wav');
    const requirements = jsonResult(await client.callTool({ name:'sound_requirements', arguments:{ audioAssetId:uploaded.id } }));
    assert.equal(requirements.start,0); assert.equal(requirements.size,32044);
  } finally { process.env = env; }
  assert.ok((await other.callTool({name:'review_audio',arguments:{task:'mix',assetId:uploaded.id}})).isError);
  const fakeWav = jsonResult(await client.callTool({ name: 'upload_asset', arguments: { name: 'playlist.wav', base64: Buffer.from("ffconcat version 1.0\nfile '" + uploaded.url.split('/').at(-1) + "'\n").toString('base64') } })).asset;
  assert.ok((await client.callTool({ name: 'process_audio', arguments: { assetId: fakeWav.id, name: 'rejected.wav' } })).isError);
  const processed = jsonResult(await client.callTool({ name: 'process_audio', arguments: { assetId: uploaded.id, name: 'trim.wav', start: .2, duration: .3 } })).asset;
  assert.ok(processed.size > 1000 && processed.size < wav.length);
  assert.equal(processed.duration, .3);
  if (storage) {
    assert.match(processed.url, /^https:\/\/cdn\.example\.test\//);
    fs.rmSync(storage.cacheRoot, { recursive: true, force: true });
  }
  const read = jsonResult(await client.callTool({ name: 'read_asset', arguments: { assetId: processed.id, length: 100 } })); assert.equal(Buffer.from(read.base64, 'base64').toString('ascii', 0, 4), 'RIFF');
  assert.ok((await other.callTool({ name: 'read_asset', arguments: { assetId: processed.id } })).isError);
  assert.ok((await client.callTool({ name: 'process_audio', arguments: { assetId: uploaded.id, name: 'bad', start: -2 } })).isError);
  const invalid = await client.callTool({ name: 'process_audio', arguments: { assetId: uploaded.id, name: 'bad', start: 'invalid' } });
  assert.ok(invalid.isError);
  assert.equal((invalid.structuredContent as any).errorDetails.code, 'MCP_INVALID_ARGUMENTS');
  assert.equal((invalid.structuredContent as any).serverGuidance.action, 'stop');
  const download = await fetch(`${base}/api/mcp/files/${processed.id}`, { headers: { authorization: `Bearer ${alice.token}` }, redirect: 'manual' }); assert.equal(download.status, cdn ? 302 : 200);
  assert.equal((await fetch(`${base}/api/mcp/files/${processed.id}`, { headers: { authorization: `Bearer ${bob.token}` } })).status, 404);
  const form = new FormData(); form.append('file', new Blob([wav]), 'another.wav');
  const multipart = await fetch(`${base}/api/mcp/files`, { method: 'POST', headers: { authorization: `Bearer ${alice.token}` }, body: form }); assert.equal(multipart.status, 200);
  const voiceArgs = { voiceId: 'real-id', text: '你好', name: '配音', languageCode: 'zh' };
  const beforeVoice = uploadAttempts;
  const speech = jsonResult(await client.callTool({ name: 'generate_speech', arguments: voiceArgs }));
  assert.equal(voiceCalls, 1);
  assert.equal(speech.assets[0].name, '配音.wav');
  assert.equal(speech.assets[0].storageStatus, undefined);
  if (storage) {
    assert.match(speech.audioUrl, /^https:\/\/cdn\.example\.test\/ai-audio\/generated_1\.wav$/);
    assert.equal(uploadAttempts - beforeVoice, 1, 'MCP reuses the successful archive');

    cdnUnavailable = true;
    const beforeFailure = uploadAttempts;
    const fallback = jsonResult(await client.callTool({ name: 'generate_speech', arguments: { ...voiceArgs, name: '临时配音' } }));
    assert.equal(voiceCalls, 2);
    assert.equal(uploadAttempts - beforeFailure, 1, 'MCP does not retry the failed voice upload');
    const temporary = fallback.assets[0];
    assert.equal(temporary.name, '临时配音.wav');
    assert.equal(temporary.storageStatus, 'temporary');
    assert.match(temporary.storageNotice, /尚未归档/);
    assert.equal(temporary.duration, 1);
    assert.equal(fallback.audioUrl, `${origin}/api/mcp/files/${temporary.id}`);
    assert.equal(temporary.url, temporary.downloadUrl);
    const temporaryPath = `/api/mcp/files/${temporary.id}`;
    const downloadedVoice = await fetch(`${base}${temporaryPath}`, { headers: { authorization: `Bearer ${alice.token}` }, redirect: 'manual' });
    assert.equal(downloadedVoice.status, 200);
    assert.deepEqual(Buffer.from(await downloadedVoice.arrayBuffer()), wav);
    assert.equal((await fetch(`${base}${temporaryPath}`)).status, 401);
    assert.equal((await fetch(`${base}${temporaryPath}`, { headers: { authorization: `Bearer ${bob.token}` } })).status, 404);
    const readVoice = jsonResult(await client.callTool({ name: 'read_asset', arguments: { assetId: temporary.id, length: 32 } }));
    assert.deepEqual(Buffer.from(readVoice.base64, 'base64'), wav.subarray(0, 32));

    const beforeBatch = uploadAttempts;
    const batch = jsonResult(await client.callTool({ name: 'generate_speech_batch', arguments: {
      voiceId: voiceArgs.voiceId, languageCode: 'zh', items: [{ name: '第一句', text: '你好' }, { name: '第二句', text: '再见' }],
    } }));
    assert.equal(voiceCalls, 4);
    assert.equal(uploadAttempts - beforeBatch, 2);
    assert.equal(batch.completedCount, 2);
    assert.deepEqual(batch.assets.map((asset: any) => [asset.name, asset.storageStatus]), [['第一句.wav', 'temporary'], ['第二句.wav', 'temporary']]);
    cdnUnavailable = false;
  }
  jsonResult(await client.callTool({ name: 'search_online_sound_effects', arguments: { keywords: '关门', searchQuery: 'door slam' } })); assert.equal(searchCalls, 1);
  const captured = jsonResult(await client.callTool({ name: 'capture_online_sound_effect', arguments: { id: 'ticket', name: '关门.wav' } })).asset;
  assert.equal(captured.metadata.source, 'envato');
  jsonResult(await client.callTool({ name: 'search_online_sound_effects', arguments: { keywords: '关门', searchQuery: 'door slam' } }));
  jsonResult(await client.callTool({ name: 'read_asset', arguments: { assetId: captured.id, length: 32 } }));
  const soundArgs = { name: '关门', keywords: '关门', searchQuery: 'door slam', duration: 2 };
  const searched = jsonResult(await client.callTool({ name: 'produce_sound_effect', arguments: soundArgs }));
  assert.equal(searched.method, 'search'); assert.equal(sfxCalls, 0);
  assert.equal(searched.serverGuidance.action, 'preview');
  assert.equal(searched.executionPolicy.version, MCP_EXECUTION_POLICY_VERSION);
  const longTextArgs = { ...soundArgs, keywords: '关门。'.repeat(120), description: '场景背景。'.repeat(500) + '结尾不要音乐。' };
  const longInput = jsonResult(await client.callTool({ name: 'produce_sound_effect', arguments: longTextArgs }));
  assert.equal(longInput.method, 'search');
  const concurrent = await Promise.all(Array.from({ length: 4 }, () =>
    client.callTool({ name: 'produce_sound_effect', arguments: soundArgs })));
  assert.ok(concurrent.every(result => jsonResult(result).method === 'search'));
  assert.equal(maxActiveSearches, 1, 'four MCP envelopes queue without starving their nested API calls');
  const beforeRetry = batchSearchCalls;
  busyResponses = 1;
  const retried = jsonResult(await client.callTool({ name: 'produce_sound_effect', arguments: soundArgs }));
  assert.equal(retried.method, 'search'); assert.equal(batchSearchCalls, beforeRetry + 2);
  assert.equal(sfxCalls, 0, 'safe 429 metadata survives authenticated HTTP and prevents unnecessary generation');
  const chargesBeforeBatch = batchCharges;
  const searchedBatch = jsonResult(await client.callTool({ name: 'produce_sfx_batch', arguments: { items: [soundArgs, soundArgs] } }));
  assert.equal(searchedBatch.completedCount, 2);
  assert.equal(searchedBatch.serverGuidance.action, 'review_batch');
  assert.equal(batchCharges, chargesBeforeBatch + 1);
  const reuse = await fetch(`${base}/api/ai/sfx-batch/search`, { method: 'POST',
    headers: { authorization: `Bearer ${alice.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'new sound', searchBatchId: searchedBatch.searchBatchId, searchBatchItemId: '0' }) });
  assert.equal(reuse.status, 400);
  batchSearchStatus = 502;
  const fallback = jsonResult(await client.callTool({ name: 'produce_sound_effect', arguments: soundArgs }));
  assert.equal(fallback.method, 'generate'); assert.equal(fallback.fallback, true); assert.equal(sfxCalls, 1);
  assert.equal(fallback.serverGuidance.action, 'preview');
  const searchesBefore = batchSearchCalls;
  const explicit = jsonResult(await client.callTool({ name: 'produce_sound_effect', arguments: { ...soundArgs, mode: 'generate' } }));
  assert.equal(explicit.fallback, false); assert.equal(batchSearchCalls, searchesBefore); assert.equal(sfxCalls, 2);
  batchSearchStatus = 429;
  assert.ok((await client.callTool({ name: 'produce_sound_effect', arguments: soundArgs })).isError); assert.equal(sfxCalls, 2);
  sfxStatus = 503;
  const failed = await client.callTool({ name: 'produce_sound_effect', arguments: { ...soundArgs, mode: 'generate' } });
  assert.ok(failed.isError); assert.match(JSON.stringify(failed.content), /ElevenLabs 服务额度不足/);
  assert.equal((failed.structuredContent as any).errorDetails.code, 'ELEVENLABS_QUOTA');
  assert.equal((failed.structuredContent as any).serverGuidance.action, 'stop');
  assert.equal((failed.structuredContent as any).executionPolicy.version, MCP_EXECUTION_POLICY_VERSION);
  assert.match(JSON.stringify(failed.content), /请求编号/); assert.equal(sfxCalls, 3);
  sfxStatus = 200;
  assert.equal(jsonResult(await client.callTool({ name: 'produce_sound_effect', arguments: { ...soundArgs, mode: 'generate' } })).method, 'generate');
  assert.equal(sfxCalls, 4);
  const args = { tool: 'save_report', arguments: { name: 'result.txt', content: 'done' }, requestId: 'request-1234567890123456' };
  let job = jsonResult(await client.callTool({ name: 'start_audio_job', arguments: args }));
  assert.equal(job.serverGuidance.action, 'poll_job');
  assert.equal(job.serverGuidance.arguments.jobId, job.id);
  assert.equal(job.executionPolicyVersion, MCP_EXECUTION_POLICY_VERSION);
  const again = jsonResult(await client.callTool({ name: 'start_audio_job', arguments: args })); assert.equal(again.id, job.id);
  for (let i = 0; i < 20 && job.status === 'running'; i++) job = jsonResult(await client.callTool({ name: 'get_audio_job', arguments: { jobId: job.id } }));
  assert.equal(job.status, 'completed');
  assert.ok((await other.callTool({ name: 'get_audio_job', arguments: { jobId: job.id } })).isError);
  assert.ok((await client.callTool({ name: 'start_audio_job', arguments: { ...args, arguments: { name: 'different.txt', content: 'different' } } })).isError);
  access.revoke('account:alice', alice.id);
  assert.equal((await fetch(`${base}/api/mcp/files/${processed.id}`, { headers: { authorization: `Bearer ${alice.token}` } })).status, 401);
});

test('policy results preserve cached-client fields, original task identity and historical execution versions', () => {
  const row = { index: 0, status: 'completed', method: 'search', asset: { id: 'existing-asset' } };
  const failed = { index: 1, status: 'failed', errorDetails: { status: 429, code: 'COMPANY_POINTS_EXCEEDED' } };
  const original = { id: 'original-job', requestId: 'original-request', tool: 'produce_sfx_batch', status: 'completed',
    executionPolicyVersion: 'older-policy', result: { items: [row, failed], completedCount: 1 } };
  const updated = withMcpExecutionPolicy('get_audio_job', original);
  assert.equal(updated.id, original.id); assert.equal(updated.requestId, original.requestId);
  assert.equal(updated.executionPolicyVersion, 'older-policy');
  assert.equal(updated.executionPolicy.scope, 'current_server_calls');
  assert.equal(updated.result.completedCount, 1); assert.deepEqual(updated.result.items[0], row);
  assert.equal(updated.result.items[1].serverGuidance.action, 'stop');
  assert.equal(updated.serverGuidance.action, 'review_batch');
  assert.equal((original.result.items[1] as any).serverGuidance, undefined, 'reading must not rewrite saved history');
  const legacy = withMcpExecutionPolicy('get_audio_job', { ...original, executionPolicyVersion: undefined });
  assert.equal(legacy.executionPolicyVersion, undefined, 'do not invent the execution version of legacy jobs');
  assert.equal(withMcpExecutionPolicy('get_audio_job', { status: 'completed', tool: 'save_report', result: null }).result, null);
  const running = withMcpExecutionPolicy('get_audio_job', { id: 'same-job', status: 'running', tool: 'produce_sfx_batch' });
  assert.equal(running.serverGuidance.action, 'poll_job');
  assert.deepEqual(running.serverGuidance.arguments, { jobId: 'same-job' });
  assert.equal(running.serverGuidance.repeatExecution, false);
  const noMatches = withMcpExecutionPolicy('produce_sound_effect', { method: 'search', status: 'no_matches', candidates: [] });
  assert.equal(noMatches.serverGuidance.action, 'stop', 'explicit only-search never recommends a paid fallback');
  const chunk = { base64: 'YWJj', offset: 0, nextOffset: 3, eof: true, asset: { id: 'source' } };
  const read = withMcpExecutionPolicy('read_asset', chunk);
  for (const key of Object.keys(chunk)) assert.deepEqual(read[key], chunk[key]);
});

test('current error guidance distinguishes limits, keeps safe diagnostics and never orders an automatic paid repeat', () => {
  const requestId = 'a9b0351f-7d3a-4a41-8d05-20dcbb438882';
  for (const [code, status, action] of [
    ['COMPANY_POINTS_EXCEEDED', 429, 'stop'], ['STORAGE_LIMIT_EXCEEDED', 429, 'stop'],
    ['ELEVENLABS_QUOTA', 503, 'stop'], ['ELEVENLABS_RATE_LIMIT', 429, 'stop'],
    ['API_RATE_LIMIT', 429, 'wait'], ['REQUEST_CONCURRENCY_LIMIT', 429, 'wait'],
    ['MCP_JOB_BUSY', 429, 'wait'], [undefined, 429, 'stop'], [undefined, 401, 'stop'],
    ['MCP_INVALID_ARGUMENTS', 400, 'stop'], [undefined, 502, 'stop'],
  ] as const) {
    const result = mcpFailureResult({ code, status, requestId, retryAfterMs: 60000 }, 'safe public message');
    assert.equal(result.serverGuidance.action, action, code);
    assert.equal(result.serverGuidance.repeatExecution, false);
    assert.equal(result.errorDetails.requestId, requestId);
    assert.equal(result.errorDetails.code, code);
    assert.equal(result.errorDetails.status, status);
    assert.equal(result.executionPolicy.version, MCP_EXECUTION_POLICY_VERSION);
  }
  const unsafe = mcpFailureResult({ code: 'secret prompt', status: '429', requestId: 'secret token', retryAfterMs: Infinity }, 'safe');
  assert.equal(unsafe.errorDetails.code, undefined); assert.equal(unsafe.errorDetails.status, undefined);
  assert.equal(unsafe.errorDetails.requestId, undefined); assert.equal(unsafe.errorDetails.retryAfterMs, undefined);
  assert.equal(unsafe.serverGuidance.action, 'stop');
});
