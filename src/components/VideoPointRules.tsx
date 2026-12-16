export function VideoPointRules({ rules }: { rules?: string[][] }) {
  if (!rules?.length) return null;
  return <details className="mt-3 border-t border-slate-100 pt-2 text-slate-600">
    <summary className="cursor-pointer font-semibold text-slate-700">视频生成音频积分规则</summary>
    <dl className="mt-2 divide-y divide-slate-100 leading-relaxed">
      {rules.map(([label, description]) => <div key={label} className="py-1.5">
        <dt className="font-medium text-slate-800">{label}</dt>
        <dd>{description}</dd>
      </div>)}
    </dl>
    <p className="mt-1 leading-relaxed">每次成功调用单独结算。搜索后再生成音效，两项分别计费。补做时复用已完成素材不重复扣分。</p>
    <p className="mt-1 leading-relaxed">本地剪辑、试听、混音和下载免费。调用 AI 命名时按文本分析计费。</p>
  </details>;
}
