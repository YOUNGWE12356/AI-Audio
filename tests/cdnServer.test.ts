import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash, scryptSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import JSZip from 'jszip';
import { pcmWav } from './helpers/audioFixture';

test('real server: CDN success, delivery during upload failure, and recovery after cache loss', { timeout: 45_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-server-test-'));
  const project = fileURLToPath(new URL('../', import.meta.url));
  const data = path.join(directory, 'data'), remote = path.join(directory, 'fake-cdn');
  const cache = path.join(os.tmpdir(), 'ai-audio-media', createHash('sha256').update(data).digest('hex'));
  const allocator = express().listen(0, '127.0.0.1'); await once(allocator, 'listening');
  const port = (allocator.address() as any).port;
  await new Promise<void>(resolve => allocator.close(() => resolve()));
  const preload = path.join(directory, 'mock.cjs');
  const separationRunner = path.join(directory, 'separation-fixture.cjs');
  fs.mkdirSync(path.join(directory, 'tools', 'music-separation'), { recursive: true });
  fs.writeFileSync(separationRunner, `const fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--probe')) {
  console.log('__MUSIC_SEPARATION__' + JSON.stringify({ type: 'probe', installed: true, cudaAvailable: true, modelCached: true, ready: true }));
} else {
  const value = name => process.argv[process.argv.indexOf(name) + 1];
  const destination = value('--output-dir');
  fs.mkdirSync(destination, { recursive: true });
  const filePath = path.join(destination, 'vocals.wav');
  fs.copyFileSync(value('--input'), filePath);
  console.log('__MUSIC_SEPARATION__' + JSON.stringify({ type: 'result', duration: .25, sampleRate: 44100,
    stems: [{ id: 'vocals', filePath, duration: .25, sampleRate: 44100, waveform: [.1,.2] }] }));
}`);
  fs.writeFileSync(preload, `const fs = require('node:fs'), path = require('node:path');
const qiniu = require(${JSON.stringify(path.join(project, 'node_modules', 'qiniu'))});
const root = ${JSON.stringify(remote)};
let voiceUploadCount = 0;
const musicCalls = new Set();
let soundCalls = 0;
qiniu.form_up.FormUploader.prototype.putFile = function(token,key,file,extra,callback) {
  if (fs.existsSync(path.join(root, 'unavailable')) || path.basename(file).startsWith('generated_') && ++voiceUploadCount === 1) {
    callback(null, {}, {statusCode:503}); return;
  }
  const destination = path.join(root,key); fs.mkdirSync(path.dirname(destination),{recursive:true}); fs.copyFileSync(file,destination);
  callback(null, {}, {statusCode:200});
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async function(input,init) {
  const url = String(input);
  if (url.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) return new Response('voice-fixture',{headers:{'Content-Type':'audio/mpeg'}});
  if (url.startsWith('https://api.elevenlabs.io/v1/sound-generation?')) {
    if (++soundCalls > 1) throw new Error('Sound generation repeated');
    return new Response(new Uint8Array(48000), {headers:{'Content-Type':'application/octet-stream'}});
  }
  if (url.startsWith('https://api.elevenlabs.io/v1/music?')) {
    const duration = JSON.parse(init.body).music_length_ms;
    if (![180000, 3000].includes(duration) || musicCalls.has(duration)) throw new Error('Unexpected or repeated BGM generation');
    musicCalls.add(duration);
    return new Response(duration === 180000 ? 'long-bgm-fixture' : 'short-bgm-fixture', {headers:{'Content-Type':'audio/mpeg'}});
  }
  if (url.startsWith('https://cdn.example.test/')) return new Response(fs.readFileSync(path.join(root,new URL(url).pathname)),{headers:{'Content-Type':'audio/wav'}});
  return originalFetch(input,init);
};`);
  const password = 'test-only-long-password', adminPassword = 'test-only-long-admin-password';
  const salt = '00112233445566778899aabbccddeeff';
  const passwordHash = `scrypt$${salt}$${scryptSync(password, Buffer.from(salt, 'hex'), 64, { N: 32768, maxmem: 64 * 1024 * 1024 }).toString('hex')}`;
  const origin = 'https://audio.example.test';
  const child = spawn(process.execPath, ['--require', preload, '--import', import.meta.resolve('tsx'), path.join(project, 'server.ts')], {
    cwd: directory, env: { ...process.env, NODE_ENV: 'production', PORT: String(port), APP_ORIGIN: origin,
      AUTH_USERS_JSON: JSON.stringify([{ id: 'alice', displayName: 'Alice', passwordHash }, { id: 'bob', displayName: 'Bob', passwordHash }]), FEISHU_AUTH_ENABLED: 'false',
      SFX_LIBRARY_ADMIN_PASSWORD: adminPassword, UPLOADS_CLEANUP_ENABLED: 'false', MEDIA_STORAGE_MODE: 'cdn', SFX_LIBRARY_DIR: '',
      QINIU_ACCESS_KEY: 'fixture-access', QINIU_SECRET_KEY: 'fixture-secret', QINIU_BUCKET: 'fixture-bucket', QINIU_CDN_DOMAIN: 'https://cdn.example.test',
      ELEVENLABS_API_KEY: 'fixture-elevenlabs',
      MUSIC_SEPARATION_PYTHON: process.execPath, MUSIC_SEPARATION_SCRIPT: separationRunner,
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(cache, { recursive: true, force: true });
  });
  let errors = ''; child.stderr.on('data', bytes => { errors += String(bytes); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server startup timeout: ${errors}`)), 15_000);
    child.stdout.on('data', bytes => { if (String(bytes).includes('Full-stack server running')) { clearTimeout(timer); resolve(); } });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`Server exited: ${errors}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const request = (url: string, init: RequestInit = {}) => fetch(base + url, { ...init, redirect: 'manual', headers: { Origin: origin, Cookie: cookie, ...init.headers } });
  const login = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'alice', password }) });
  assert.equal(login.status, 200); cookie = login.headers.get('set-cookie')!.split(';')[0];
  const generateVoice = () => request('/api/ai/elevenlabs/voice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Voice fixture', voiceId: 'fixtureVoice' }) });
  const voiceWithoutArchive = await generateVoice();
  assert.equal(voiceWithoutArchive.status, 200, await voiceWithoutArchive.clone().text());
  assert.equal(voiceWithoutArchive.headers.get('X-Audio-Storage-Status'), 'unarchived');
  assert.equal(voiceWithoutArchive.headers.get('X-Audio-CDN-URL'), null);
  assert.equal(await voiceWithoutArchive.text(), 'voice-fixture');
  const archivedVoice = await generateVoice();
  assert.equal(archivedVoice.status, 200);
  assert.match(archivedVoice.headers.get('X-Audio-CDN-URL') || '', /^https:\/\/cdn\.example\.test\//);
  assert.equal(await archivedVoice.text(), 'voice-fixture');
  assert.equal((await request('/api/sfx/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: adminPassword }) })).status, 200);
  const wav = pcmWav(.25);
  const upload = await request('/api/sfx/library/upload', { method: 'POST', headers: { 'Content-Type': 'audio/wav', 'x-filename-utf8-base64': Buffer.from('确认音效.wav').toString('base64') }, body: wav });
  assert.equal(upload.status, 200, await upload.clone().text());
  const sound = await upload.json();
  assert.match(sound.url, /^https:\/\/cdn\.example\.test\/ai-audio\/library\//); assert.equal(sound.storageKey, undefined);
  assert.deepEqual(fs.readdirSync(path.join(data, 'sfx-library', 'originals')), []);
  const initial = await (await request('/api/sfx/library/state')).json();
  const saved = await request('/api/sfx/library/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    baseRevision: initial.revision, categories: [], sounds: [{ id: 'test-sound', name: '确认音效', fileName: '确认音效.wav', url: sound.url }],
  }) }); assert.equal(saved.status, 200);
  const archive = await (await request('/api/sfx/library/archive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ['test-sound'] }) })).json();
  const packed = await request(archive.downloadUrl); assert.equal(packed.status, 200);
  const zip = await JSZip.loadAsync(await packed.arrayBuffer());
  assert.deepEqual(await zip.file('确认音效.wav')!.async('nodebuffer'), wav);
  const privateUpload = await request('/api/sfx/upload', { method: 'POST', headers: { 'Content-Type': 'audio/wav', 'x-filename': 'source.wav' }, body: wav });
  assert.equal(privateUpload.status, 200);
  const asset = await privateUpload.json(); assert.match(asset.url, /^https:\/\/cdn\.example\.test\/ai-audio\/users\//);
  assert.deepEqual(fs.readdirSync(path.join(data, 'private-uploads')), []);
  const issue = async (sessionCookie: string) => {
    const response = await request('/api/mcp/access', { method: 'POST', headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'cdn integration test' }) });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).token as string;
  };
  const aliceToken = await issue(cookie);
  const bobLogin = await request('/auth/login', { method: 'POST', headers: { Cookie: '', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'bob', password }) });
  assert.equal(bobLogin.status, 200);
  const bobCookie = bobLogin.headers.get('set-cookie')!.split(';')[0];
  const bobToken = await issue(bobCookie);
  const call = async (name: string, args: object) => {
    const response = await request('/mcp', { method: 'POST', headers: { Cookie: '', Authorization: 'Bearer ' + aliceToken, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(response.status, 200, await response.clone().text());
    const { result } = await response.json();
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const readMcpFile = (url: string, token: string) => request(new URL(url).pathname, { headers: { Cookie: '', Authorization: 'Bearer ' + token } });
  fs.writeFileSync(path.join(remote, 'unavailable'), '');
  const longBgm = await call('generate_music', { name: '对局背景音乐', prompt: 'Instrumental synth pulse', duration: 180 });
  const bgmAsset = longBgm.assets[0];
  assert.equal(bgmAsset.name, '对局背景音乐.mp3');
  assert.equal(bgmAsset.storageStatus, 'temporary');
  assert.equal(longBgm.audioUrl, bgmAsset.downloadUrl);
  const bgmDownload = await readMcpFile(bgmAsset.downloadUrl, aliceToken);
  assert.equal(bgmDownload.status, 200);
  assert.equal(await bgmDownload.text(), 'long-bgm-fixture');
  assert.equal((await readMcpFile(bgmAsset.downloadUrl, bobToken)).status, 404);
  const shortBgm = await call('generate_music', { name: '短配乐', prompt: 'Solo piano', duration: 3 });
  assert.equal(shortBgm.assets[0].storageStatus, 'temporary');
  assert.equal(await (await readMcpFile(shortBgm.audioUrl, aliceToken)).text(), 'short-bgm-fixture');
  const sfx = await call('generate_sound_effect', { name: 'Door', prompt: 'door slam', duration: 1 });
  const sfxAsset = sfx.asset ?? sfx.assets?.[0];
  assert.equal(sfxAsset.storageStatus, 'temporary');
  const sfxDownload = await readMcpFile(sfxAsset.downloadUrl, aliceToken);
  assert.equal(sfxDownload.status, 200);
  assert.equal(Buffer.from(await sfxDownload.arrayBuffer()).subarray(0, 4).toString(), 'RIFF');
  const listed = await call('inspect_assets', {});
  assert.ok(listed.assets.some((entry: {id: string}) => entry.id === bgmAsset.id));
  const mcpUpload = await call('upload_asset', { name: 'input.wav', base64: wav.toString('base64') });
  assert.equal(mcpUpload.asset.storageStatus, 'temporary');
  const mcpPack = await call('package_files', { assetIds: [mcpUpload.asset.id], name: 'bundle' });
  const mcpZip = await readMcpFile(mcpPack.asset.downloadUrl, aliceToken);
  assert.deepEqual(await (await JSZip.loadAsync(await mcpZip.arrayBuffer())).file('input.wav')!.async('nodebuffer'), wav);

  const localUpload = await request('/api/sfx/upload', { method: 'POST', headers: { 'Content-Type': 'audio/wav', 'x-filename': 'local.wav' }, body: wav });
  assert.equal(localUpload.status, 200);
  assert.equal(localUpload.headers.get('X-Audio-Storage-Status'), 'unarchived');
  const localAudio = await localUpload.json();
  assert.equal(localAudio.storageStatus, 'temporary');
  assert.match(localAudio.url, /^\/uploads\//);
  const ranged = await request(localAudio.url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), 'RIFF');
  assert.equal((await request(localAudio.url, { headers: { Cookie: bobCookie } })).status, 404);
  assert.equal((await request(localAudio.url, { headers: { Cookie: '' } })).status, 401);

  const localLibrary = await request('/api/sfx/library/upload', { method: 'POST', headers: { 'Content-Type': 'audio/wav', 'x-filename': 'fallback.wav' }, body: wav });
  assert.equal(localLibrary.status, 200);
  const localSound = await localLibrary.json();
  assert.equal(localSound.storageStatus, 'local');
  assert.match(localSound.storageKey, /^originals\//);
  assert.equal((await request(localSound.url, { headers: { Cookie: '' } })).status, 401);
  assert.deepEqual(Buffer.from(await (await request(localSound.url, { headers: { Cookie: bobCookie } })).arrayBuffer()), wav);
  const separationForm = new FormData();
  separationForm.append('media', new Blob([Uint8Array.from(wav)], { type: 'audio/wav' }), 'separation.wav');
  const separation = await request('/api/audio/music-separation/jobs', { method: 'POST', body: separationForm });
  assert.equal(separation.status, 202, await separation.clone().text());
  const { id: separationId } = await separation.json();
  const separationPath = '/api/audio/music-separation/jobs/' + separationId;
  let separated;
  for (let attempt = 0; attempt < 50; attempt++) {
    separated = await (await request(separationPath)).json();
    if (separated.status === 'completed' || separated.status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(separated?.status, 'completed', JSON.stringify(separated));
  assert.equal(separated.storageStatus, 'temporary');
  assert.match(separated.stems[0].audioUrl, /^\/uploads\//);
  assert.equal((await request(separated.stems[0].audioUrl)).status, 200);
  assert.equal((await request(separated.stems[0].audioUrl, { headers: { Cookie: bobCookie } })).status, 404);
  assert.equal((await request(separated.zipUrl, { headers: { Cookie: bobCookie } })).status, 404);
  const separatedZip = await JSZip.loadAsync(await (await request(separated.zipUrl)).arrayBuffer());
  assert.ok(separatedZip.file('01_vocals.wav'));
  fs.unlinkSync(path.join(remote, 'unavailable'));

  fs.rmSync(cache, { recursive: true, force: true });
  assert.deepEqual(Buffer.from(await (await request(localSound.url)).arrayBuffer()), wav);
  const recovered = await request(`/api/sfx/download-file?path=${encodeURIComponent(asset.url)}`);
  assert.equal(recovered.status, 200); assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), wav);
  const id = 'c1f8a202-b67a-4419-93d3-09ef4f940c93', hash = createHash('sha256').update('account:alice').digest('hex');
  const manifest = path.join(data, 'media-jobs', hash, `music-stems-${id}.json`);
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ version: 1, id, owner: 'account:alice', status: 'completed', mode: 'vocals', zipUrl: `${asset.url}.zip`,
    stems: [{ id: 'vocals', name: '人声', fileName: 'vocals.wav', audioUrl: asset.url, size: wav.length, waveform: [.1, .2] }] }));
  fs.rmSync(cache, { recursive: true, force: true });
  const restored = await request(`/api/audio/music-separation/jobs/${id}`); assert.equal(restored.status, 200);
  const job = await restored.json(); assert.equal(job.status, 'completed'); assert.equal(job.stems[0].audioUrl, asset.url);
  assert.equal((await request(`/api/audio/music-separation/jobs/${id}/stems/vocals/download`)).headers.get('location'), asset.url);
});
