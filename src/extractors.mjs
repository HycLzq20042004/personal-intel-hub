import { normalizeURL, validateURL } from './network.mjs';

const MONTHS = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function safeUrl(raw, base, preserveHash = false) {
  try {
    return validateURL(new URL(String(raw || '').trim(), base).href, { preserveHash }).href;
  } catch {
    return null;
  }
}

function safeIso(raw) {
  if (!raw) return null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function buildValidDate(year, monthIdx, day, hour = 23, minute = 59) {
  const y = Number(year);
  const d = Number(day);
  const h = Number(hour);
  const m = Number(minute);
  if (!Number.isInteger(y) || y < 2020 || y > 2100 || monthIdx < 0 || monthIdx > 11 || d < 1 || d > 31) {
    return null;
  }
  const dt = new Date(y, monthIdx, d, Math.min(23, Math.max(0, h)), Math.min(59, Math.max(0, m)), 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== monthIdx || dt.getDate() !== d) return null;
  return dt.toISOString();
}

function parseClock(hourStr, minStr, ampm) {
  if (hourStr === undefined) return [23, 59];
  let h = Number(hourStr);
  const m = Number(minStr || 0);
  if (ampm) {
    const ap = ampm.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
  }
  return [h, m];
}

// Strictly evidence-driven: only extracts when an explicit deadline cue is immediately followed by an explicit calendar date.
export function extractVerbatimDeadline(text, now = new Date()) {
  const src = String(text || '').replace(/\s+/g, ' ');
  const cueRegex =
    /(?:application\s+deadline|registration\s+deadline|submission\s+deadline|closing\s+date|deadline|apply\s+by|申请截止|报名截止|截止日期|截止时间)\s*[:：]?\s*([^.;。\n]{4,60})/gi;

  for (const hit of src.matchAll(cueRegex)) {
    const seg = hit[1].trim();
    const cue = hit[0].slice(0, 60).trim();

    // 1. ISO or slash/dot: 2026-12-15 [23:59]
    const isoMatch = seg.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
    if (isoMatch) {
      const iso = buildValidDate(isoMatch[1], Number(isoMatch[2]) - 1, isoMatch[3], isoMatch[4] ?? 23, isoMatch[5] ?? 59);
      if (iso) return { deadline: iso, verbatim: cue };
    }

    // 2. Chinese: 2026年12月15日 [23:59]
    const zhMatch = seg.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?(?:\s*(\d{1,2}):(\d{2}))?/);
    if (zhMatch) {
      const iso = buildValidDate(zhMatch[1], Number(zhMatch[2]) - 1, zhMatch[3], zhMatch[4] ?? 23, zhMatch[5] ?? 59);
      if (iso) return { deadline: iso, verbatim: cue };
    }

    // 3. English Day-Month[-Year]: 29 Nov 2026 / 29 Nov, 23:59PM
    const dmy = seg.match(
      /^(\d{1,2})(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?(?:,?\s*(\d{4}))?(?:,?\s*(?:at\s*)?(\d{1,2}):(\d{2})\s*(am|pm)?)?/i,
    );
    if (dmy) {
      const monthIdx = MONTHS[dmy[2].toLowerCase()];
      let year = dmy[3] ? Number(dmy[3]) : now.getFullYear();
      if (!dmy[3] && monthIdx < now.getMonth() - 6) year += 1;
      const [h, m] = parseClock(dmy[4], dmy[5], dmy[6]);
      const iso = buildValidDate(year, monthIdx, dmy[1], h, m);
      if (iso) return { deadline: iso, verbatim: cue };
    }

    // 4. English Month-Day[-Year]: Nov 29, 2026 / December 15, 2026
    const mdy = seg.match(
      /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:,?\s*(?:at\s*)?(\d{1,2}):(\d{2})\s*(am|pm)?)?/i,
    );
    if (mdy) {
      const monthIdx = MONTHS[mdy[1].toLowerCase()];
      let year = mdy[3] ? Number(mdy[3]) : now.getFullYear();
      if (!mdy[3] && monthIdx < now.getMonth() - 6) year += 1;
      const [h, m] = parseClock(mdy[4], mdy[5], mdy[6]);
      const iso = buildValidDate(year, monthIdx, mdy[2], h, m);
      if (iso) return { deadline: iso, verbatim: cue };
    }
  }
  return null;
}

export function extractHkstpNextData($, baseUrl, plainFn) {
  const raw = $('#__NEXT_DATA__').text();
  if (!raw) return [];
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const pageProps = data?.props?.pageProps;
  if (!pageProps || (!Array.isArray(pageProps.featuredJobs) && !Array.isArray(pageProps.events))) {
    return [];
  }

  const items = [];
  if (Array.isArray(pageProps.featuredJobs)) {
    for (const job of pageProps.featuredJobs.slice(0, 20)) {
      const titleBase = String(job.job_title || '').trim();
      if (!titleBase) continue;
      const company = job.company?.company_name || job.company?.company_name_tc || '';
      const title = company ? `${titleBase} · ${company}` : titleBase;
      const slugPart = job.slug ? `/${encodeURIComponent(job.slug)}` : '';
      const jobUrl = safeUrl(job.url || `/jobs/${job.id}${slugPart}`, baseUrl);
      if (!jobUrl) continue;
      const desc = plainFn(job.job_description || job.company_overview || title);
      const overview = job.company_overview ? `\n公司简介：${plainFn(job.company_overview, 500)}` : '';
      const expireIso = safeIso(job.expire_at);
      items.push({
        title,
        url: jobUrl,
        content: `${desc}${overview}`.slice(0, 30000),
        publishedAt: safeIso(job.publish_at),
        deadline: expireIso,
        deadlineEvidence: expireIso ? jobUrl : null,
        mode: 'structured',
      });
    }
  }

  if (Array.isArray(pageProps.events)) {
    for (const ev of pageProps.events.slice(0, 15)) {
      const title = String(ev.title || '').trim();
      const evUrl = safeUrl(ev.url || (ev.id ? `/events/${ev.id}/${encodeURIComponent(ev.slug || '')}` : ''), baseUrl);
      if (!title || !evUrl) continue;
      const content = plainFn(ev.content || ev.description || title);
      const endIso = safeIso(ev.end_at);
      items.push({
        title: `[活动/项目] ${title}`,
        url: evUrl,
        content: content || title,
        publishedAt: safeIso(ev.created_at || ev.start_at),
        deadline: endIso,
        deadlineEvidence: endIso ? evUrl : null,
        mode: 'structured',
      });
    }
  }

  return items;
}

export function extractSuccessFactorsJobs($, baseUrl) {
  const rows = $('tr.data-row');
  if (!rows.length) return [];
  const items = [];
  rows.slice(0, 25).each((_, tr) => {
    const el = $(tr);
    const link = el.find('a.jobTitle-link').first();
    const title = link.text().replace(/\s+/g, ' ').trim();
    const url = safeUrl(link.attr('href'), baseUrl);
    if (!title || !url) return;
    const loc = el.find('.jobLocation').first().text().replace(/\s+/g, ' ').trim();
    const dateRaw = el.find('.jobDate').first().text().replace(/\s+/g, ' ').trim();
    const dept = el.find('.jobDepartment, .jobFacility').first().text().replace(/\s+/g, ' ').trim();
    const parts = [`职位名称：${title}`];
    if (dept) parts.push(`部门：${dept}`);
    if (loc) parts.push(`地点：${loc}`);
    if (dateRaw) parts.push(`发布日期：${dateRaw}`);
    parts.push('来源：官方招聘列表（请打开原文查看完整职责与申请入口）');
    items.push({
      title,
      url,
      content: parts.join('\n'),
      publishedAt: safeIso(dateRaw),
      mode: 'structured',
    });
  });
  return items;
}

export function extractImperialArticlesJson(jsonText, baseUrl) {
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!Array.isArray(data?.articles)) return [];
  return data.articles.slice(0, 20).flatMap(article => {
    const title = String(article.headline || '').replace(/\s+/g, ' ').trim();
    const url = safeUrl(article.articleURL, baseUrl);
    if (!title || !url) return [];
    const summary = String(article.summary || title).replace(/\s+/g, ' ').trim();
    const dl = extractVerbatimDeadline(`${title} ${summary}`);
    return [
      {
        title,
        url,
        content: summary,
        publishedAt: safeIso(article.sortDate || article.date),
        deadline: dl?.deadline || null,
        deadlineEvidence: dl ? url : null,
        deadlineVerbatim: dl?.verbatim || null,
        mode: 'structured',
      },
    ];
  });
}

export function extractHkuTecEntries($, baseUrl) {
  const items = [];

  // 1. Direct event cards and headings linking to /event/
  $('h2 a[href*="/event/"], h3 a[href*="/event/"], a[href*="/event/"]').each((_, node) => {
    const a = $(node);
    if (!a.attr('href')) return;
    const url = safeUrl(a.attr('href'), baseUrl);
    if (!url) return;
    const container = a.closest('article, .elementor-widget-container, .swiper-slide, .elementor-column, li');
    const containerText = container.text().replace(/\s+/g, ' ').trim();
    let title = a.text().replace(/\s+/g, ' ').trim();
    if (/^(register now|learn more|more details|read more|view more)$/i.test(title) || title.length < 4) {
      const heading = container.find('h1,h2,h3,h4').first().text().replace(/\s+/g, ' ').trim();
      title = heading || containerText.slice(0, 100);
    }
    if (!title || title.length < 4) return;
    const content = containerText.length >= title.length ? containerText.slice(0, 1500) : title;
    const dl = extractVerbatimDeadline(content);
    items.push({
      title,
      url,
      content,
      publishedAt: null,
      deadline: dl?.deadline || null,
      deadlineEvidence: dl ? url : null,
      deadlineVerbatim: dl?.verbatim || null,
      mode: 'structured',
    });
  });

  // 2. Call-for-applications banners / slides with explicit deadlines (e.g. DeepTech100+)
  $('.swiper-slide, .banner, article, section, .elementor-widget-container, div, a[href]').each((_, node) => {
    const el = $(node);
    if (el.children().length > 8 || el.find('a[href]').length > 1) return;
    const txt = el.text().replace(/\s+/g, ' ').trim();
    if (!/call for applications|deadline\s*:/i.test(txt) || txt.length > 500 || txt.length < 20) return;
    const a = el.find('a[href]').first().length ? el.find('a[href]').first() : el.closest('a[href]');
    if (!a.attr('href')) return;
    const url = safeUrl(a.attr('href'), baseUrl);
    if (!url) return;
    const dl = extractVerbatimDeadline(txt);
    if (!dl) return;
    const cleanTitle = txt
      .replace(/\b(?:Learn More|Register Now|Apply Now|More Details)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    items.push({
      title: el.find('h1,h2,h3,h4').first().text().trim() || cleanTitle,
      url,
      content: txt,
      publishedAt: null,
      deadline: dl.deadline,
      deadlineEvidence: url,
      deadlineVerbatim: dl.verbatim,
      mode: 'structured',
    });
  });

  const unique = [];
  const titleKey = title => title.normalize('NFKC').toLowerCase()
    .replace(/\[?call for applications\]?|\bdeadline\s*[:：].*$/gi, '').replace(/\s+/g, ' ').trim();
  for (const item of items) {
    const key = titleKey(item.title);
    const index = unique.findIndex(other => normalizeURL(other.url) === normalizeURL(item.url) ||
      (key && titleKey(other.title) === key));
    if (index < 0) unique.push(item);
    else {
      const old = unique[index];
      if ((item.deadline && !old.deadline) ||
          (Boolean(item.deadline) === Boolean(old.deadline) && item.content.length > old.content.length)) {
        unique[index] = item;
      }
    }
  }
  return unique.slice(0, 20);
}

// Discover official structured sub-feeds declared by the page itself (RSS/Atom, Careers /search/, Imperial JSON).
export function discoverStructuredEndpoints($, rawHtml, baseUrl) {
  const host = new URL(baseUrl).hostname.toLowerCase();
  const discovered = [];

  // 1. Official <link type="application/rss+xml|atom+xml">
  const feedLinks = $('link[type*="rss"], link[type*="atom"]')
    .map((_, el) => $(el).attr('href'))
    .get()
    .filter(Boolean);

  // Prefer topic-specific feeds (e.g. /codex/changelog/rss.xml) over comments feeds.
  const rankedFeeds = feedLinks
    .filter(href => !/\/comments\/feed\/?$/i.test(href))
    .sort((a, b) => (/changelog|codex/i.test(b) ? 1 : 0) - (/changelog|codex/i.test(a) ? 1 : 0));

  for (const href of rankedFeeds.slice(0, 2)) {
    const url = safeUrl(href, baseUrl);
    if (!url) continue;
    const targetHost = new URL(url).hostname.toLowerCase();
    // Allow same origin or known official paired OpenAI docs domain.
    const trustedPair =
      targetHost === host ||
      (host === 'learn.chatgpt.com' && targetHost === 'developers.openai.com');
    if (trustedPair) {
      discovered.push({ type: 'rss', url });
    }
  }

  // 2. SAP SuccessFactors careers portal (e.g. careers.hkpc.org) -> public /search/ job table
  if (
    !$('tr.data-row').length &&
    ($('a[href*="/job/"]').length > 0 || $('a[href*="/go/"]').length > 0) &&
    /careers\./i.test(host)
  ) {
    const searchUrl = safeUrl('/search/?q=&sortColumn=referencedate&sortDirection=desc', baseUrl);
    if (searchUrl) discovered.push({ type: 'successfactors', url: searchUrl });
  }

  // 3. Imperial College official articles JSON feed referenced in page HTML (absolute or root-relative)
  const imperialMatch = rawHtml.match(/(?:https?:\/\/www\.imperial\.ac\.uk)?\/news\/articles\/feeds\/[^"'\s<>]+\.json/i);
  if (imperialMatch) {
    const jsonUrl = safeUrl(imperialMatch[0], baseUrl);
    if (jsonUrl) discovered.push({ type: 'imperial-json', url: jsonUrl });
  }

  return discovered;
}
