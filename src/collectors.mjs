import { load } from 'cheerio';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { safeFetch, validateURL, githubURL, PublicError } from './network.mjs';
import { checkRobots } from './robots.mjs';
import {
  extractVerbatimDeadline,
  extractHkstpNextData,
  extractSuccessFactorsJobs,
  extractImperialArticlesJson,
  extractHkuTecEntries,
  discoverStructuredEndpoints,
} from './extractors.mjs';

export function plain(value, max = 30000) {
  const $ = load(String(value ?? '').slice(0, 300000));
  $('script,style,iframe,object,template,noscript').remove();
  $('br,p,div,li,h1,h2,h3,h4,tr').append('\n');
  return $.root()
    .text()
    .replace(/[\t ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
    .slice(0, max);
}

const text = v => (typeof v === 'object' && v !== null ? String(v['#text'] ?? '') : String(v ?? ''));
const array = v => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function link(v, base, preserveHash = false) {
  try {
    return validateURL(new URL(text(v), base).href, { preserveHash }).href;
  } catch {
    return null;
  }
}

function date(v) {
  const n = Date.parse(text(v));
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

export function parseFeed(xml, base) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new PublicError('订阅包含不允许的 XML 实体声明。', 502, 'UNSUPPORTED');
  }
  // Bound nesting before parser invocation as well as overall HTTP body size.
  let depth = 0;
  for (const tag of xml.matchAll(/<\/?[A-Za-z_][^>]*>/g)) {
    if (tag[0].startsWith('</')) depth--;
    else if (!tag[0].endsWith('/>')) depth++;
    if (depth > 80) throw new PublicError('订阅结构过深。', 502, 'UNSUPPORTED');
  }
  if (XMLValidator.validate(xml) !== true) {
    throw new PublicError('响应不是有效的 RSS / Atom XML。', 502, 'UNSUPPORTED');
  }
  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    removeNSPrefix: true,
    parseTagValue: false,
    processEntities: false,
  }).parse(xml);

  const channel = parsed.rss?.channel;
  const feed = parsed.feed;
  if (!channel && !feed && !parsed.RDF) {
    throw new PublicError('未找到 RSS / Atom 内容；请填写订阅地址而不是首页。', 502, 'UNSUPPORTED');
  }

  return array(channel?.item ?? feed?.entry ?? parsed.RDF?.item)
    .slice(0, 50)
    .flatMap(entry => {
      const links = array(entry.link);
      const candidate =
        links.find(l => typeof l === 'object' && (!l['@rel'] || l['@rel'] === 'alternate')) ?? links[0];
      // Preserve #anchors (e.g. OpenAI Codex changelog RSS uses #github-release-...) so items do not collapse.
      const url = link(typeof candidate === 'object' ? candidate?.['@href'] : candidate, base, true);
      const title = plain(text(entry.title), 500);
      if (!url || !title) return [];
      const content = plain(text(entry.encoded ?? entry.content ?? entry.description ?? entry.summary));
      const guid = text(entry.guid ?? entry.id).trim() || null;
      const dl = extractVerbatimDeadline(`${title} ${content}`);
      return [
        {
          title,
          url,
          entryKey: guid,
          content: content || title,
          publishedAt: date(entry.published ?? entry.pubDate ?? entry.updated ?? entry.date),
          deadline: dl?.deadline || null,
          deadlineEvidence: dl ? url : null,
          deadlineVerbatim: dl?.verbatim || null,
          mode: 'feed',
        },
      ];
    });
}

function isWafChallengeHtml(html, pageTitle) {
  if (/_Incapsula_Resource/i.test(html)) return true;
  if (/just a moment|attention required|verify you are human|access denied|enable javascript|sign in to continue/i.test(pageTitle)) {
    return true;
  }
  if (/cf-challenge|cdn-cgi\/challenge-platform/i.test(html) && html.length < 25000) return true;
  return false;
}

export function parsePage(html, url) {
  const $ = load(html);
  const pageTitle = $('title').first().text();
  if (isWafChallengeHtml(html, pageTitle)) {
    throw new PublicError(
      '目标站点启用了反爬/人机验证保护（WAF）或需要登录，按合规边界不绕过；请点击原文直达查看或手动录入。',
      502,
      'AUTH_REQUIRED',
    );
  }

  const hasSpaShell = Boolean($('#root,#app,#__next,[data-reactroot]').length);
  const noscriptHint = /enable javascript|requires javascript|启用\s*javascript/i.test($('noscript').text());

  $(
    'script,style,noscript,nav,footer,header,aside,form,iframe,object,template,[role=navigation],[role=banner],[role=contentinfo],[class*=cookie],[id*=cookie],[class*=advert],[class*=banner],[class*=social-share],[aria-hidden=true]',
  ).remove();

  const main = $('main,[role=main]').first();
  const article = $('article').first();
  const root = main.length ? main : article.length ? article : $('body');
  const title = plain(root.find('h1').first().text() || pageTitle, 500);
  const content = plain(root.html());

  const minChars = hasSpaShell || noscriptHint ? 220 : 160;
  if (!title || content.length < minChars) {
    throw new PublicError(
      '未读取到足够的公开正文（页面可能依赖前端脚本动态加载）；请改用 RSS 或手动关注。',
      502,
      'UNSUPPORTED',
    );
  }

  return [{ title, url, content, publishedAt: null, mode: 'page' }];
}

function dedupeItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = `${item.entryKey || item.url}::${item.title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

async function collectGitHub(source, { fetcher, conditional }) {
  const repo = new URL(githubURL(source.url)).pathname;
  const apiUrl = `https://api.github.com/repos${repo}/releases?per_page=10`;
  const headers = { Accept: 'application/vnd.github+json' };
  if (conditional && source.etag) headers['If-None-Match'] = source.etag;
  if (conditional && source.modified) headers['If-Modified-Since'] = source.modified;

  try {
    const response = await fetcher(apiUrl, { headers });
    if (response.status === 304) return { unchanged: true, items: [], ...response };
    let rows;
    try {
      rows = JSON.parse(response.text);
    } catch {
      throw new PublicError('GitHub 返回无效数据。', 502, 'PARSE');
    }
    if (!Array.isArray(rows)) {
      throw new PublicError('GitHub 返回的数据不是发行列表。', 502, 'PARSE');
    }
    const items = rows
      .filter(r => !r.draft && r.html_url)
      .slice(0, 10)
      .map(r => {
        const rawTitle = plain(r.name || r.tag_name, 500);
        const title = r.prerelease && !/alpha|beta|rc|pre/i.test(rawTitle) ? `[预发布] ${rawTitle}` : rawTitle;
        return {
          title,
          url: validateURL(r.html_url).href,
          content: plain(r.body || r.name || r.tag_name),
          publishedAt: date(r.published_at),
          mode: 'release',
        };
      });
    return { ...response, items, unchanged: false };
  } catch (err) {
    // If anonymous GitHub REST API hits shared-IP rate limit, fall back to robots-allowed /releases Atom negotiation.
    if (err?.code !== 'RATE_LIMIT' || fetcher !== safeFetch) throw err;
    const fallbackUrl = `https://github.com${repo}/releases`;
    const fbHeaders = { Accept: 'application/atom+xml, application/xml;q=0.9' };
    if (conditional && source.etag) fbHeaders['If-None-Match'] = source.etag;
    const fbRes = await fetcher(fallbackUrl, {
      headers: fbHeaders,
      beforeRequest: target => checkRobots(target, fetcher),
    });
    if (fbRes.status === 304) return { unchanged: true, items: [], ...fbRes };
    const feedItems = parseFeed(fbRes.text, fbRes.url)
      .slice(0, 10)
      .map(item => ({ ...item, mode: 'release' }));
    if (!feedItems.length) throw err;
    return { ...fbRes, items: feedItems, unchanged: false, fallbackUsed: 'github-releases-atom' };
  }
}

async function collectSite(source, { fetcher, conditional }) {
  const headers = { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  if (conditional && source.etag) headers['If-None-Match'] = source.etag;
  if (conditional && source.modified) headers['If-Modified-Since'] = source.modified;

  const response = await fetcher(source.url, {
    headers,
    beforeRequest: target => checkRobots(target, fetcher),
  });
  if (response.status === 304) return { unchanged: true, items: [], ...response };

  const type = String(response.headers['content-type'] || '');
  if (!/text\/(html|plain)|application\/xhtml\+xml/i.test(type)) {
    throw new PublicError('普通网站未返回 HTML 正文；若是订阅，请选择 RSS / Atom。', 502, 'UNSUPPORTED');
  }

  const $ = load(response.text);
  if (isWafChallengeHtml(response.text, $('title').first().text())) {
    throw new PublicError(
      '目标站点启用了反爬/人机验证保护（WAF）或需要登录，按合规边界不绕过；请点击原文直达查看或手动录入。',
      502,
      'AUTH_REQUIRED',
    );
  }
  const structured = [];

  // 1. Inline structured data already present on the page (HKSTP __NEXT_DATA__, SAP SuccessFactors table, HKU TEC cards)
  structured.push(...extractHkstpNextData($, response.url, plain));
  structured.push(...extractSuccessFactorsJobs($, response.url));
  if (/tec\.hku\.hk$/i.test(new URL(response.url).hostname)) {
    structured.push(...extractHkuTecEntries($, response.url));
  }

  // 2. Official sub-feeds explicitly declared by the page (RSS/Atom, Careers /search/, Imperial JSON)
  const discovered = discoverStructuredEndpoints($, response.text, response.url);
  for (const ep of discovered) {
    try {
      const subRes = await fetcher(ep.url, {
        beforeRequest: target => checkRobots(target, fetcher),
        timeout: 15000,
      });
      if (ep.type === 'rss') {
        const feedItems = parseFeed(subRes.text, subRes.url);
        if (feedItems.length) {
          structured.push(...feedItems);
          // For changelog-dedicated RSS (like OpenAI Codex), first matched feed is authoritative.
          if (/changelog|codex/i.test(ep.url)) break;
        }
      } else if (ep.type === 'successfactors') {
        const jobs = extractSuccessFactorsJobs(load(subRes.text), subRes.url);
        if (jobs.length) structured.push(...jobs);
      } else if (ep.type === 'imperial-json') {
        const articles = extractImperialArticlesJson(subRes.text, subRes.url);
        if (articles.length) structured.push(...articles);
      }
    } catch {
      // Sub-feed discovery is best-effort; safely continue to inline/page extraction.
    }
  }

  const uniqueStructured = dedupeItems(structured);
  if (uniqueStructured.length > 0) {
    return { ...response, items: uniqueStructured.slice(0, 50), unchanged: false, structured: true };
  }

  // 3. Fallback to clean whole-page snapshot monitoring
  const pageItems = parsePage(response.text, response.url);
  return { ...response, items: pageItems, unchanged: false, structured: false };
}

export async function collect(source, { fetcher = safeFetch, conditional = true } = {}) {
  if (['manual', 'social'].includes(source.kind)) {
    throw new PublicError('此来源仅供手动关注，未启用自动监控。', 400, 'MANUAL_ONLY');
  }
  if (source.kind === 'github') {
    return collectGitHub(source, { fetcher, conditional });
  }
  if (source.kind === 'rss') {
    const headers = {};
    if (conditional && source.etag) headers['If-None-Match'] = source.etag;
    if (conditional && source.modified) headers['If-Modified-Since'] = source.modified;
    const response = await fetcher(source.url, {
      headers,
      beforeRequest: target => checkRobots(target, fetcher),
    });
    if (response.status === 304) return { unchanged: true, items: [], ...response };
    const items = parseFeed(response.text, response.url);
    return { ...response, items, unchanged: false };
  }
  return collectSite(source, { fetcher, conditional });
}

export async function testConnection(source, fetcher = safeFetch) {
  if (['manual', 'social'].includes(source.kind)) {
    return {
      capability: 'manual',
      label: '仅支持手动关注',
      detail:
        source.kind === 'social'
          ? '未配置官方授权；保留原网站入口与快速录入通道，不自动抓取。'
          : '手动信息源不发起网络请求。',
    };
  }
  try {
    const result = await collect(source, { fetcher, conditional: false });
    const deadlineCount = result.items.filter(i => i.deadline).length;
    const dlSuffix = deadlineCount ? `（其中 ${deadlineCount} 条含原文截止日期）` : '';
    const fbSuffix = result.fallbackUsed ? '（已自动切换至公开 Releases 订阅通道，不受匿名 API 限流影响）' : '';
    if (source.kind === 'site' && !result.structured) {
      return {
        capability: 'automatic',
        label: '可自动监测',
        detail: `已读取公开正文（约 ${result.items[0]?.content?.length || 0} 字）；监测整页正文实质变化并在更新时提醒。`,
        count: result.items.length,
      };
    }
    return {
      capability: 'automatic',
      label: '可自动监测',
      detail: `连接成功，当前可结构化提取 ${result.items.length} 条独立信息${dlSuffix}${fbSuffix}。`,
      count: result.items.length,
    };
  } catch (error) {
    if (error.code === 'AUTH_REQUIRED') {
      return { capability: 'authorization', label: '需要授权或受 WAF 保护', detail: error.message };
    }
    if (['UNSUPPORTED', 'ROBOTS_HTML'].includes(error.code)) {
      return { capability: 'manual', label: '仅支持手动关注', detail: error.message };
    }
    return {
      capability: 'unavailable',
      label: '暂时无法访问',
      detail: error instanceof PublicError ? error.message : '连接失败，请稍后重试。',
    };
  }
}
