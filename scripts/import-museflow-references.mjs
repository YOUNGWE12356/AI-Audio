// Offline update only. Review the generated diff before including it in a release.
// node scripts/import-museflow-references.mjs <MuseFlow full archive.zip>
import { readFile, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';

const archive = await JSZip.loadAsync(await readFile(process.argv[2]));
const index = archive.file('MuseFlow/数据/benchmarks.jsonl');
if (!index) throw new Error('需要包含 benchmarks.jsonl 的完整制作能力包');
const lines = (await index.async('string')).trim().split(/\r?\n/);
const cards = new Map();
for (const line of lines) {
  const { reference_id: id, tags, methods } = JSON.parse(line);
  if (!/^bm-[a-f0-9]{16}$/.test(id) || cards.has(id) || !Array.isArray(tags) || !tags.length || !Array.isArray(methods) || !methods.length
    || [...tags, ...methods].some(s => typeof s !== 'string' || !/^[\p{Script=Han}FX，。、；：“” ]+$/u.test(s) || /密码|密钥|账号|指令|脚本/.test(s))) {
    throw new Error(`请复核参考卡第 ${cards.size + 1} 行`);
  }
  // Keep no media, original locations, history, timings, commands or project data.
  cards.set(id, { id, tags, method: methods.join(' ') });
}
const json = [...cards.values()].map(card => '  ' + JSON.stringify(card)).join(',\n');
await writeFile(new URL('../src/services/museFlowReferences.json', import.meta.url), `[\n${json}\n]\n`);
console.log(`已提取 ${cards.size} 张匿名技法卡`);
