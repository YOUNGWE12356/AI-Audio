import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { generateAiContent } from './aiGateway';
import { setVideoResolver, VIDEO_REFERENCE } from './nativeVideo';
import { analyzeVideoTrack, createModelLimiter } from './videoTrackAnalysis';
import { normalizeMusicVisualInput } from './musicVisualPrompt';
import { analyzeSfxBatch, normalizeSfxBatchInput } from './sfxBatchServer';

const source = { mimeType: VIDEO_REFERENCE, data: randomUUID() };
const contents = [{ text: '分析原视频' }, { inlineData: source }];
const bytes = new Blob(['entire video bytes'], {type:'video/mp4'});
const withFixture = async (work: (counts: {fallback: number; deletes: number; requests: number}) => Promise<void>) => {
  const env = process.env, original = globalThis.fetch;
  process.env = { ...env, OPENAI_API_KEY: 'test', OPENAI_MODEL: 'gpt-6.3-astra', OPENAI_BASE_URL: 'https://test.invalid/' + randomUUID(), NATIVE_VIDEO_API_KEY: '' };
  const counts = {fallback: 0, deletes: 0, requests: 0};
  setVideoResolver(async ({id}) => {
    assert.equal(id, source.data);
    return { blob: bytes, extension: 'mp4', hasAudio: true, fallback: async () => {
      counts.fallback++;
      return Array.from({length:48},(_,i)=>({mimeType:'image/jpeg',data:'/9j/',label:`时间 ${i} 秒`}));
    } };
  });
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'DELETE') { counts.deletes++; return Response.json({deleted:true}); }
    if (String(url).endsWith('/files')) {
      const form = init?.body as FormData;
      assert.equal(form.get('purpose'), 'user_data');
      assert.equal(await (form.get('file') as Blob).text(), await bytes.text());
      return Response.json({id:'file-full'});
    }
    counts.requests++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.tools[0].type,'video_read');
    assert.equal(body.store,false);
    assert.deepEqual(body.input[0].content.at(-1),{type:'input_video_reference',execution:'server',file_id:'file-full'});
    return Response.json({ output_text:'{"items":[]}', output:[
      {type:'video_read_call', file_id:'file-full', call_id:'a', status:'completed',execution:'server'},
      {type:'video_read_call_output',call_id:'a',status:'completed',output:{frames:[{timestamp_seconds:3}],audio:{start_seconds:0}}},
    ] });
  };
  try { await work(counts); } finally { setVideoResolver(); globalThis.fetch = original; process.env = env; }
};

test('hosted reads use full bytes, require both modalities and clean up files', () => withFixture(async counts => {
  const result = await generateAiContent({contents});
  assert.deepEqual(result.videoRead,{frameTimes:[3],audioStarts:[0]});
  assert.deepEqual(counts,{requests:1,deletes:1,fallback:0});
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).endsWith('/responses')
    ? Response.json({output_text:'请上传视频',output:[]}) : fetch(url,init);
  await assert.rejects(generateAiContent({contents}),/无法确认/);
  assert.equal(counts.deletes,2);
  assert.equal(counts.fallback,0);
}));

test('only unsupported routes trigger the dense fallback, not quota, auth, timeout or cancellation', () => withFixture(async counts => {
  for (const status of [401,403,429,504]) {
    globalThis.fetch = async () => Response.json({}, {status});
    await assert.rejects(generateAiContent({contents}),new RegExp(String(status)));
  }
  assert.equal(counts.fallback,0);
  let filesRequests = 0;
  globalThis.fetch = async (url,init) => {
    if (String(url).endsWith('/files')) { filesRequests++; return Response.json({}, {status:404}); }
    const body=JSON.parse(String(init?.body));
    assert.equal(body.tools,undefined);
    assert.equal(body.input[0].content.filter((p:any)=>p.type==='input_image').length,48);
    return Response.json({output_text:'done'});
  };
  await assert.rejects(generateAiContent({contents,signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal((await generateAiContent({contents})).fallbackFrames,48);
  assert.equal(counts.fallback,1);
  await generateAiContent({contents});
  assert.equal(filesRequests,1);
}));

test('tool rejection cleans up uploads and only falls back when there is no usage', () => withFixture(async counts => {
  const fetch = globalThis.fetch;
  let charged = true;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/responses')) return fetch(url, init);
    const body = JSON.parse(String(init?.body));
    if (!body.tools) return Response.json({ output_text: 'done' });
    return Response.json({ error: { message: 'Unsupported tool: video_read' },
      ...(charged ? { usage: { input_tokens: 10 } } : {}) }, { status: 400 });
  };
  await assert.rejects(generateAiContent({contents}), /Unsupported tool/);
  assert.equal(counts.fallback, 0);
  assert.equal(counts.deletes, 1);
  charged = false;
  assert.equal((await generateAiContent({contents})).fallbackFrames, 48);
  assert.equal(counts.fallback, 1);
  assert.equal(counts.deletes, 2);
}));

test('music and batch inputs keep a single opaque original, batch does not split on the native path', () => withFixture(async counts => {
  const body = {sourceType:'video',files:[source],videoDuration:10};
  assert.equal(normalizeMusicVisualInput(body).files[0].data,source.data);
  assert.throws(()=>normalizeMusicVisualInput({...body,files:[{...source,data:'../video.mp4'}]}));
  await analyzeSfxBatch(normalizeSfxBatchInput(body));
  assert.deepEqual(counts,{requests:1,deletes:1,fallback:0});
}));

test('music, effects and subtitle tracks read original before extracting any images',async()=>{
  for (const track of ['bgm','sfx','dubbing'] as const) {
    const clips=await analyzeVideoTrack({track,input:{fileName:'test.mp4',requirements:'',sourceVersion:'1',videoDuration:1,tracks:[track]},
      original:source,signal:new AbortController().signal,units:{},save(){},progress(){},limit:createModelLimiter(),
      frames:async()=>{ throw Error('unexpected frames'); },generate:async request=>{
        assert.equal(request.ownVideoFallback,true);
        assert.equal((request.contents as any[])[1].inlineData.data,source.data);
        return {modelVersion:'test',text:JSON.stringify({clips:[{trackId:track,prompt:'test',name:'测试',startTime:0,duration:1}],
          frames:[0,.5].map(timestamp=>({timestamp,text:'测试',speaker:'unknown',uncertain:false}))})};
      }});
    assert.equal(clips.length,1);
    assert.equal(clips[0].trackId,track);
  }
});
