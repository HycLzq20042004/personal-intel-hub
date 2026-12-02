const $ = s => document.querySelector(s);
const esc = v =>
  String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setTheme(value) {
  if (['light', 'dark'].includes(value)) document.documentElement.dataset.theme = value;
  else delete document.documentElement.dataset.theme;
  $('#theme').value = document.documentElement.dataset.theme || 'system';
}
setTheme(localStorage.getItem('theme'));
$('#theme').addEventListener('change', e => { setTheme(e.target.value); localStorage.setItem('theme', e.target.value); });

const state = {
  sort: 'latest',
  token: '',
  categories: [],
  sources: [],
  counts: { unread: 0, notifications: 0 },
  stats: null,
  network: null,
  category: '',
  filter: '',
  sourceFilter: 'all',
  q: '',
  offset: 0,
  route: 'home',
  generation: 0,
  activeDetailId: null,
};

const TYPES = {
  site: '普通网站',
  rss: 'RSS / Atom',
  github: 'GitHub 项目',
  social: '社交媒体来源',
  manual: '手动信息源',
};

const STATUSES = {
  untested: '尚未验证接入',
  checking: '正在检查',
  ok: '自动检查成功',
  failed: '最近检查失败',
  authorization: '需要授权或额外配置',
  manual: '仅支持手动关注',
  rate_limited: '来源限流，已退避',
  cancelled: '本次检查已取消',
};

const formatDate = v =>
  v
    ? new Date(v).toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '未知';

const toLocalDatetimeInput = isoStr => {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const extLink = (url, label) =>
  `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>`;

let toastTimer;
function toast(text) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = text;
  clearTimeout(toastTimer);
  if (typeof el.showPopover === 'function') {
    try {
      if (!el.matches(':popover-open')) el.showPopover();
    } catch {
      // Fallback gracefully if popover cannot open.
    }
  }
  toastTimer = setTimeout(() => {
    el.textContent = '';
    if (typeof el.hidePopover === 'function') {
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch {
        // Ignore if already closed.
      }
    }
  }, 4200);
}

async function api(url, method = 'GET', input, retried = false) {
  const response = await fetch('/api' + url, {
    method,
    headers: {
      ...(method !== 'DELETE' ? { 'Content-Type': 'application/json' } : {}),
      'X-Local-Token': state.token,
    },
    ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Auto-refresh token once if the local server restarted while the tab stayed open.
    if (response.status === 403 && result.code === 'TOKEN_EXPIRED' && !retried && url !== '/bootstrap') {
      await bootstrap();
      return api(url, method, input, true);
    }
    throw new Error(result.error || '操作失败，请稍后重试。');
  }
  return result;
}

async function bootstrap() {
  const data = await api('/bootstrap');
  Object.assign(state, {
    token: data.token,
    categories: data.categories,
    sources: data.sources,
    counts: data.counts,
    stats: data.stats,
    network: data.network,
    ai: data.ai,
  });
  updateCounts();
}

async function refreshCounts() {
  if (state.stopping) return;
  state.counts = await api('/counts');
  updateCounts();
}

function updateCounts() {
  const badge = $('#notification-count');
  const bell = $('.bell');
  if (badge) badge.textContent = state.counts.notifications;
  if (bell) {
    bell.setAttribute('aria-label', `打开通知，${state.counts.notifications} 条未读`);
    bell.classList.toggle('has-unread', state.counts.notifications > 0);
  }
  document.querySelectorAll('[data-unread]').forEach(e => {
    e.textContent = state.counts.unread;
  });
}

function empty(title, text, actionHtml = '') {
  return `<div class="empty"><strong>${esc(title)}</strong>${esc(text)}${actionHtml ? `<div class="actions">${actionHtml}</div>` : ''}</div>`;
}

function tagList(tags) {
  if (!tags?.length) return '';
  return `<div class="tag-list">${tags
    .slice(0, 8)
    .map(t => `<button type="button" class="tag-chip" data-action="tag-filter" data-tag="${esc(t)}">#${esc(t)}</button>`)
    .join('')}</div>`;
}

function card(item, compact = false) {
  const expired = Date.parse(item.deadline) < Date.now();
  const deadlineSoon =
    item.deadline && Date.parse(item.deadline) > Date.now() && Date.parse(item.deadline) <= Date.now() + 72 * 3600000;
  return `<article class="item-card ${expired ? 'expired' : ''} ${item.read ? '' : 'unread'}" data-item-id="${item.id}">
    <div class="card-top">
      ${compact || state.route !== 'intelligence' ? '' : `<input type="checkbox" class="item-select" value="${item.id}" aria-label="选择 ${esc(item.title)}">`}
      <span class="badge ${item.priority === 'P0' ? 'urgent' : ''}">${item.priority === 'P0' ? 'P0 重要提醒' : 'P1 普通更新'}</span>
      <span class="small muted">${esc(item.category)}</span>
      ${item.mode === 'page' ? '<span class="badge neutral">网页正文监测</span>' : ''}
      ${item.mode === 'structured' ? '<span class="badge neutral">结构化条目</span>' : ''}
      ${expired ? '<span class="badge neutral">已过期</span>' : ''}
      ${deadlineSoon ? '<span class="badge urgent">72h 内截止</span>' : ''}
      ${item.favorite ? '<span class="small">★ 已收藏</span>' : ''}
    </div>
    <h3><button type="button" class="card-title" data-action="detail" data-id="${item.id}">${esc(item.title)}</button></h3>
    <p class="summary">${esc(item.summary)}</p>
    ${item.ai_status === 'done' ? `<div class="ai-preview"><span class="badge ${item.ai_score >= 75 ? 'urgent' : 'neutral'}">AI ${item.ai_score}/100</span>
      <span class="badge neutral">建议 ${esc(item.ai_priority)}</span><p>${esc(item.ai_summary)}</p></div>` : ''}
    ${compact ? '' : tagList(item.tags)}
    <div class="card-footer">
      <div class="card-meta">
        <span>${esc(item.sources.map(s => s.name).join(' · '))}</span>
        <span>${item.published_at ? '发布 ' + formatDate(item.published_at) : '发现 ' + formatDate(item.discovered_at)}</span>
        ${item.deadline ? `<span>截止 ${formatDate(item.deadline)}</span>` : ''}
      </div>
      ${
        compact
          ? ''
          : `<div class="actions">
              ${item.read ? '' : `<button type="button" data-action="quick-read" data-id="${item.id}">标为已读</button>`}
              <button type="button" data-action="favorite" data-id="${item.id}" data-value="${!item.favorite}">${item.favorite ? '取消收藏' : '收藏'}</button>
              ${extLink(item.url, '原文')}
            </div>`
      }
    </div>
  </article>`;
}

function notificationRow(n) {
  return `<article class="notification-row ${n.read ? '' : 'unread'}">
    <div class="card-top">
      <span class="badge ${n.priority === 'P0' ? 'urgent' : ''}">${n.priority === 'P0' ? '重要提醒' : '来源更新'}</span>
      <span class="small muted">${esc(n.category)}</span>
    </div>
    <button type="button" class="card-title" data-action="open-notification" data-id="${n.id}" data-item="${n.item_id}">${esc(n.title)}</button>
    <p>${esc(n.body)}</p>
    <div class="small muted">${esc(n.source)} · ${formatDate(n.created_at)}</div>
    <div class="actions">
      ${n.read ? '' : `<button type="button" data-action="read-notification" data-id="${n.id}">标记已读</button>`}
      <button type="button" data-action="delete-notification" data-id="${n.id}">删除通知</button>
    </div>
  </article>`;
}

async function home(gen) {
  const [important, recent, deadlines, notices, sourcesList] = await Promise.all([
    api('/items?filter=important&limit=5'),
    api('/items?limit=4'),
    api('/items?filter=deadline&limit=5'),
    api('/notifications'),
    api('/sources'),
  ]);
  if (gen !== state.generation) return;
  state.sources = sourcesList;
  const enabledCount = sourcesList.filter(s => s.enabled).length;
  const failedCount = sourcesList.filter(s => s.enabled && ['failed', 'rate_limited'].includes(s.status)).length;

  $('#main').innerHTML = `
    <section class="hero">
      <div>
        <p class="eyebrow">PERSONAL INTELLIGENCE / 个人情报</p>
        <h1>少一些信息噪声，<br>多一点值得关注。</h1>
        <p class="intro muted">把开发动态、职业机会和研究进展放在一起。<br>重要信息提醒你，普通更新留给有空的时候。</p>
        <div class="actions">
          <a class="primary button-link" href="#intelligence">查看全部情报 →</a>
          <button type="button" data-action="check-all">一键检查已启用来源</button>
          <button type="button" data-action="add-source">＋ 添加信息源</button>
        </div>
      </div>
      <aside class="hero-note">
        <strong>你的关注，由你决定</strong>
        <p>默认来源入口已备好；先测试，再启用。未验证的连接不会伪装为监控成功。</p>
        <div class="mini-metrics">
          <div class="mini-metric"><b data-unread>${state.counts.unread}</b><span>未读情报</span></div>
          <div class="mini-metric"><b>${enabledCount} / ${sourcesList.length}</b><span>已启用来源</span></div>
          <div class="mini-metric"><b>${failedCount}</b><span>${failedCount ? '<a href="#sources">待处理异常</a>' : '运行正常'}</span></div>
        </div>
      </aside>
    </section>

    <div class="home-grid">
      <div>
        <section class="panel">
          <div class="section-head">
            <h2>情报与提醒</h2>
            <a href="#intelligence">查看全部 →</a>
          </div>
          ${
            important.items.length
              ? important.items.map(i => card(i, true)).join('')
              : empty('目前没有重要提醒', '普通版本更新不会被自动升级；你可以在任意详情页手动升级为 P0。')
          }
          ${
            !important.items.length && recent.items.length
              ? '<h3 class="muted small mt-sm">最近的普通更新</h3>' +
                recent.items.map(i => card(i, true)).join('')
              : ''
          }
        </section>
        ${
          !recent.total
            ? `<section class="panel">
                <h2>从一个真实来源开始</h2>
                <p class="muted">点击“一键检查已启用来源”、添加官方订阅，或者手动保存一条机会。这里不展示模拟信息。</p>
                <div class="actions">
                  <button type="button" class="primary" data-action="check-all">立即检查默认来源</button>
                  <button type="button" data-action="add-source">添加信息源</button>
                  <button type="button" data-action="add-manual">手动添加信息</button>
                </div>
              </section>`
            : ''
        }
      </div>

      <aside>
        <section class="panel">
          <div class="section-head">
            <h2>即将截止</h2>
            <span class="small muted">未来 72 小时 · 按紧急度排序</span>
          </div>
          ${
            deadlines.items.length
              ? deadlines.items.map(i => card(i, true)).join('')
              : empty('暂无已核实的截止日期', '仅提醒已录入且附有来源证据的日期，不猜测。')
          }
        </section>
        <section class="panel">
          <div class="section-head">
            <h2>最新通知</h2>
            <button type="button" class="quiet small" data-action="notifications">全部 →</button>
          </div>
          ${
            notices.length
              ? notices.slice(0, 3).map(notificationRow).join('')
              : empty('暂无通知', '为关注的来源启用提醒，或录入重要信息。')
          }
        </section>
      </aside>
    </div>`;
}

async function intelligence(gen) {
  $('#main').innerHTML = `
    <div class="page-heading">
      <div>
        <p class="eyebrow">情报列表</p>
        <h1>个人情报</h1>
        <p class="muted">发现有价值的更新，再决定下一步。</p>
      </div>
      <div class="actions">
        <button type="button" data-action="add-manual">手动添加信息</button>
        <button type="button" class="primary" data-action="add-source">＋ 添加信息源</button>
      </div>
    </div>

    <div class="toolbar">
      <div class="search-wrap">
        <input id="search" type="search" aria-label="搜索标题、正文或标签" placeholder="搜索标题、正文或标签（按 / 聚焦，例如 Codex、Robotics）" value="${esc(state.q)}" maxlength="200">
        ${state.q ? '<button type="button" class="search-clear" data-action="clear-search" aria-label="清空搜索">✕</button>' : ''}
      </div>
      <span class="count-label"><b data-unread>${state.counts.unread}</b> 条未读</span>
      <button type="button" data-action="read-all-items" ${state.counts.unread === 0 ? 'disabled' : ''}>全部标为已读</button>
    </div>

    <div class="tabs" role="group" aria-label="情报分类">
      ${['', ...state.categories]
        .map(
          c =>
            `<button type="button" data-action="category" data-category="${esc(c)}" class="${state.category === c ? 'active' : ''}" aria-pressed="${state.category === c}">${esc(c || '全部')}</button>`,
        )
        .join('')}
    </div>

    <div class="filters" role="group" aria-label="信息状态">
      ${[
        ['', '全部状态'],
        ['unread', '未读'],
        ['favorite', '已收藏'],
        ['important', '重要提醒'],
        ['deadline', '即将截止'],
        ['ai-high', 'AI 高分（≥75）'], ['ai-todo', '待 AI 分析'],
        ['ignored', '已忽略'],
      ]
        .map(
          ([id, label]) =>
            `<button type="button" data-action="filter" data-filter="${id}" class="${state.filter === id ? 'active' : ''}" aria-pressed="${state.filter === id}">${label}</button>`,
        )
        .join('')}
      <label>排序 <select id="item-sort">${[['latest','最新入库'],['deadline','截止时间'],['score','AI 相关度']].map(([key,label]) =>
        `<option value="${key}" ${state.sort === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <a id="markdown-export" class="button-link" download>导出 Markdown 简报</a>
      <span id="result-count" class="result-count"></span>
    </div>

    <div id="batch-tools"></div>
    <div id="items">正在读取…</div>
    <div id="pagination"></div>`;
  await loadItems(gen);
}

let displayedFilter;
function updateSelection() {
  const tools = $('#batch-tools fieldset');
  if (!tools) return;
  const boxes = [...document.querySelectorAll('#items .item-select')];
  const count = boxes.filter(box => box.checked).length;
  const page = $('#select-page');
  page.checked = count > 0 && count === boxes.length;
  page.indeterminate = count > 0 && count < boxes.length;
  $('#selected-count').textContent = `已选 ${count} 条`;
  for (const button of tools.querySelectorAll('button')) {
    button.disabled = $('#batch-scope').value === 'selected' && count === 0;
  }
}

document.addEventListener('change', event => {
  if (event.target.id === 'item-sort') {
    state.sort = event.target.value;
    state.offset = 0;
    loadItems().catch(error => toast(error.message));
  }
  if (event.target.id === 'select-page') {
    for (const box of document.querySelectorAll('#items .item-select')) box.checked = event.target.checked;
  }
  if (event.target.matches('#select-page, .item-select, #batch-scope')) updateSelection();
});

let listRequest = 0;
async function loadItems(gen = state.generation) {
  const request = ++listRequest;
  const snapshot = { q: state.q, category: state.category, filter: state.filter };
  if ($('#batch-tools fieldset')) $('#batch-tools fieldset').disabled = true;
  const result = await api(
    '/items?' +
      new URLSearchParams({
        ...snapshot, sort: state.sort,
        limit: 30,
        offset: state.offset,
      }),
  );
  if (gen !== state.generation || request !== listRequest || !$('#items')) return;
  const hasActiveFilter = Boolean(state.q || state.category || state.filter);
  $('#items').innerHTML = result.items.length
    ? result.items.map(i => card(i)).join('')
    : empty(
        '这里还没有信息',
        hasActiveFilter ? '当前筛选条件下暂无匹配，可以重置筛选后再查看。' : '添加或启用信息源，检查更新后会显示真实内容。',
        hasActiveFilter
          ? '<button type="button" data-action="reset-filters">重置全部筛选</button>'
          : '<button type="button" class="primary" data-action="check-all">检查已启用来源</button>',
      );
  displayedFilter = snapshot;
  state.displayedTotal = result.total;
  $('#markdown-export').href = '/api/items/export-markdown?' + new URLSearchParams({ ...snapshot, sort: state.sort });
  $('#batch-tools').innerHTML = result.total ? `<fieldset class="batch-bar"><legend>批量操作</legend>
    <label><input type="checkbox" id="select-page"> 全选本页</label><span id="selected-count" role="status"></span>
    <label>作用范围 <select id="batch-scope"><option value="selected">勾选条目</option>
      <option value="filtered">当前筛选全部 ${result.total} 条</option></select></label>
    <div class="actions"><button type="button" data-action="batch" data-value="mark_read">批量标已读</button>
    <button type="button" data-action="batch" data-value="favorite">批量收藏</button>
    <button type="button" data-action="ai-batch">批量 AI 分析</button>
      <button type="button" data-action="batch" data-value="ignore">批量忽略</button></div></fieldset>` : '';
  updateSelection();
  $('#result-count').textContent = `共 ${result.total} 条`;
  $('#pagination').innerHTML =
    result.total > 30
      ? `<div class="pagination">
          <button type="button" data-action="page" data-offset="${Math.max(0, state.offset - 30)}" ${state.offset === 0 ? 'disabled' : ''}>上一页</button>
          <span>${Math.floor(state.offset / 30) + 1} / ${Math.ceil(result.total / 30)}</span>
          <button type="button" data-action="page" data-offset="${state.offset + 30}" ${state.offset + 30 >= result.total ? 'disabled' : ''}>下一页</button>
        </div>`
      : '';
}

function sourceStatusBadge(s) {
  if (['social', 'manual'].includes(s.kind)) return '<span class="badge neutral">仅手动关注</span>';
  if (s.status === 'ok') return '<span class="badge">自动检查成功</span>';
  if (['failed', 'rate_limited'].includes(s.status)) {
    return `<span class="badge error">${esc(STATUSES[s.status] || s.status)}</span>`;
  }
  return `<span class="badge neutral">${esc(STATUSES[s.status] || s.status)}</span>`;
}

async function sources(gen) {
  const rows = await api('/sources');
  if (gen !== state.generation) return;
  state.sources = rows;

  const enabledCount = rows.filter(s => s.enabled).length;
  const okCount = rows.filter(s => s.status === 'ok').length;
  const issueCount = rows.filter(s => ['failed', 'rate_limited', 'authorization'].includes(s.status)).length;
  const filtered = rows.filter(s => {
    if (state.sourceFilter === 'enabled') return s.enabled;
    if (state.sourceFilter === 'issues') return ['failed', 'rate_limited', 'authorization', 'untested'].includes(s.status);
    if (state.sourceFilter === 'manual') return ['social', 'manual'].includes(s.kind);
    return true;
  });

  $('#main').innerHTML = `
    <div class="page-heading">
      <div>
        <p class="eyebrow">情报源与设置</p>
        <h1>情报源管理</h1>
        <p class="muted">管理你关注的渠道，而不是管理一堆抓取参数。</p>
      </div>
      <div class="actions">
        <button type="button" data-action="recommended">检查推荐配置差异</button>
        <button type="button" data-action="open-settings">网络与 Token 设置</button>
        <button type="button" data-action="check-all">一键检查已启用</button>
        <button type="button" class="primary" data-action="add-source">＋ 添加信息源</button>
      </div>
    </div>

    <section class="panel"><h2>AI 智能分析与关注偏好</h2>
      <p>启用后，所选情报的标题、正文和关注偏好会发送到你配置的服务。</p>
      <button data-action="ai-settings">配置 AI 分析</button></section>
    <div class="stats-strip">
      <span class="stat-pill">共 <b>${rows.length}</b> 个来源</span>
      <span class="stat-pill">已启用 <b>${enabledCount}</b></span>
      <span class="stat-pill">检查成功 <b>${okCount}</b></span>
      <span class="stat-pill">需关注/异常 <b>${issueCount}</b></span>
    </div>

    <div class="filters" role="group" aria-label="筛选情报源">
      ${[
        ['all', `全部 (${rows.length})`],
        ['enabled', `已启用 (${enabledCount})`],
        ['issues', '待测试或异常'],
        ['manual', '仅手动关注'],
      ]
        .map(
          ([id, label]) =>
            `<button type="button" data-action="source-filter" data-filter="${id}" class="${state.sourceFilter === id ? 'active' : ''}" aria-pressed="${state.sourceFilter === id}">${label}</button>`,
        )
        .join('')}
    </div>

    <p class="hint">已为 OpenAI 更新日志、GitHub Releases、HKPC 招聘、HKSTP、HKU TEC 与 Imperial 等核心源内置结构化条目与原文截止日期提取；受 WAF 或登录限制的来源不绕过验证，保留「直达原站 + 快速录入」闭环。</p>

    <div class="source-list">
      ${
        filtered.length
          ? filtered
              .map(s => {
                const isAuto = !['social', 'manual'].includes(s.kind);
                const isRestricted = !isAuto || s.status === 'authorization';
                const failed = s.failures > 0;
                return `<article class="source-card ${s.enabled ? '' : 'disabled'}">
                  <h3>${esc(s.name)}<span class="badge ${s.enabled ? '' : 'neutral'}">${s.enabled ? '已启用' : '已停用'}</span></h3>
                  <a class="source-url" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.url)} ↗</a>
                  <div class="source-meta">
                    <span class="badge neutral">${esc(s.category)}</span>
                    <span class="badge neutral">${TYPES[s.kind]}</span>
                    ${sourceStatusBadge(s)}
                    <span class="small muted">${s.notify ? '提醒已开启' : '不提醒普通更新'}</span>
                  </div>
                  <p class="status">${esc(s.detail)}</p>
                  <p class="small muted">
                    最后成功：${s.last_success ? formatDate(s.last_success) : '尚无成功记录'}
                    ${isAuto && s.enabled && s.next_check ? ` · 下次计划：${formatDate(s.next_check)}` : ''}
                  </p>
                  <div class="actions">
                    <button type="button" data-action="edit-source" data-id="${s.id}">编辑</button>
                    <button type="button" data-action="toggle-source" data-id="${s.id}">${s.enabled ? '停用' : '启用'}</button>
                    ${
                      isAuto
                        ? `<button type="button" data-action="check-source" data-id="${s.id}" ${!s.enabled ? 'disabled' : ''}>${failed ? '立即重试' : '检查更新'}</button>`
                        : ''
                    }
                    <button type="button" data-action="test-source" data-id="${s.id}">测试连接</button>
                    ${
                      isRestricted
                        ? `<button type="button" data-action="quick-manual" data-id="${s.id}" ${!s.enabled ? 'disabled' : ''}>快速录入</button>`
                        : ''
                    }
                    <button type="button" class="quiet danger" data-action="confirm-delete-source" data-id="${s.id}">删除</button>
                  </div>
                </article>`;
              })
              .join('')
          : empty('此筛选下暂无信息源', '可切换到“全部”或添加新的信息源。')
      }
    </div>`;
}

async function diagnostics(gen) {
  const data = await api('/diagnostics');
  if (gen !== state.generation) return;
  const mins = Math.floor((data.uptimeSeconds || 0) / 60);
  const secs = (data.uptimeSeconds || 0) % 60;

  $('#main').innerHTML = `
    <div class="page-heading">
      <div>
        <p class="eyebrow">运行诊断</p>
        <h1>系统状态与数据备份</h1>
        <p class="muted">检查失败与没有新内容，是两种不同的状态。</p>
      </div>
      <div class="actions">
        <button type="button" data-action="open-settings">网络与 Token 设置</button>
        <a class="button-link" href="/api/export" download>导出本地 JSON 备份</a>
        <button type="button" data-action="shutdown-dialog">安全停止本地服务</button>
        <button type="button" data-action="refresh">刷新状态</button>
      </div>
    </div>

    <section class="panel">
      <h2>导入备份 JSON</h2>
      <p>合并导出的来源、情报和通知。重复情报保留本机已读、收藏与分类设置。</p>
      <div class="actions"><input type="file" id="backup-file" accept=".json,application/json" aria-label="选择备份 JSON">
        <button type="button" data-action="import-backup">执行导入</button></div>
      <p id="import-result" role="status"></p>
    </section>

    <section class="panel">
      <h2>运行环境与边界</h2>
      <div class="kv-grid">
        <div class="kv-item"><span>加密 DNS 兜底（Clash Fake-IP 兼容）</span><b>${data.network?.encryptedDnsFallback ? '已开启（Cloudflare / 阿里 DoH）' : '未开启（使用系统 DNS）'}</b></div>
        <div class="kv-item"><span>GitHub API 鉴权</span><b>${data.network?.githubAuthConfigured ? '已配置 Token（5000 次/小时）' : '匿名访问（60 次/小时，可在 config.local.json 配置 githubToken）'}</b></div>
        <div class="kv-item"><span>本地服务运行状态</span><b>已运行 ${mins} 分 ${secs} 秒 · 进行中检查 ${data.checksInFlight} 个</b></div>
        <div class="kv-item"><span>数据概览</span><b>来源 ${data.stats?.sourcesEnabled}/${data.stats?.sourcesTotal} · 情报 ${data.stats?.itemsTotal}（未读 ${data.stats?.itemsUnread}）</b></div>
      </div>
      <p class="muted small">${data.scheduler ? '周期检查已开启（每 30 秒扫描到期来源）。' : '当前未开启周期检查。'}${esc(data.storage)}。AI ${data.ai.enabled ? '已启用' : '已关闭'} · 模型 ${esc(data.ai.model || '未设置')} · 今日 ${data.ai.used}/${data.ai.dailyLimit} · 已分析 ${data.ai.counts.done || 0} · 失败 ${data.ai.counts.failed || 0}。${data.ai.autoLimit ? '429 · 自动分析达到今日配额。' : ''}不安装系统常驻服务。</p>
    </section>

    <section class="panel">
      <h2>来源健康状态</h2>
      <ul class="diagnostic-list">
        ${data.sources
          .map(
            s =>
              `<li><b>${esc(s.name)}</b> · ${esc(STATUSES[s.status] || s.status)}<br><span class="small muted">${esc(s.detail)} · 连续失败 ${s.failures} 次 · 下次计划 ${s.next_check ? formatDate(s.next_check) : '启用后首次检查'}</span></li>`,
          )
          .join('')}
      </ul>
    </section>

    <section class="panel">
      <h2>最近检查记录</h2>
      <ul class="diagnostic-list">
        ${
          data.checks
            .map(c => `<li><b>${esc(c.name || '已删除来源')}</b> · ${formatDate(c.at)}<br>${esc(c.detail)}</li>`)
            .join('') || '<li class="muted">尚无检查记录。</li>'
        }
      </ul>
    </section>`;
}

function closeModalCleanly() {
  const dlg = $('#modal');
  if (dlg?.open) dlg.close();
  state.activeDetailId = null;
  if (location.hash.startsWith('#intelligence/')) {
    history.replaceState(null, '', '#intelligence');
  }
}

async function render() {
  const gen = ++state.generation;
  const hash = location.hash.slice(1) || 'home';
  const [routeName, subId] = hash.split('/');
  state.route = routeName || 'home';

  document.querySelectorAll('[data-nav]').forEach(a => {
    const active = a.dataset.nav === state.route;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  try {
    if (state.route === 'sources') await sources(gen);
    else if (state.route === 'diagnostics') await diagnostics(gen);
    else if (state.route === 'intelligence') await intelligence(gen);
    else await home(gen);

    if (state.route === 'intelligence' && subId && gen === state.generation) {
      await detail(subId);
    }
  } catch (e) {
    if (gen === state.generation) {
      $('#main').innerHTML = empty('暂时无法读取', e.message);
    }
  }
}

function showModal(html) {
  $('#modal-content').innerHTML = html;
  if (!$('#modal').open) $('#modal').showModal();
}

function modalHeader(title) {
  return `<div class="modal-header"><h2 id="modal-title">${esc(title)}</h2><button type="button" class="quiet" data-action="close-modal" aria-label="关闭弹窗">✕</button></div>`;
}

function categoryOptions(selected) {
  return state.categories.map(c => `<option value="${esc(c)}" ${c === selected ? 'selected' : ''}>${esc(c)}</option>`).join('');
}

async function aiSettingsModal() {
  const { ai } = await api('/settings');
  showModal(`${modalHeader('AI 智能分析与关注偏好')}<form id="ai-form" class="dialog-form"><div class="modal-body form-grid">
    <label><input name="enabled" type="checkbox" ${ai.enabled ? 'checked' : ''}> 启用 AI</label>
    <label><input name="autoAnalyze" type="checkbox" ${ai.autoAnalyze ? 'checked' : ''}> 自动分析新入库条目</label>
    <label class="full">Base URL<input name="baseUrl" type="url" value="${esc(ai.baseUrl)}" placeholder="https://…/v1"></label>
    <label>模型名<input name="model" maxlength="200" value="${esc(ai.model)}"></label>
    <label>API Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${ai.keyConfigured ? '已保存，留空保持' : '未配置'}"></label>
    <label><input name="clearKey" type="checkbox"> 清除已存 Key</label>
    <label>每日上限<input name="dailyLimit" type="number" min="0" max="10000" value="${ai.dailyLimit}"></label>
    <label>超时（毫秒）<input name="timeoutMs" type="number" min="100" max="120000" value="${ai.timeoutMs}"></label>
    <label class="full">关注偏好<textarea name="profilePrompt" maxlength="4000" placeholder="${ai.profileConfigured ? '已保存，留空保持' : '可选，填写希望优先关注的内容'}"></textarea></label>
    <label><input name="clearProfile" type="checkbox"> 清除已存偏好</label>
    <p class="help full">今日已用 ${ai.used}/${ai.dailyLimit}。连接测试计入配额。更换服务地址后需重填 Key。</p>
    <p id="ai-feedback" role="status"></p><p id="form-error" role="alert"></p></div>
    <div class="modal-footer"><button type="button" data-action="test-ai">测试 AI 连接</button><button type="submit" class="primary">保存 AI 设置</button></div></form>`);
}

function aiDraft() {
  const fields = $('#ai-form').elements;
  const draft = { enabled: fields.enabled.checked, autoAnalyze: fields.autoAnalyze.checked,
    baseUrl: fields.baseUrl.value, model: fields.model.value, apiKey: fields.apiKey.value, clearKey: fields.clearKey.checked,
    timeoutMs: fields.timeoutMs.valueAsNumber, dailyLimit: fields.dailyLimit.valueAsNumber, clearProfile: fields.clearProfile.checked };
  if (fields.profilePrompt.value.trim()) draft.profilePrompt = fields.profilePrompt.value;
  return draft;
}

function analysisPanel(item) {
  const complete = item.ai_status === 'done';
  const status = { none: '尚未分析', pending: '正在分析', failed: item.ai_error || '分析失败' };
  return `<section class="panel ai-panel"><h3>AI 精炼分析</h3>
    ${complete ? `<b>相关度 ${item.ai_score}/100 · 建议 ${esc(item.ai_priority)}</b><p>${esc(item.ai_summary)}</p>
      <p>推荐理由　${esc(item.ai_reason)}</p><p>建议标签　${item.ai_tags.map(esc).join('、') || '无'}</p>
      <p class="small muted">${esc(item.ai_model)} · ${formatDate(item.ai_updated_at)}</p>` : `<p>${esc(status[item.ai_status])}</p>`}
    <div class="actions"><button data-action="ai-single" data-id="${item.id}">${complete || item.ai_status === 'failed' ? '重新分析' : '分析此条情报'}</button>
      ${complete && item.ai_priority === 'P0' && item.priority !== 'P0' ? `<button data-action="ai-adopt" data-id="${item.id}">采纳 P0</button>` : ''}
      ${complete && item.ai_tags.length ? `<button data-action="ai-tags" data-id="${item.id}">采纳建议标签</button>` : ''}</div></section>`;
}

function sourceModal(id) {
  const s = state.sources.find(item => item.id === id) || {
    name: '',
    url: '',
    kind: 'auto',
    category: state.categories[0],
    keywords: [],
    interval: 360,
    enabled: true,
    notify: false,
  };
  const intervals = [60, 180, 360, 720, 1440, 10080];
  if (!intervals.includes(s.interval)) intervals.push(s.interval);

  showModal(`
    ${modalHeader(id ? '编辑信息源' : '添加信息源')}
    <form id="source-form" class="dialog-form" data-id="${id || ''}">
      <div class="modal-body">
        <div class="form-grid">
          <label class="full">信息源名称
            <input name="name" required maxlength="100" value="${esc(s.name)}" placeholder="例如：我关注的机器人项目">
          </label>
          <label class="full">信息源网址
            <input name="url" required type="url" maxlength="2048" value="${esc(s.url)}" placeholder="https://…">
            <span id="detect-hint" class="detect-hint"></span>
            <span class="help">保存网址不代表接入成功。仅访问公开来源，不绕过登录或验证。</span>
          </label>
          <label>信息源类型
            <select name="kind">
              <option value="auto" ${s.kind === 'auto' ? 'selected' : ''}>根据网址自动识别</option>
              ${Object.entries(TYPES)
                .map(([value, label]) => `<option value="${value}" ${s.kind === value ? 'selected' : ''}>${label}</option>`)
                .join('')}
            </select>
          </label>
          <label>所属分类
            <select name="category">${categoryOptions(s.category)}</select>
          </label>
          <label class="full">关注关键词（可选）
            <input name="keywords" value="${esc(s.keywords.join(', '))}" placeholder="用逗号分隔，例如 Robotics, Funding">
            <span class="help">关键词用于标签匹配，不自动判定为 P0。</span>
          </label>
          <label>检查频率
            <select name="interval">
              ${intervals
                .map(n => `<option value="${n}" ${s.interval === n ? 'selected' : ''}>${n < 1440 ? `每 ${n / 60} 小时` : `每 ${n / 1440} 天`}</option>`)
                .join('')}
            </select>
          </label>
          <div>
            <label class="checkbox"><input name="enabled" type="checkbox" ${s.enabled ? 'checked' : ''}>启用来源</label>
            <label class="checkbox"><input name="notify" type="checkbox" ${s.notify ? 'checked' : ''}>此来源新信息/更新到达时提醒</label>
          </div>
        </div>
        <div id="connection-result" class="test-result" role="status"></div>
        <p id="form-error" class="form-error" role="alert"></p>
      </div>
      <div class="modal-footer">
        <button type="button" data-action="test-form">测试连接</button>
        <button type="button" data-action="close-modal">取消</button>
        <button type="submit" class="primary">保存来源</button>
      </div>
    </form>`);
}

function sourceData() {
  const form = $('#source-form');
  const f = new FormData(form);
  return {
    name: f.get('name'),
    url: f.get('url'),
    kind: f.get('kind'),
    category: f.get('category'),
    keywords: f.get('keywords'),
    interval: Number(f.get('interval')),
    enabled: form.elements.enabled.checked,
    notify: form.elements.notify.checked,
  };
}

function confirmDeleteSourceModal(id) {
  const s = state.sources.find(item => item.id === id);
  if (!s) return;
  showModal(`
    ${modalHeader('确认删除信息源')}
    <div class="modal-body">
      <p>确定要删除信息源 <b>${esc(s.name)}</b> 吗？</p>
      <p class="muted small">已保存的历史情报与来源归属会完整保留，后续将不再对该地址发起检查。</p>
    </div>
    <div class="modal-footer">
      <button type="button" data-action="close-modal">取消</button>
      <button type="button" class="danger-solid" data-action="delete-source" data-id="${id}">确认删除</button>
    </div>`);
}

async function manualModal(prefillSourceId = '') {
  state.sources = await api('/sources');
  const enabled = state.sources.filter(s => s.enabled);
  const prefill = enabled.find(s => s.id === prefillSourceId) || enabled[0] || null;
  showModal(`
    ${modalHeader('手动添加信息')}
    <form id="manual-form" class="dialog-form">
      <div class="modal-body">
        ${!enabled.length ? '<p class="hint">请先添加或启用一个信息源，再手动录入。</p>' : ''}
        <div class="form-grid">
          <label class="full">来源
            <select name="sourceId" required>
              ${enabled.map(s => `<option value="${s.id}" ${prefill && s.id === prefill.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
            </select>
          </label>
          <label class="full">标题
            <input name="title" required maxlength="500">
          </label>
          <label class="full">原文链接
            <input name="url" required type="url" maxlength="2048" value="${esc(prefillSourceId && prefill ? prefill.url : '')}">
          </label>
          <label class="full">正文或摘要
            <textarea name="content" required maxlength="30000" rows="5"></textarea>
          </label>
          <label>分类
            <select name="category">${categoryOptions(prefill ? prefill.category : state.categories[0])}</select>
          </label>
          <label>重要程度
            <select name="priority">
              <option value="P1">P1 普通更新</option>
              <option value="P0">P0 我已确认重要</option>
            </select>
          </label>
          <label>截止时间（可选，本地时间）
            <input name="deadline" type="datetime-local">
          </label>
          <label>截止日期证据链接
            <input name="deadlineEvidence" type="url" maxlength="2048" placeholder="填写截止时间时必填">
          </label>
        </div>
        <p class="help">只录入来源明确给出的日期。不知道就留空。P0 是你的主动确认，不表示系统已验证资格或额度。</p>
        <p id="form-error" class="form-error" role="alert"></p>
      </div>
      <div class="modal-footer">
        <button type="button" data-action="close-modal">取消</button>
        <button type="submit" class="primary" ${!enabled.length ? 'disabled' : ''}>保存信息</button>
      </div>
    </form>`);
}

async function settingsModal() {
  const cfg = await api('/settings');
  showModal(`
    ${modalHeader('网络与来源快捷配置')}
    <form id="settings-form" class="dialog-form">
      <div class="modal-body">
        <label class="checkbox">
          <input name="encryptedDnsFallback" type="checkbox" ${cfg.encryptedDnsFallback ? 'checked' : ''}>
          启用 Cloudflare 1.1.1.1 加密 DNS 兜底（兼容本机 Clash Fake-IP）
        </label>
        <p class="help">仅当系统 DNS 返回 198.18.x.x / 2001:2:: 虚拟地址时启用，不修改系统代理设置。</p>

        <hr class="divider-line">

        <label>GitHub 只读 Token（可选，当前状态：<b>${cfg.githubAuthConfigured ? '已配置' : '未配置'}</b>）
          <input name="githubToken" type="password" autocomplete="off" placeholder="${cfg.githubAuthConfigured ? '留空保持不变；输入新值可替换' : 'github_pat_...（不填时遇限流会自动切到公开 Releases 订阅）'}">
        </label>
        <p class="help">仅写入本地 <code>config.local.json</code>（已加入 .gitignore）且只发往 <code>api.github.com</code>，可从 60 次/小时提升至 5000 次/小时。</p>
        ${cfg.githubAuthConfigured ? '<div class="actions mt-sm"><button type="button" class="danger" data-action="clear-github-token">清除已保存的 Token</button></div>' : ''}

        <hr class="divider-line">

        <div>
          <b>默认推荐来源一键补齐</b>
          <p class="help">如果你的本地库是在早期版本创建的（当时仅启用 2 个来源），点此可一次性启用全部 12 个已验证公开来源（保留 WAF/社交源手动状态）。</p>
          <div class="actions mt-sm">
            <button type="button" data-action="enable-recommended-defaults">一键启用全部推荐公开来源</button>
          </div>
        </div>
        <p id="form-error" class="form-error" role="alert"></p>
      </div>
      <div class="modal-footer">
        <button type="button" data-action="close-modal">取消</button>
        <button type="submit" class="primary">保存网络设置</button>
      </div>
    </form>`);
}

let collectAbort = false;
async function runLiveCollectionModal() {
  state.sources = await api('/sources');
  const targets = state.sources.filter(s => s.enabled && !['social', 'manual'].includes(s.kind));
  if (!targets.length) {
    toast('当前没有已启用的自动来源；请先在情报源管理中启用至少一个来源。');
    return;
  }

  collectAbort = false;
  showModal(`
    ${modalHeader('实时情报采集进度')}
    <div class="modal-body">
      <div class="collect-summary">
        <span id="collect-summary-text">准备检查 ${targets.length} 个已启用来源…</span>
        <span id="collect-counts" class="small muted">新增 0 · 更新 0</span>
      </div>
      <progress id="collect-progress" class="collect-progress" max="${targets.length}" value="0"></progress>
      <ul class="collect-list">
        ${targets
          .map(
            s => `<li class="collect-row" data-collect-id="${s.id}">
              <div class="collect-row-info">
                <b>${esc(s.name)}</b>
                <div class="collect-row-detail">${esc(s.category)} · ${TYPES[s.kind]} · 排队中</div>
              </div>
              <span class="collect-row-status badge neutral">等待中</span>
            </li>`,
          )
          .join('')}
      </ul>
    </div>
    <div class="modal-footer">
      <button type="button" id="collect-stop-btn" data-action="stop-collect">停止剩余</button>
      <button type="button" id="collect-done-btn" class="primary" data-action="goto-intelligence" disabled>查看全部情报 →</button>
    </div>`);

  let done = 0;
  let added = 0;
  let updated = 0;
  let failed = 0;
  let skipped = 0;

  const updateRow = (id, badgeClass, badgeText, detailText) => {
    const row = document.querySelector(`[data-collect-id="${id}"]`);
    if (!row) return;
    const detailEl = row.querySelector('.collect-row-detail');
    const statusEl = row.querySelector('.collect-row-status');
    if (detailEl) detailEl.textContent = detailText;
    if (statusEl) {
      statusEl.className = `collect-row-status badge ${badgeClass}`;
      statusEl.textContent = badgeText;
    }
  };

  const updateProgress = () => {
    const prog = $('#collect-progress');
    const sum = $('#collect-summary-text');
    const cnt = $('#collect-counts');
    if (prog) prog.value = done;
    if (sum) {
      sum.textContent =
        done < targets.length && !collectAbort
          ? `正在采集（${done} / ${targets.length}）…`
          : collectAbort
            ? `已停止（完成 ${done} / ${targets.length}）`
            : `采集完成（共 ${targets.length} 个来源${skipped ? `，冷却跳过 ${skipped}` : ''}${failed ? `，未获取 ${failed}` : ''}）`;
    }
    if (cnt) cnt.textContent = `新增 ${added} · 更新 ${updated}`;
  };

  for (let i = 0; i < targets.length; i += 2) {
    if (collectAbort) break;
    const batch = targets.slice(i, i + 2);
    await Promise.all(
      batch.map(async s => {
        if (collectAbort) return;
        updateRow(s.id, 'neutral', '采集中…', '正在请求公开来源并结构化提取…');
        try {
          const r = await api('/sources/' + s.id + '/check', 'POST', { force: true });
          added += r.added || 0;
          updated += r.updated || 0;
          updateRow(s.id, '', r.added || r.updated ? `＋${r.added || 0} / 改${r.updated || 0}` : '无新变化', r.detail || '完成');
        } catch (err) {
          if (/冷却|退避|限流/.test(err.message)) {
            skipped++;
            updateRow(s.id, 'neutral', '冷却跳过', err.message);
          } else {
            failed++;
            updateRow(s.id, 'error', '未获取', err.message);
          }
        } finally {
          done++;
          updateProgress();
        }
      }),
    );
  }

  const stopBtn = $('#collect-stop-btn');
  const doneBtn = $('#collect-done-btn');
  if (stopBtn) {
    stopBtn.textContent = '关闭';
    stopBtn.dataset.action = 'close-modal';
  }
  if (doneBtn) doneBtn.disabled = false;
  updateProgress();
  await refreshPage();
}

function updateDetailControlsInPlace(item) {
  const statusEl = $('#detail-status-line');
  if (statusEl) {
    statusEl.innerHTML = `<span class="badge ${item.priority === 'P0' ? 'urgent' : ''}">${item.priority === 'P0' ? 'P0 重要提醒' : 'P1 普通更新'}</span>
      <span class="small muted">${item.read ? '已读' : '未读'} · ${esc(item.category)}${item.favorite ? ' · ★ 已收藏' : ''}${item.ignored ? ' · 已忽略' : ''}</span>`;
  }
  const readBtn = $('#modal [data-action="read-item"]');
  if (readBtn) {
    readBtn.dataset.value = String(!item.read);
    readBtn.textContent = item.read ? '标记未读' : '标记已读';
  }
  const favBtn = $('#modal [data-action="favorite-detail"]');
  if (favBtn) {
    favBtn.dataset.value = String(!item.favorite);
    favBtn.textContent = item.favorite ? '取消收藏' : '收藏';
  }
  const ignBtn = $('#modal [data-action="ignore-item"]');
  if (ignBtn) {
    ignBtn.dataset.value = String(!item.ignored);
    ignBtn.textContent = item.ignored ? '恢复信息' : '忽略';
  }
}

async function detail(id) {
  const item = await api('/items/' + id);
  state.activeDetailId = id;
  showModal(`
    ${modalHeader('情报详情')}
    <div class="modal-body">
      <div id="detail-status-line" class="card-top">
        <span class="badge ${item.priority === 'P0' ? 'urgent' : ''}">${item.priority === 'P0' ? 'P0 重要提醒' : 'P1 普通更新'}</span>
        <span class="small muted">${item.read ? '已读' : '未读'} · ${esc(item.category)}${item.favorite ? ' · ★ 已收藏' : ''}${item.ignored ? ' · 已忽略' : ''}</span>
      </div>
      <h3 class="detail-title">${esc(item.title)}</h3>
      <p class="small muted">${item.published_at ? '发布于 ' + formatDate(item.published_at) : '发布时间未知'} · 首次发现 ${formatDate(item.discovered_at)} · 更新 ${formatDate(item.updated_at)}</p>
      <div class="hint"><b>为什么值得关注</b><br>${esc(item.reason)}</div>
      ${
        item.deadline
          ? `<p><b>已核实截止时间：</b>${formatDate(item.deadline)} · ${extLink(item.deadline_evidence, '核对日期来源')}</p>
             <p class="muted small">建议行动：先核对资格及截止时间，再决定是否申请或报名。</p>`
          : ''
      }
      ${analysisPanel(item)}<h3>原始采集正文</h3>
      <div class="detail-content">${esc(item.content)}</div>
      <h3>来源与原文</h3>
      <div class="detail-sources">${item.sources.map(s => extLink(s.url, s.name)).join('')}</div>

      <form id="item-form" data-id="${id}" class="detail-edit-panel">
        <h3>整理与核实标注</h3>
        <div class="form-grid">
          <label>所属分类
            <select name="category">${categoryOptions(item.category)}</select>
          </label>
          <label>重要程度
            <select name="priority">
              <option value="P1" ${item.priority === 'P1' ? 'selected' : ''}>P1 普通更新</option>
              <option value="P0" ${item.priority === 'P0' ? 'selected' : ''}>P0 我已确认重要</option>
            </select>
          </label>
          <label class="full">标签（逗号分隔）
            <input name="tags" value="${esc(item.tags.join(', '))}" placeholder="例如 Robotics, 截止前投递">
          </label>
          <label>已核实截止时间（可选）
            <input name="deadline" type="datetime-local" value="${esc(toLocalDatetimeInput(item.deadline))}">
          </label>
          <label>截止日期证据链接（填日期时必填）
            <input name="deadlineEvidence" type="url" maxlength="2048" value="${esc(item.deadline_evidence || '')}" placeholder="https://…">
          </label>
        </div>
        <div class="actions mt-sm">
          <button type="submit" class="primary">保存调整</button>
          <span class="help m-0">清空截止时间并保存可移除提醒。</span>
        </div>
        <p id="form-error" class="form-error" role="alert"></p>
      </form>

      ${
        item.changes.length
          ? `<details class="mt-md"><summary>查看 ${item.changes.length} 条最近变化 · 版本 ${item.version}</summary>
              ${item.changes
                .map(c => `<p class="small muted">${formatDate(c.at)}<br>之前：${esc(c.old_summary)}<br>之后：${esc(c.new_summary)}</p>`)
                .join('')}
            </details>`
          : ''
      }
    </div>
    <div class="modal-footer">
      <button type="button" data-action="read-item" data-id="${id}" data-value="${!item.read}">${item.read ? '标记未读' : '标记已读'}</button>
      <button type="button" data-action="favorite-detail" data-id="${id}" data-value="${!item.favorite}">${item.favorite ? '取消收藏' : '收藏'}</button>
      <button type="button" data-action="ignore-item" data-id="${id}" data-value="${!item.ignored}">${item.ignored ? '恢复信息' : '忽略'}</button>
      ${extLink(item.url, '查看原文')}
    </div>`);
}

async function notifications() {
  const rows = await api('/notifications');
  $('#notification-content').innerHTML = `
    <div class="modal-header">
      <h2 id="notification-title">通知 <span class="small muted">${state.counts.notifications} 条未读</span></h2>
      <button type="button" class="quiet" data-action="close-notifications" aria-label="关闭通知">✕</button>
    </div>
    <div class="modal-body">
      <div class="actions mb-sm">
        <button type="button" data-action="read-all" ${state.counts.notifications === 0 ? 'disabled' : ''}>全部标记已读</button>
        <button type="button" data-action="refresh-notifications">刷新</button>
      </div>
      <p class="help">普通来源更新按订阅提醒；重要信息和已记录的临近截止日期单独提醒。</p>
      ${rows.map(notificationRow).join('') || empty('还没有通知', '可以在信息源设置中启用提醒。')}
      ${rows.length === 200 ? '<p class="help">当前展示最近 200 条通知。</p>' : ''}
    </div>`;
  if (!$('#notifications').open) $('#notifications').showModal();
}

async function refreshPage() {
  await refreshCounts();
  if (state.route === 'intelligence') await loadItems();
  else await render();
}

// Close dialogs when clicking backdrop outside the dialog box.
for (const dlg of [$('#modal'), $('#notifications')]) {
  dlg.addEventListener('click', e => {
    if (e.target !== dlg) return;
    if (dlg.id === 'modal') closeModalCleanly();
    else dlg.close();
  });
}

$('#modal').addEventListener('cancel', () => {
  state.activeDetailId = null;
  if (location.hash.startsWith('#intelligence/')) {
    history.replaceState(null, '', '#intelligence');
  }
});

// All external text is escaped; no source HTML or Markdown is executed.
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-action]');
  if (!b || b.disabled) return;
  const { action, id, value } = b.dataset;

  try {
    if (action === 'close-modal') {
      closeModalCleanly();
      return;
    }
    if (action === 'close-notifications') {
      $('#notifications').close();
      return;
    }
    if (action === 'add-source') {
      state.sources = await api('/sources');
      sourceModal();
      return;
    }
    if (action === 'edit-source') {
      sourceModal(id);
      return;
    }
    if (action === 'confirm-delete-source') {
      confirmDeleteSourceModal(id);
      return;
    }
    if (action === 'add-manual') {
      await manualModal();
      return;
    }
    if (action === 'quick-manual') {
      await manualModal(id);
      return;
    }
    if (action === 'recommended') {
      const rows = await api('/sources/recommended-diff');
      showModal(`${modalHeader('推荐配置差异')}<div class="modal-body">
        <p>勾选要调整的来源与字段。设置按「当前 → 推荐」显示。</p>
        ${rows.map(s => `<label class="checkbox"><input type="checkbox" name="align-source" value="${s.id}" ${s.different ? '' : 'disabled'}>
          ${esc(s.name)} · ${s.interval} → ${s.recommended.interval} 分钟 · 通知 ${s.notify ? '开' : '关'} → ${s.recommended.notify ? '开' : '关'}</label>`).join('') || '没有匹配的默认来源'}
        <hr><label><input type="checkbox" id="align-interval" checked> 同步周期</label>
        <label><input type="checkbox" id="align-notify" checked> 同步通知</label></div>
        <div class="modal-footer"><button data-action="align">应用所选推荐配置</button></div>`);
      return;
    }
    if (action === 'align') {
      const sourceIds = [...document.querySelectorAll('[name=align-source]:checked')].map(el => el.value);
      const { updated } = await api('/sources/apply-recommended', 'POST', {
        sourceIds, interval: $('#align-interval').checked, notify: $('#align-notify').checked,
      });
      closeModalCleanly();
      await refreshPage();
      toast(`已对齐 ${updated} 个来源`);
      return;
    }
    if (action === 'open-settings') {
      await settingsModal();
      return;
    }
    if (action === 'stop-collect') {
      collectAbort = true;
      toast('正在停止剩余采集任务…');
      return;
    }
    if (action === 'goto-intelligence') {
      closeModalCleanly();
      location.hash = 'intelligence';
      return;
    }
    if (action === 'detail') {
      await detail(id);
      return;
    }
    if (action === 'notifications' || action === 'refresh-notifications') {
      await refreshCounts();
      await notifications();
      return;
    }
    if (action === 'category') {
      state.category = b.dataset.category;
      state.offset = 0;
      await render();
      return;
    }
    if (action === 'filter') {
      state.filter = b.dataset.filter;
      state.offset = 0;
      await render();
      return;
    }
    if (action === 'source-filter') {
      state.sourceFilter = b.dataset.filter;
      await render();
      return;
    }
    if (action === 'tag-filter') {
      state.q = b.dataset.tag || '';
      state.offset = 0;
      if (state.route !== 'intelligence') location.hash = 'intelligence';
      else await render();
      return;
    }
    if (action === 'clear-search') {
      state.q = '';
      state.offset = 0;
      await render();
      return;
    }
    if (action === 'reset-filters') {
      state.q = '';
      state.category = '';
      state.filter = '';
      state.offset = 0;
      await render();
      return;
    }
    if (action === 'page') {
      state.offset = Number(b.dataset.offset);
      await loadItems();
      return;
    }

    b.disabled = true;
    b.setAttribute('aria-busy', 'true');

    if (action === 'ai-settings') { await aiSettingsModal(); return; }
    if (action === 'test-ai') {
      const result = await api('/ai/test', 'POST', { ai: aiDraft() });
      $('#ai-feedback').textContent = result.message || 'AI 连接成功';
      return;
    }
    if (['ai-single','ai-adopt','ai-tags'].includes(action)) {
      const result = action === 'ai-single' ? await api('/items/' + id + '/analyze','POST',{}) :
        await api('/items/' + id + '/apply-ai-priority','POST',{ tags: action === 'ai-tags' });
      if ($('#modal').open && state.activeDetailId === id) await detail(id);
      await refreshPage();
      if (result.message) toast(result.message);
      return;
    }
    if (action === 'ai-batch') {
      const ids = [...document.querySelectorAll('.item-select:checked')].map(el => el.value);
      const filtered = $('#batch-scope').value === 'filtered';
      const body = filtered ? { filter: { ...displayedFilter, sort: state.sort } } : { ids };
      const count = filtered ? Math.min(20,state.displayedTotal) : ids.length;
      if (count > 20) return toast('每批最多 20 条，请减少勾选条目。');
      const { ai } = await api('/settings');
      if (!ai.enabled || !ai.keyConfigured || !ai.baseUrl || !ai.model) return toast('请先配置并启用 AI。');
      if (!window.confirm(`分析 ${count} 条情报？今日剩余 ${ai.remaining} 条配额。`)) return;
      const result = await api('/items/analyze-batch','POST',body);
      await refreshPage();
      toast(result.message || `AI 分析完成 ${result.analyzed} 条，失败 ${result.failed} 条。`);
      return;
    }
    if (action === 'batch') {
      const scope = $('#batch-scope').value;
      const ids = [...document.querySelectorAll('#items .item-select:checked')].map(box => box.value);
      const body = scope === 'filtered' ? { filter: displayedFilter } : { ids };
      const result = await api('/items/batch', 'POST', { action: value, ...body });
      state.counts = result.counts;
      updateCounts();
      state.offset = 0;
      if (state.route === 'intelligence') await loadItems();
      toast(`匹配 ${result.matched} 条，更新 ${result.updated} 条，已读通知增加 ${result.notificationsUpdated} 条。`);
      return;
    }
    if (action === 'shutdown-dialog') {
      showModal(`${modalHeader('安全停止本地服务')}<div class="modal-body">停止后将暂停巡检。可双击启动入口重新打开。</div>
        <div class="modal-footer"><button type="button" autofocus data-action="close-modal">取消</button>
        <button type="button" class="danger" data-action="confirm-shutdown">确认停服</button></div>`);
      return;
    }
    if (action === 'confirm-shutdown') {
      await api('/shutdown', 'POST', {});
      closeModalCleanly();
      state.stopping = true;
      clearInterval(countTimer);
      document.body.innerHTML = '<main><section class="panel" role="status"><h1>已接受停服请求</h1><p>本地服务正在结束在途检查并保存数据。下次使用时请双击「打开个人情报中心」。</p></section></main>';
      return;
    }
    if (action === 'import-backup') {
      const output = $('#import-result');
      try {
        const file = $('#backup-file').files[0];
        if (!file) throw new Error('请先选择备份 JSON 文件。');
        if (file.size > 32 * 1024 * 1024) throw new Error('文件超过 32 MiB。');
        const r = await api('/import', 'POST', JSON.parse(await file.text()));
        output.textContent = `来源新增 ${r.importedSources}、跳过 ${r.skippedSources}。情报新增 ${r.importedItems}、合并 ${r.mergedItems}、跳过 ${r.skippedItems}。通知新增 ${r.importedNotifications}、跳过 ${r.skippedNotifications}。`;
        await bootstrap();
      } catch (error) {
        output.textContent = '导入失败：' + error.message;
      }
      return;
    }
    if (action === 'test-form') {
      const form = $('#source-form');
      if (!form.reportValidity()) return;
      $('#connection-result').textContent = '正在测试公开连接…';
      const r = await api('/sources/test', 'POST', sourceData());
      $('#connection-result').innerHTML = `<b>${esc(r.label)}</b><br>${esc(r.detail)}<br><span class="help">仅验证此刻的配置。修改配置后请重新测试；测试不导入信息。</span>`;
      return;
    }
    if (action === 'test-source') {
      const s = state.sources.find(item => item.id === id);
      toast('正在测试公开连接，请稍候…');
      const r = await api('/sources/test', 'POST', s);
      showModal(`
        ${modalHeader('连接测试结果')}
        <div class="modal-body">
          <h3>${esc(r.label)}</h3>
          <p>${esc(r.detail)}</p>
          <p class="help">测试没有导入信息。启用后使用“检查更新”保存实际内容。</p>
        </div>
        <div class="modal-footer"><button type="button" class="primary" data-action="close-modal">知道了</button></div>`);
      return;
    }
    if (action === 'check-source') {
      toast('正在读取真实来源，请稍候…');
      const r = await api('/sources/' + id + '/check', 'POST', { force: true });
      toast(r.detail || '来源已修改，本次结果未写入');
      await refreshPage();
      return;
    }
    if (action === 'check-all') {
      await runLiveCollectionModal();
      return;
    }
    if (action === 'clear-github-token') {
      await api('/settings', 'PATCH', { githubToken: '' });
      toast('已清除本地 GitHub Token');
      await settingsModal();
      return;
    }
    if (action === 'enable-recommended-defaults') {
      const res = await api('/sources/enable-defaults', 'POST', {});
      toast(res.enabled ? `已启用 ${res.enabled} 个推荐公开来源` : '所有推荐公开来源均已处于启用状态');
      await refreshPage();
      return;
    }
    if (action === 'toggle-source') {
      const s = state.sources.find(item => item.id === id);
      await api('/sources/' + id, 'PATCH', { ...s, enabled: !s.enabled });
      toast(s.enabled ? '已停用，已有信息保留' : '已启用，可检查更新');
      await render();
      return;
    }
    if (action === 'delete-source') {
      await api('/sources/' + id, 'DELETE');
      closeModalCleanly();
      toast('已删除来源，已有信息保留');
      await render();
      return;
    }
    if (action === 'quick-read') {
      await api('/items/' + id, 'PATCH', { read: true });
      toast('已标为已读');
      await refreshPage();
      return;
    }
    if (action === 'read-all-items') {
      const res = await api('/items/read-all', 'POST', { category: state.category });
      toast(res.updated ? `已将 ${res.updated} 条情报标为已读` : '当前没有未读情报');
      await refreshPage();
      return;
    }
    if (['favorite', 'favorite-detail', 'read-item', 'ignore-item'].includes(action)) {
      const key = action.startsWith('favorite') ? 'favorite' : action === 'read-item' ? 'read' : 'ignored';
      const updated = await api('/items/' + id, 'PATCH', { [key]: value === 'true' });
      if (action !== 'favorite') updateDetailControlsInPlace(updated);
      toast('已保存');
      await refreshPage();
      return;
    }
    if (action === 'open-notification') {
      const itemId = b.dataset.item;
      await api('/notifications/' + id, 'PATCH', { read: true });
      await refreshCounts();
      $('#notifications').close();
      const targetHash = 'intelligence/' + itemId;
      if (location.hash === '#' + targetHash) await detail(itemId);
      else location.hash = targetHash;
      return;
    }
    if (action === 'read-all') await api('/notifications/all', 'PATCH', { read: true });
    if (action === 'read-notification') await api('/notifications/' + id, 'PATCH', { read: true });
    if (action === 'delete-notification') await api('/notifications/' + id, 'PATCH', { deleted: true });
    if (['read-all', 'read-notification', 'delete-notification'].includes(action)) {
      await refreshCounts();
      if ($('#notifications').open) await notifications();
      else await render();
      return;
    }
    if (action === 'refresh') await refreshPage();
  } catch (err) {
    if ($('#form-error') && $('#modal').open) $('#form-error').textContent = err.message;
    else toast(err.message);
    if (action === 'check-source' && state.route === 'sources') await render();
    if (action === 'test-form' && $('#connection-result')) {
      $('#connection-result').textContent = '测试未成功：' + err.message;
    }
  } finally {
    if (b.isConnected) {
      b.disabled = false;
      b.removeAttribute('aria-busy');
    }
  }
});

document.addEventListener('submit', async e => {
  if (!['source-form', 'manual-form', 'item-form', 'settings-form', 'ai-form'].includes(e.target.id)) return;
  e.preventDefault();
  const form = e.target;
  const button = form.querySelector('[type=submit]');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  if ($('#form-error')) $('#form-error').textContent = '';

  try {
    if (form.id === 'source-form') {
      const id = form.dataset.id;
      await api('/sources' + (id ? '/' + id : ''), id ? 'PATCH' : 'POST', sourceData());
      state.sources = await api('/sources');
      closeModalCleanly();
      toast('来源已保存；是否可自动监测请以连接测试和检查结果为准。');
      await refreshPage();
    } else if (form.id === 'ai-form') {
      await api('/settings','PATCH',{ ai: aiDraft() });
      closeModalCleanly();
      await refreshPage();
      toast('AI 设置已保存');
    } else if (form.id === 'settings-form') {
      const payload = { encryptedDnsFallback: form.elements.encryptedDnsFallback.checked };
      const tok = String(form.elements.githubToken?.value || '').trim();
      if (tok) payload.githubToken = tok;
      state.network = await api('/settings', 'PATCH', payload);
      closeModalCleanly();
      toast('本地网络设置已生效');
      await refreshPage();
    } else if (form.id === 'manual-form') {
      const input = Object.fromEntries(new FormData(form));
      if (input.deadline) input.deadline = new Date(input.deadline).toISOString();
      await api('/items', 'POST', input);
      closeModalCleanly();
      toast('信息已保存');
      await refreshPage();
    } else if (form.id === 'item-form') {
      const f = new FormData(form);
      const deadlineRaw = String(f.get('deadline') || '').trim();
      const payload = {
        category: f.get('category'),
        priority: f.get('priority'),
        tags: String(f.get('tags') || '').split(/[,，]/),
        deadline: deadlineRaw ? new Date(deadlineRaw).toISOString() : null,
        deadlineEvidence: String(f.get('deadlineEvidence') || '').trim(),
      };
      const updated = await api('/items/' + form.dataset.id, 'PATCH', payload);
      updateDetailControlsInPlace(updated);
      toast('分类、标签与标注已保存');
      await refreshPage();
    }
  } catch (err) {
    if ($('#form-error')) $('#form-error').textContent = err.message;
    else toast(err.message);
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
});

let searchTimer;
let detectTimer;
document.addEventListener('input', e => {
  if (e.target.id === 'search') {
    if ($('#batch-tools fieldset')) $('#batch-tools fieldset').disabled = true;
    state.q = e.target.value;
    state.offset = 0;
    const wrap = e.target.closest('.search-wrap');
    if (wrap) {
      const existingClear = wrap.querySelector('.search-clear');
      if (state.q && !existingClear) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'search-clear';
        btn.dataset.action = 'clear-search';
        btn.setAttribute('aria-label', '清空搜索');
        btn.textContent = '✕';
        wrap.appendChild(btn);
      } else if (!state.q && existingClear) {
        existingClear.remove();
      }
    }
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadItems().catch(err => toast(err.message)), 250);
  }

  if (e.target.closest('#source-form')) {
    if ($('#connection-result')) $('#connection-result').textContent = '';
    if (e.target.name === 'url') {
      clearTimeout(detectTimer);
      const rawUrl = e.target.value.trim();
      const hintEl = $('#detect-hint');
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
        if (hintEl) hintEl.textContent = '';
        return;
      }
      detectTimer = setTimeout(async () => {
        try {
          const r = await api('/sources/detect', 'POST', { url: rawUrl });
          if ($('#detect-hint')) {
            $('#detect-hint').textContent =
              r.kind === 'social'
                ? `自动识别：${TYPES[r.kind]}（受限平台，仅手动关注）`
                : `自动识别：${TYPES[r.kind] || r.kind}`;
          }
        } catch {
          if ($('#detect-hint')) $('#detect-hint').textContent = '';
        }
      }, 300);
    }
  }
});

document.addEventListener('keydown', e => {
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = document.activeElement?.tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || $('#modal').open || $('#notifications').open) return;
    e.preventDefault();
    if (state.route !== 'intelligence') {
      location.hash = 'intelligence';
      setTimeout(() => $('#search')?.focus(), 100);
    } else {
      $('#search')?.focus();
    }
  }
});

window.addEventListener('hashchange', () => {
  if ($('#modal').open && !location.hash.startsWith('#intelligence/')) {
    $('#modal').close();
    state.activeDetailId = null;
  }
  if (!state.stopping) render();
});

window.addEventListener('focus', () => refreshCounts().catch(() => {}));
const countTimer = setInterval(() => {
  if (!document.hidden) refreshCounts().catch(() => {});
}, 30000);

try {
  await bootstrap();
  await render();
} catch (e) {
  $('#main').innerHTML = empty('无法连接本地服务', e.message + ' 请确认启动窗口仍在运行，然后刷新。');
}
