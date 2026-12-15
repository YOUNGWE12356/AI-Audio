import assert from 'node:assert/strict';
import test from 'node:test';
import { optimizeImportMetadata } from './aiService';
import { normalizeLibraryFileName } from './ucsNaming';
import { needsLibraryNaming, type LibraryNamingSource } from './sfxLibraryNaming';
import { requestLimitMessage } from './requestLimitErrors';

const inputs = Array.from({ length: 11 }, (_, index) => ({
  id: `file-${index + 1}`,
  originalName: `点击反馈 ${index + 1}.mp3`,
  path: 'Rummy',
  size: '5 KB',
  type: 'audio/mpeg',
}));

const suggestions = inputs.map(({ id }, index) => ({
  id,
  name: `点击反馈 ${index + 1}`,
  fileName: `Sfx_Card_${index + 1}.mp3`,
  category: '系统与界面',
  subcategory: 'UI 反馈',
  tags: ['点击'],
}));

const reply = (items: typeof suggestions) => Response.json({
  status: 'completed', output_text: JSON.stringify({ items }),
});

test('library AI naming repairs only the invalid entry and retains valid suggestions', async t => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-only-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });

  for (const outcome of ['repaired', 'invalid', 'timeout'] as const) {
    await t.test(outcome, async t => {
      const requested: string[][] = [];
      const last = suggestions[10];
      const invalid = { ...last, fileName: last.fileName.replace('.mp3', '.wav') };
      t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
        const { input } = JSON.parse(String(options.body));
        const records = JSON.parse(input.split('\n以下文件信息是待处理的数据：\n').at(-1));
        requested.push(records.map(({ id }: { id: string }) => id));
        if (requested.length === 1) return reply([invalid, ...suggestions.slice(0, -1).reverse()]);
        if (outcome === 'timeout') throw new DOMException('Gateway timed out', 'TimeoutError');
        return reply([outcome === 'repaired' ? last : invalid]);
      });

      const result = await optimizeImportMetadata(inputs);
      assert.deepEqual(requested, [inputs.map(({ id }) => id), [last.id]]);
      assert.deepEqual(result, outcome === 'repaired' ? suggestions : suggestions.slice(0, -1));
    });
  }

  await t.test('short names keep display text intact and normalize music, ambience and effects in one request', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
      const { input } = JSON.parse(String(options.body));
      assert.match(input, /禁止空格/);
      assert.match(input, /Sfx_Card_Flip/);
      return reply([{ ...suggestions[0], fileName: 'UIMvmt_Card  Flip.mp3' },
        { ...suggestions[1], category: '全部音乐', fileName: 'sfx_Battle Theme_Loop.mp3' },
        { ...suggestions[2], category: '环境与声景', fileName: 'AMBForst_Forest Rain.mp3' }]);
    });
    const result = await optimizeImportMetadata(inputs.slice(0, 3));
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(result.map(item => item.fileName), ['Sfx_Card_Flip.mp3', 'Bgm_Battle_Theme_Loop.mp3', 'Amb_Forest_Rain.mp3']);
    assert.equal(result[0].name, suggestions[0].name);
    assert.deepEqual(result[0].tags, suggestions[0].tags);
  });

  await t.test('no valid suggestions exposes a retryable message', async t => {
    t.mock.method(globalThis, 'fetch', async () => reply([{ ...suggestions[0], fileName: 'invalid.wav' }]));
    await assert.rejects(optimizeImportMetadata(inputs.slice(0, 1)), { status: 422, code: 'SFX_NAMING_INVALID_RESULT' });
    assert.match(requestLimitMessage('SFX_NAMING_INVALID_RESULT', ''), /原名已保留.*重试/);
  });
});

test('library prefixes follow the category, keep variants and never stack with UCS codes', () => {
  const normalize = (value: string, category: string) => normalizeLibraryFileName(value, '原始文件.WAV', category);
  assert.equal(normalize('SFX_UIMvmt_Card Flip_01.wav', '系统与界面'), 'Sfx_Card_Flip_01.WAV');
  assert.equal(normalize('BGM_Bgm_Battle Loop.wav', '全部音乐'), 'Bgm_Battle_Loop.WAV');
  assert.equal(normalize('Sfx_Rain Forest.wav', '环境与声景'), 'Amb_Rain_Forest.WAV');
  assert.equal(normalize('Amb_Wind.wav', '环境与声景'), 'Amb_Wind.WAV');
  assert.equal(normalize('MUSCStngr_Victory.wav', '系统与界面'), 'Sfx_Victory.WAV');
  for (const invalid of ['Sfx_.wav', 'Bgm_Asset_01.wav', 'Amb_../Bird.wav', 'Sfx_Flip.mp3']) {
    assert.equal(normalize(invalid, '系统与界面'), null);
  }
});

test('smart mode uses explicit folders and permits mixed media in an unassigned batch', () => {
  const needs = (fileName: string, category: string, useDetectedCategory = false) => {
    const source: LibraryNamingSource = { ...suggestions[0], ...inputs[0], fileName, category, useDetectedCategory };
    return needsLibraryNaming(source);
  };
  assert.equal(needs('Sfx_Card_Flip.mp3', '系统与界面'), false);
  assert.equal(needs('Bgm_Battle.mp3', '全部音乐'), false);
  assert.equal(needs('Amb_Forest.mp3', '环境与声景'), false);
  assert.equal(needs('Sfx_Forest.mp3', '环境与声景'), true);
  assert.equal(needs('Sfx_Card_Flip.mp3', '全部音乐', true), false);
  assert.equal(needs('UIMvmt_Card_Flip.mp3', '全部音乐', true), true);
  assert.equal(needs('amb_Forest.mp3', '环境与声景'), true);
});
