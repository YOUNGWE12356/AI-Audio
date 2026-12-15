import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpeg from 'ffmpeg-static';
import { createDesignAudioPreview } from '../utils/audioPreview';
import { analyzeDecodedAudio } from '../utils/audioMetrics';
import { createAudioEvidence } from '../utils/audioEvidence';
import { rankPreviews } from './sfxListeningRank';
import { extractSoundtrack } from './soundtrackServer';
import { analyzeVideoSubtitles } from './videoSubtitleAnalysis';
import { segmentSoundtrack, splitDesignPreview, soundWindows, soundtrackParts } from './listeningParts';
import { reviewAudio } from './listeningReview';
import { listeningTasks } from './listeningTasks';
import { analyzeMusicNaming } from './musicNamingAnalysis';
import { analyzeSfxBatch, normalizeSfxBatchInput } from './sfxBatchServer';
import { setAiUsageRecorder } from './usageTracking';
import { analyzeVideoTrack, createModelLimiter } from './videoTrackAnalysis';
import { isMcpApiAllowed } from './mcpAccess';

const samples = Float32Array.from({length:32000},(_,i)=>Math.sin(i*.17)*.2);
const buffer = {duration:2,sampleRate:16000,numberOfChannels:1,length:samples.length,getChannelData:()=>samples} as unknown as AudioBuffer;
const audioMetrics = createAudioEvidence(analyzeDecodedAudio(buffer,'test.wav'));
const fixture = async () => ({audioMetrics, data:await createDesignAudioPreview(buffer)});
const native = async (run:()=>Promise<void>) => {
  const env = {...process.env}, original = globalThis.fetch;
  delete process.env.OPENAI_API_KEY; delete process.env.ARK_API_KEY;
  process.env.TOKENHUB_API_KEY='fixture'; process.env.TOKENHUB_MODEL='ark/gpt-6.3-astra';
  globalThis.fetch = async () => { throw Error('unexpected request'); };
  try { await run(); } finally { globalThis.fetch=original; process.env=env; setAiUsageRecorder(null); }
};
const answer = (value:unknown) => Response.json({ output_text: JSON.stringify(value), usage:{input_tokens:100,output_tokens:100} });
for (const task of Object.keys(listeningTasks)) test(`deep review ${task} uses real bounded audio and native pricing`,()=>native(async()=>{
  const input=await fixture(); const events:any[]=[]; setAiUsageRecorder(e=>events.push(e));
  globalThis.fetch=async (_,init)=>{
    const b=JSON.parse(String(init?.body)); assert.equal(b.store,false); assert.equal(b.reasoning.effort,'high');
    assert.deepEqual(b.input[0].content.filter((p:any)=>p.type==='input_audio').map((p:any)=>p.audio_url),Array(2).fill('data:audio/wav;base64,'+input.data));
    return answer({summary:'双样本',findings:['短音'],prompt:'清透',englishPrompt:'clear'});
  };
  const result=await reviewAudio({task,files:[input,input]}); assert.deepEqual(result.coverage,[2,2]);assert.equal(result.analysisBasis,'audio');
  assert.equal(events.length,1);assert.ok(events[0].companyPoints>=10);
}));
test('invalid evidence, untrusted input and upstream failures do not cause fallback inference',()=>native(async()=>{
  const file=await fixture();let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({},{status:502})};
  assert.ok(isMcpApiAllowed('POST','/api/ai/audio-analysis/review'));assert.ok(!isMcpApiAllowed('GET','/api/ai/audio-analysis/review'));
  for(const body of [{task:'mix',files:[]},{task:'constructor',files:[file]},{task:'mix',files:[{...file,data:'bad'}]},{task:'mix',files:[file,file,file]}]) await assert.rejects(reviewAudio(body),{status:400});
  assert.equal(calls,0);await assert.rejects(reviewAudio({task:'mix',files:[file]}),{status:502});assert.equal(calls,1);
}));
test('voice review keeps the original script when the proposed performance changes words',()=>native(async()=>{
  const file=await fixture();
  globalThis.fetch=async()=>answer({summary:'建议',findings:[],prompt:'[happy] Changed words',englishPrompt:'Changed'});
  const result=await reviewAudio({task:'voice',context:'Original words',files:[file]});
  assert.equal(result.prompt,'Original words');assert.match(result.findings[0],/已保留原文/);
  await assert.rejects(reviewAudio({task:'voice',context:'a'.repeat(6001),files:[file]}),{status:400});
}));
test('long reference segments retain their absolute offsets and clip only overlapping samples',async()=>{
  const long = { ...buffer, duration:120, length:1920000, getChannelData:()=>new Float32Array(1920000) } as unknown as AudioBuffer;
  const windows = splitDesignPreview(await createDesignAudioPreview(long),120);
  assert.deepEqual(windows.map(w=>w.start),[0]);
  assert.equal(soundtrackParts(windows).length,2);
  assert.match(JSON.stringify(soundtrackParts(segmentSoundtrack(windows,20,40))[0]),/20.000–40.000/);
  assert.match(JSON.stringify(soundtrackParts(segmentSoundtrack(windows,58.5,70))[0]),/58.500–70.000/);
  assert.match(JSON.stringify(soundtrackParts(segmentSoundtrack(windows,100,110))[0]),/100.000–110.000/);
});
test('subtitle OCR uses the matching audio interval, ignores speech-only frames and permits silent videos',async()=>{
  for (const audible of [true,false]) {
    const calls: number[]=[];
    const clips=await analyzeVideoSubtitles([{timestamp:0,base64:'a'},{timestamp:1,base64:'b'}],2,async req=>{
      assert.equal(JSON.stringify(req.contents).includes('designAudioWav'),audible);
      const index=JSON.stringify(req.contents).includes('帧编号 0')?0:1;
      return {text:JSON.stringify({frames:[{index,speaker:'unknown',text:'',uncertain:false}]}),modelVersion:'test'};
    },{batchSize:1,audio:async start=>{calls.push(start);return audible?[{designAudioWav:'fixture'}]:[]}});
    assert.deepEqual(calls,[0,1]);assert.deepEqual(clips,[]);
  }
});
test('naming keeps one result per input and rejects incomplete audio batches',()=>native(async()=>{
  const file=await fixture();const item={mood:'Calm',scene:'Home',reason:'轻柔',confidence:'高'};
  globalThis.fetch=async()=>answer({items:[{...item,index:1},{...item,index:0}]});
  const result=await analyzeMusicNaming([file,file]);assert.deepEqual(result.items.map(i=>i.index),[0,1]);assert.equal(result.items[0].confidence,'高');
  await assert.rejects(analyzeMusicNaming([file,{audioMetrics}]),{status:400});
  globalThis.fetch=async()=>answer({items:[{...item,index:0},{...item,index:0}]});
  await assert.rejects(analyzeMusicNaming([file,file]),{status:502});
}));
test('search listens to playable previews, preserves sources, skips corrupt samples and rejects fabricated ranking ids',()=>native(async()=>{
  const file=await fixture(); const items=['bell','bell 2','bad'].map(title=>({title,source:'test',author:'',sourceUrl:title,previewUrl:title}));
  const download=async (url:string)=>({data:url==='bad'?Buffer.from('bad'):Buffer.from(file.data,'base64')});
  const run=()=>rankPreviews(items,'bell','bell',ffmpeg!,download);let count=0;
  const score=(index:number,score:number)=>({index,score,reason:'测试'});
  globalThis.fetch=async()=>{count++;return answer({items:[score(0,15),score(1,90)]})};
  const ranked=await run();assert.equal(count,1);assert.deepEqual(ranked.map(i=>i.matchScore),[90,15,undefined]);assert.equal(ranked[0].sourceUrl,'bell 2');
  globalThis.fetch=async()=>answer({items:[score(0,50),score(0,99)]});assert.ok((await run()).every(r=>r.matchScore===undefined));
  globalThis.fetch=async()=>{throw new DOMException('timeout','TimeoutError')};assert.equal((await run()).length,3);
  assert.deepEqual(await rankPreviews([],'bell','',ffmpeg!,download),[]);
}));
test('real ffmpeg reads exact audio range, distinguishes videos with no audio, preserves offsets and validates envelopes',()=>native(async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listening-test-'));
  try {
    const silent=path.join(dir,'silent.mp4'),av=path.join(dir,'sound.mp4');
    execFileSync(ffmpeg!,['-loglevel','error','-f','lavfi','-i','color=blue:s=96x96:d=3',silent]);
    execFileSync(ffmpeg!,['-loglevel','error','-i',silent,'-f','lavfi','-i','sine=frequency=650:duration=3','-c:v','copy',av]);
    assert.deepEqual(await extractSoundtrack(ffmpeg!,silent,0,3),[]);
    const audio=await extractSoundtrack(ffmpeg!,av,1,2.5);assert.equal(audio[0].start,1);assert.equal(Buffer.from(audio[0].data,'base64').length,48044);
    assert.match(JSON.stringify(soundtrackParts(audio)[0]),/1.000–2.500/);
    assert.deepEqual(soundWindows(10,110),[{start:10,end:110}]);
    assert.throws(()=>soundWindows(0,1201),{status:413});
    for(const input of [[...audio,...audio],[{start:0,data:'invalid'}],[{start:-1,data:audio[0].data}]])assert.throws(()=>soundtrackParts(input),{status:400});
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}));
test('SFX audio-only input preserves native bytes and cannot inject fake images',()=>native(async()=>{
  const clip={start:0,data:(await fixture()).data};const input=normalizeSfxBatchInput({sourceType:'audio',files:[{soundtrack:[clip]}]});
  let calls=0;await analyzeSfxBatch(input,undefined,async req=>{calls++;assert.match(JSON.stringify(req.contents),/designAudioWav/);assert.doesNotMatch(JSON.stringify(req.contents),/inlineData/);return {text:'{"items":[]}',modelVersion:'test'}});assert.equal(calls,1);
  assert.throws(()=>normalizeSfxBatchInput({sourceType:'audio',files:[]}),{status:400});
}));
test('video per-segment audio offsets, cached passes and no duplicated paid requests after failure',async()=>{
  const windows:number[][]=[];let calls=0;
  const options:Parameters<typeof analyzeVideoTrack>[0]={input:{tracks:['sfx'],videoDuration:21,fileName:'v.mp4',requirements:'',sourceVersion:'1'},track:'sfx',signal:new AbortController().signal,
    frames:async()=>[],audio:async(start,end)=>{windows.push([start,end]);return [{text:String(start)},{designAudioWav:'fixture'}]},units:{},save(){},progress(){},limit:createModelLimiter(),generate:async()=>{calls++;return {text:'{"clips":[]}',modelVersion:'test'}}};
  await analyzeVideoTrack(options);assert.deepEqual(windows,[[0,11],[9,21],[19,21]]);await analyzeVideoTrack(options);assert.equal(calls,3);
  await assert.rejects(analyzeVideoTrack({...options,units:{},generate:async()=>{calls++;throw Error('upstream')}}));assert.equal(calls,4);
});
