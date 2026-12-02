import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, readFile } from 'node:fs/promises';
import { DEFAULT_SOURCES } from '../src/defaults.mjs';
import { localAI } from './ai-mock.mjs';
import { chromium } from 'playwright-core';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startServer } from '../server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await using cleanup = new AsyncDisposableStack();
const dataDir = await mkdtemp(path.join(tmpdir(), 'pic-browser-'));
cleanup.defer(() => rm(dataDir, { recursive: true, force: true }));
const evidence = process.env.PIC_EVIDENCE_DIR || path.join(dataDir, 'evidence');
await mkdir(evidence, { recursive: true });

const synthetic = process.env.PIC_BROWSER_FIXTURE !== '0';
const fixtureFetcher = async () => ({
  status: 200,
  url: 'https://api.github.com/repos/microsoft/vscode/releases',
  headers: {},
  text: JSON.stringify(
    [1, 2, 3].map(n => ({
      name: `【合成测试】编辑器版本 ${n}`,
      html_url: `https://example.org/synthetic-release-${n}`,
      body: '仅用于隔离浏览器交互验收的合成内容，不代表外部网站实际信息。API Release 测试。',
      published_at: `2026-11-0${n}T00:00:00Z`,
    })),
  ),
});

// The supervised acceptance run starts with all three cold files. Reset only the
// disposable copy to the empty fixture expected by the original browser cases.
if (synthetic && process.env.PIC_BROWSER_COLD === '1') {
  const file = path.join(dataDir,'intelligence.sqlite');
  for (const suffix of ['','-wal','-shm']) await copyFile(path.join(root,'.overnight','backup-20261202','intelligence.sqlite'+suffix),file+suffix);
  const fixture = new DatabaseSync(file);
  try {
    fixture.exec('BEGIN; DELETE FROM changes; DELETE FROM occurrences; DELETE FROM notifications; DELETE FROM items; DELETE FROM checks; DELETE FROM sources; COMMIT;');
  } finally { fixture.close(); }
}
const serverOptions = {
  port: 0,
  dataDir,
  seed: false,
  schedule: false,
  ...(synthetic ? { fetcher: fixtureFetcher } : {}),
};

let app = await startServer(serverOptions);
cleanup.defer(() => app.close());
const browser = await chromium.launch({ channel: 'msedge', headless: true });
cleanup.defer(() => browser.close());
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
page.setDefaultTimeout(20000);

const report = {
  at: new Date().toISOString(),
  browser: 'Microsoft Edge / Playwright',
  realNetwork: !synthetic,
  fixtureMode: synthetic,
  data: path.relative(root, dataDir),
  checks: [],
  errors: [],
  badResponses: [],
  cspViolations: [],
};

await page.exposeFunction('reportCspViolation', directive => report.cspViolations.push(directive));
await page.addInitScript(() => {
  document.addEventListener('securitypolicyviolation', event => {
    void window.reportCspViolation(event.effectiveDirective);
  });
});
page.on('pageerror', error => report.errors.push(error.message));
page.on('console', msg => {
  if (msg.type() === 'error') report.errors.push('console.error: ' + msg.text());
  if (msg.type() === 'warning' && /Content.Security.Policy|\bCSP\b/i.test(msg.text())) report.cspViolations.push(msg.text());
});
page.on('response', res => {
  if (res.url().startsWith(`http://127.0.0.1:${app.port}`) && res.status() >= 400) {
    report.badResponses.push(`${res.status()} ${res.url()}`);
  }
});

const pass = s => {
  if (synthetic) s = '[隔离模拟网络，不是真实获取] ' + s.replaceAll('真实', '');
  report.checks.push(s);
  console.log('PASS', s);
};

const route = async hash => {
  await page.goto(`http://127.0.0.1:${app.port}/#${hash}`);
  await page.locator('#main h1').waitFor();
};

const screenshot = async name => {
  await page.screenshot({ path: path.join(evidence, name + '.png'), fullPage: true });
};

try {
  await route('home');
  await page.getByRole('button', { name: '＋ 添加信息源', exact: true }).first().click();
  const sourceTitle = synthetic ? '【合成测试】VS Code 交互验收' : 'Node.js 官方博客 RSS';
  const sourceUrl = synthetic ? 'https://github.com/microsoft/vscode' : 'https://nodejs.org/en/feed/blog.xml';
  const expectedType = synthetic ? 'GitHub 项目' : 'RSS / Atom';
  await page.locator('#source-form [name=name]').fill(sourceTitle);
  await page.locator('#source-form [name=url]').fill(sourceUrl);
  await page.locator('#detect-hint').filter({ hasText: expectedType }).waitFor();
  pass('输入网址实时自动识别来源类型');

  await page.locator('#source-form [name=keywords]').fill('Release,API,Node,Security');
  await page.locator('#source-form [name=notify]').check();
  await page.locator('#modal').getByRole('button', { name: '测试连接', exact: true }).click();
  await page.locator('#connection-result').filter({ hasText: '可自动监测' }).waitFor({ timeout: 45000 });
  pass('真实公开来源连接测试通过');

  await page.getByRole('button', { name: '保存来源', exact: true }).click();
  await page.locator('#modal').waitFor({ state: 'hidden' });

  await route('sources');
  const sourceCard = page.locator('.source-card').filter({ hasText: sourceTitle });
  await sourceCard.getByRole('button', { name: '检查更新', exact: true }).click();
  await page.locator('.source-card .badge').filter({ hasText: '自动检查成功' }).waitFor({ timeout: 45000 });
  pass('保存来源后获取真实公开来源更新');

  const list = app.store.items();
  assert.ok(list.total > 0);
  report.sample = { title: list.items[0].title, url: list.items[0].url, count: list.total };
  await screenshot('sources');

  await route('intelligence');
  await page.locator('.item-card').first().waitFor();
  assert.equal(await page.locator('.item-card').count(), Math.min(list.total, 30));
  await page.locator('.tag-chip').first().waitFor();
  pass('真实更新与匹配标签芯片出现在情报列表');

  await page.getByRole('button', { name: '科研技术', exact: true }).click();
  await page.getByText('这里还没有信息', { exact: true }).waitFor();
  await page.getByRole('button', { name: '重置全部筛选', exact: true }).click();
  await page.locator('.item-card').first().waitFor();
  await page.locator('#search').fill('this-does-not-exist-123456');
  await page.getByText('这里还没有信息', { exact: true }).waitFor();
  await page.locator('[data-action=clear-search]').click();
  await page.locator('.item-card').first().waitFor();
  pass('分类、搜索、清空与重置筛选流程');
  await screenshot('intelligence');

  await page.locator('.bell').click();
  await page.locator('#notifications .notification-row').first().waitFor();
  await screenshot('notifications');

  const notificationCount = app.store.counts().notifications;
  assert.ok(notificationCount > 0);
  const firstNotification = app.store.notifications()[0];
  await page.locator('#notifications [data-action=open-notification]').first().click();
  await page.locator('#modal .detail-title').waitFor();
  pass('点击真实通知进入对应详情');

  await page.locator('#modal [data-action=read-item]').click();
  await page.getByRole('button', { name: '标记未读', exact: true }).waitFor();
  assert.equal(app.store.counts().unread, list.total - 1);
  assert.equal(app.store.counts().notifications, notificationCount - 1);

  await page.locator('#modal [data-action=favorite-detail]').click();
  await page.locator('#modal').getByRole('button', { name: '取消收藏', exact: true }).waitFor();
  pass('详情页原地标记已读与收藏状态保存');

  await page.locator('#item-form [name=category]').selectOption('科研技术');
  await page.locator('#item-form [name=priority]').selectOption('P0');
  await page.locator('#item-form [name=tags]').fill('VSCode,Editor');
  await page.locator('#item-form button[type=submit]').click();
  await page.locator('#toast').filter({ hasText: '已保存' }).waitFor();
  const patched = app.store.item(firstNotification.item_id);
  assert.equal(patched.category, '科研技术');
  assert.equal(patched.priority, 'P0');
  pass('详情页分类、标签与 P0 升级持久保存');

  await page.locator('[data-action=close-modal]').click();
  await page.locator('#modal').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => location.hash), '#intelligence');
  pass('关闭详情弹窗自动清理 URL Hash');

  await route('home');
  await screenshot('home');

  await route('sources');
  await sourceCard.getByRole('button', { name: '停用', exact: true }).click();
  await sourceCard.getByRole('button', { name: '启用', exact: true }).waitFor();
  assert.equal(await sourceCard.getByRole('button', { name: '检查更新', exact: true }).isDisabled(), true);
  pass('停用来源后禁止检查');

  await sourceCard.getByRole('button', { name: '启用', exact: true }).click();
  await sourceCard.getByRole('button', { name: '停用', exact: true }).waitFor();
  app.service.now = () => Date.now() + 120000;
  await sourceCard.getByRole('button', { name: '检查更新', exact: true }).click();
  await page
    .locator('#toast')
    .filter({ hasText: '检查成功' })
    .or(page.locator('#toast').filter({ hasText: 'HTTP 304' }))
    .waitFor({ timeout: 45000 });
  assert.equal(app.store.items().total, list.total);
  assert.equal(app.store.notifications().length, notificationCount);
  pass('重新启用与再次真实获取，不重复生成卡片和通知');

  await sourceCard.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#source-form [name=name]').fill('项目源 · 已编辑');
  await page.getByRole('button', { name: '保存来源', exact: true }).click();
  await page.locator('#modal').waitFor({ state: 'hidden' });
  await page.reload();
  await page.getByRole('heading', { name: '项目源 · 已编辑' }).waitFor();
  pass('编辑来源后刷新持久化');

  await page.getByRole('button', { name: '＋ 添加信息源' }).click();
  await page.locator('#source-form [name=name]').fill('X 手动关注验证');
  await page.locator('#source-form [name=url]').fill('https://x.com/thsottiaux');
  await page.locator('#modal').getByRole('button', { name: '测试连接', exact: true }).click();
  await page.locator('#connection-result').filter({ hasText: '仅支持手动关注' }).waitFor();
  await page.getByRole('button', { name: '保存来源', exact: true }).click();
  await page.locator('#modal').waitFor({ state: 'hidden' });
  pass('受限社交平台真实显示仅手动，不伪装抓取');

  await route('intelligence');
  await page.getByRole('button', { name: '手动添加信息', exact: true }).click();
  await page.locator('#manual-form [name=title]').fill('【合成验收样本】手动输入与截止提醒');
  await page.locator('#manual-form [name=url]').fill('https://example.org/pic-test-only');
  await page
    .locator('#manual-form [name=content]')
    .fill('这是一条仅用于独立测试数据库的合成样本，不是真实机会，不进入正式应用数据。');
  await page
    .locator('#manual-form [name=deadline]')
    .fill(await page.evaluate(() => new Date(Date.now() + 3600000).toLocaleString('sv-SE').slice(0, 16).replace(' ', 'T')));
  await page.locator('#manual-form [name=deadlineEvidence]').fill('https://example.org/pic-test-only');
  await page.getByRole('button', { name: '保存信息', exact: true }).click();
  await page.locator('#modal').waitFor({ state: 'hidden' });
  assert.ok(app.store.notifications().some(n => n.priority === 'P0'));
  pass('手动录入与截止通知（隔离合成样本）');

  const manual = app.store.items({ q: '合成验收样本' }).items[0];
  await page.locator(`[data-action=detail][data-id="${manual.id}"]`).click();
  await page.getByRole('button', { name: '忽略', exact: true }).click();
  await page.getByRole('button', { name: '恢复信息', exact: true }).waitFor();
  assert.equal(app.store.item(manual.id).ignored, true);
  await page.locator('[data-action=close-modal]').click();
  pass('忽略与详情状态原地同步');

  await route('diagnostics');
  await page.getByRole('link', { name: '导出本地 JSON 备份', exact: true }).waitFor();
  await page.getByRole('button', { name: '网络与 Token 设置', exact: true }).click();
  await page.locator('#settings-form').waitFor();
  await page.locator('[data-action=close-modal]').first().click();
  await screenshot('diagnostics');
  pass('运行诊断页、网络配置弹窗与本地备份入口正常渲染');

  const before = app.store.counts();
  const savedSource = app.store.sources().find(s => s.name === '项目源 · 已编辑');
  await app.close();
  app = await startServer(serverOptions);
  await route('intelligence');
  assert.deepEqual(app.store.counts(), before);
  assert.equal(app.store.item(firstNotification.item_id).favorite, true);
  assert.equal(app.store.source(savedSource.id).name, savedSource.name);
  pass('服务重启后来源、已读、收藏、P0 与通知完整持久化');

  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const r of ['home', 'intelligence', 'sources', 'diagnostics']) {
      await route(r);
      if (r === 'intelligence') await page.locator('.item-card').first().waitFor();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(overflow, false, `${r} at ${width}`);
      if (r !== 'diagnostics') await screenshot(`${r}-${width}`);
    }
  }
  pass('1024 与 390 像素四页无横向溢出');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await route('sources');
  const social = page.locator('.source-card').filter({ hasText: 'X 手动关注验证' });
  await social.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await social.waitFor({ state: 'detached' });
  pass('应用内确认弹窗删除来源操作');

  await route('intelligence');
  await page.locator('#select-page').check();
  const shown = await page.locator('.item-select').count();
  assert.equal(await page.locator('.item-select:checked').count(), shown);
  await page.locator('#select-page').uncheck();
  assert.equal(await page.locator('.item-select:checked').count(), 0);
  await page.locator('.item-select').first().check();
  await page.getByRole('button', { name: '批量收藏', exact: true }).click();
  await page.locator('#toast').filter({ hasText: '匹配 1 条' }).waitFor();
  await page.locator('#batch-scope').selectOption('filtered');
  await page.getByRole('button', { name: '批量标已读', exact: true }).click();
  await page.locator('#toast').filter({ hasText: `匹配 ${app.store.items().total} 条` }).waitFor();
  assert.equal(app.store.counts().unread, 0);
  pass('本页全选、取消、指定收藏与筛选范围标已读同步');

  // Change the isolated fixture to a past deadline, then verify interaction on the grey card.
  app.store.patchItem(manual.id, { ignored: false, deadline: '2020-01-01T00:00:00.000Z', deadlineEvidence: manual.url });
  await page.reload();
  await page.locator('.expired .badge').filter({ hasText: '已过期' }).waitFor();
  await page.locator('.expired .card-title').first().click();
  await page.locator('#modal .detail-title').waitFor();
  await page.locator('[data-action=close-modal]').click();
  pass('已过期卡片标签与详情交互');

  await route('diagnostics');
  if (synthetic) {
    await page.locator('#theme').selectOption('dark');
    await page.reload();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await page.locator('#theme').selectOption('light');
    assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
    await page.emulateMedia({colorScheme:'dark'});
    await page.locator('#theme').selectOption('system');
    assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).colorScheme),'dark');
    pass('深色、浅色、跟随系统及主题持久化');

    const def = DEFAULT_SOURCES.find(s=>s.name==='HKPC Careers');
    const sample=app.store.saveSource({...def,interval:60,notify:false});
    await route('sources');
    await page.getByRole('button',{name:'检查推荐配置差异'}).click();
    await page.locator('[name="align-source"][value="'+sample.id+'"]').check();
    await page.getByRole('button',{name:'应用所选推荐配置'}).click();
    await page.locator('#modal').waitFor({state:'hidden'});
    assert.equal(app.store.source(sample.id).interval,def.interval);
    assert.equal(app.store.source(sample.id).notify,true);
    pass('推荐配置差异弹窗对齐已选来源');

    const mock=await localAI();cleanup.defer(mock.close);
    await page.getByRole('button',{name:'配置 AI 分析'}).click();
    const form=page.locator('#ai-form');
    await form.locator('[name=enabled]').check();
    await form.locator('[name=baseUrl]').fill(mock.baseUrl);
    await form.locator('[name=model]').fill('fixture');
    await form.locator('[name=apiKey]').fill(mock.key);
    await form.locator('[name=profilePrompt]').fill(randomUUID());
    await page.getByRole('button',{name:'测试 AI 连接'}).click();
    await page.getByText('AI 连接成功',{exact:true}).waitFor();
    await page.getByRole('button',{name:'保存 AI 设置'}).click();
    await page.locator('#modal').waitFor({state:'hidden'});
    await page.getByRole('button',{name:'配置 AI 分析'}).click();
    assert.equal(await form.locator('[name=apiKey]').inputValue(),'');
    assert.equal(await form.locator('[name=profilePrompt]').inputValue(),'');
    await page.locator('#modal [data-action=close-modal]').click();
    pass('AI 草稿连接测试、保存与敏感字段隐藏');

    await route('intelligence');
    const target=app.store.items().items.find(item=>item.priority==='P1');
    await page.locator('[data-action=detail][data-id="'+target.id+'"]').click();
    await page.getByRole('button',{name:'分析此条情报'}).click();
    await page.getByRole('button',{name:'采纳 P0'}).click();
    await page.locator('#detail-status-line').getByText('P0 重要提醒').waitFor();
    assert.equal(app.store.item(target.id).ai_score,89);
    await page.getByRole('button',{name:'采纳建议标签'}).click();
    await page.waitForFunction(()=>document.querySelector('#item-form [name=tags]')?.value.includes('硬件'));
    await page.locator('#modal [data-action=close-modal]').click();
    pass('单条 AI 摘要、原文对照与手动采纳 P0 和标签');

    await page.locator('#batch-scope').selectOption('filtered');
    page.once('dialog',dialog=>dialog.accept());
    await page.getByRole('button',{name:'批量 AI 分析'}).click();
    await page.locator('#toast').filter({hasText:'AI 分析完成'}).waitFor();
    await page.locator('[data-filter=ai-high]').click();
    await page.locator('#item-sort').selectOption('score');
    await page.locator('.ai-preview').first().waitFor();
    const download=page.waitForEvent('download');
    await page.locator('#markdown-export').click();
    const brief=await readFile(await (await download).path(),'utf8');
    assert.ok(brief.includes('AI 相关度　89/100'));
    assert.ok(brief.includes('ai-high'));
    pass('按筛选批量分析、高分排序与 Markdown 文件下载');
    for (const width of [390,1024]) {
      await page.setViewportSize({width,height:900});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    }
    pass('AI 结果在移动端与平板列表布局正常');
    await route('diagnostics');
  }
  await page.locator('#backup-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(app.store.exportData())) });
  await page.getByRole('button', { name: '执行导入', exact: true }).click();
  await page.locator('#import-result').filter({ hasText: '情报新增 0' }).waitFor();
  await page.getByRole('button', { name: '安全停止本地服务' }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(app.store.db.isOpen, true);
  await page.getByRole('button', { name: '安全停止本地服务' }).click();
  await page.getByRole('button', { name: '确认停服', exact: true }).click();
  await page.getByRole('heading', { name: '已接受停服请求' }).waitFor();
  await app.close();
  assert.equal(app.store.db.isOpen, false);
  pass('诊断页导入统计、取消停服与确认停服反馈');

  assert.equal(report.errors.length, 0, 'Page/console errors: ' + report.errors.join('; '));
  assert.equal(report.badResponses.length, 0, 'Bad HTTP responses: ' + report.badResponses.join('; '));
  assert.deepEqual(report.cspViolations, []);
  pass('浏览器 CSP 违规事件与策略告警为零');
  pass('浏览器 0 脚本错误且本地资源 0 个 404/500');
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.failure = error.stack;
  await screenshot('browser-failure');
  throw error;
} finally {
  await writeFile(path.join(evidence, 'browser.json'), JSON.stringify(report, null, 2));
}
