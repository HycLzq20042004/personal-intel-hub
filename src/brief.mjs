function markdownText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/([\\`*_{}\[\]()#+!|~])/g, '\\$1');
}

function link(url) {
  return '<' + new URL(url).href.replaceAll('>', '%3E').replaceAll('<', '%3C') + '>';
}

export function markdownBrief(store, params) {
  const { q, category, filter, sort } = params;
  const { rows } = store.matchingItems({ q, category, filter, sort });
  const lines = ['# 个人情报简报', '', '导出时间　' + new Date().toISOString(),
    '筛选　' + [category || '全部分类', filter || '全部状态', q || '全部关键词', sort || '默认排序'].map(markdownText).join(' / '),
    '条目数　' + rows.length];
  for (const { id } of rows) {
    const item = store.item(id);
    lines.push('', '## ' + markdownText(item.title), '', '分类　' + markdownText(item.category),
      '', markdownText(item.summary), '', '原文　' + link(item.url),
      '', '官方截止　' + (item.deadline ? markdownText(item.deadline) + '　依据 ' + link(item.deadline_evidence) : '未记录'));
    if (item.ai_status === 'done') lines.push('', 'AI 摘要　' + markdownText(item.ai_summary),
      '', 'AI 相关度　' + item.ai_score + '/100　' + markdownText(item.ai_reason));
    else lines.push('', 'AI 分析　' + ({ none: '尚未分析', failed: '分析失败', pending: '等待结果' }[item.ai_status] || '尚未分析'));
  }
  return lines.join('\n') + '\n';
}
