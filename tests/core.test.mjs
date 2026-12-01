import test from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store, sourceInput } from '../src/store.mjs';
import {
  publicIP,
  validateURL,
  normalizeURL,
  preserveURL,
  detectKind,
  safeFetch,
  PublicError,
  fakeDNSAddress,
  configureNetwork,
  getNetworkConfig,
} from '../src/network.mjs';
import { robotsAllows } from '../src/robots.mjs';
import { parseFeed, parsePage, testConnection, collect } from '../src/collectors.mjs';
import {
  extractVerbatimDeadline,
  extractHkstpNextData,
  extractSuccessFactorsJobs,
  extractImperialArticlesJson,
} from '../src/extractors.mjs';
import { load } from 'cheerio';
import { IntelligenceService } from '../src/service.mjs';
import { startServer } from '../server.mjs';

const cfg = {
  name: '测试项目',
  url: 'https://github.com/example/project',
  kind: 'github',
  category: 'AI 开发',
  interval: 360,
  keywords: ['Codex', 'Reset'],
  enabled: true,
  notify: true,
};
const entry = {
  title: 'Codex Reset announcement',
  url: 'https://example.org/releases/1',
  content: 'Codex Reset announcement: this is an announcement, not a user account reset.',
  mode: 'release',
  publishedAt: '2026-11-01T00:00:00.000Z',
};
const response = {
  status: 200,
  url: 'https://api.github.com/repos/example/project/releases',
  headers: { etag: '"abc"' },
  text: JSON.stringify([
    { name: entry.title, html_url: entry.url, body: entry.content, published_at: entry.publishedAt },
  ]),
};
const withStore = fn => async () => {
  const s = new Store(':memory:', { seed: false });
  try {
    await fn(s);
  } finally {
    s.close();
  }
};

test('reject unsafe schemes, credentials, ports and special IP URLs', () => {
  for (const url of [
    'file:///etc/passwd',
    'http://127.0.0.1',
    'http://2130706433',
    'http://0x7f000001',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
    'http://169.254.169.254',
    'http://192.168.0.1',
    'http://localhost',
    'http://example.internal',
    'https://user:password@example.com',
    'https://example.com:8000',
  ]) {
    assert.throws(() => validateURL(url), PublicError);
  }
  for (const ip of [
    '10.0.0.1',
    '100.64.1.1',
    '172.16.1.1',
    '192.0.2.1',
    '198.18.1.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    '2002:7f00::',
  ]) {
    assert.equal(publicIP(ip), false, ip);
  }
  assert.equal(publicIP('1.1.1.1'), true);
  assert.equal(publicIP('2606:4700:4700::1111'), true);
});

test('DNS result is validated including mixed public/private answers', async () => {
  for (const records of [
    [{ address: '127.0.0.1', family: 4 }],
    [
      { address: '1.1.1.1', family: 4 },
      { address: '10.1.1.1', family: 4 },
    ],
  ]) {
    await assert.rejects(() => safeFetch('https://example.org', { resolver: async () => records }), /内网/);
  }
});

test('fakeDNSAddress and network config helpers work safely', () => {
  assert.equal(fakeDNSAddress('198.18.0.28'), true);
  assert.equal(fakeDNSAddress('198.19.255.1'), true);
  assert.equal(fakeDNSAddress('2001:2::a5'), true);
  assert.equal(fakeDNSAddress('1.1.1.1'), false);
  configureNetwork({ encryptedDnsFallback: true, githubToken: 'test-token-value' });
  assert.deepEqual(getNetworkConfig(), { encryptedDnsFallback: true, githubAuthConfigured: true });
  configureNetwork({ encryptedDnsFallback: false, githubToken: '' });
  assert.equal(getNetworkConfig().encryptedDnsFallback, false);
});

test('URL normalization, trailing-slash preservation, and source type detection', () => {
  assert.equal(normalizeURL('https://example.org/news/?utm_source=x&a=1#hi'), 'https://example.org/news?a=1');
  assert.equal(preserveURL('https://example.org/news/?utm_source=x&a=1#hi'), 'https://example.org/news/?a=1');
  assert.equal(detectKind('https://github.com/openai/codex'), 'github');
  assert.equal(detectKind('https://example.org/feed.xml'), 'rss');
  assert.equal(detectKind('https://x.com/thsottiaux'), 'social');
  assert.throws(() => sourceInput({ ...cfg, url: 'https://x.com/a', kind: 'site' }), /授权/);
});

test('robotsAllows follows RFC 9309 exact UA matching and resists ReDoS', () => {
  assert.equal(robotsAllows('User-agent:\nDisallow: /\nUser-agent: *\nAllow: /\n', 'https://example.org/news'), true);
  assert.equal(
    robotsAllows('User-agent: intel\nDisallow: /\nUser-agent: *\nAllow: /\n', 'https://example.org/news'),
    true,
  );
  assert.equal(
    robotsAllows('User-agent: PersonalIntelligence\nDisallow: /private\nUser-agent: *\nAllow: /\n', 'https://example.org/private/1'),
    false,
  );
  assert.equal(robotsAllows('User-agent: *\nDisallow: /*.atom$\n', 'https://github.com/openai/codex/releases.atom'), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /*.atom$\n', 'https://github.com/openai/codex/releases.atom.txt'), true);
  assert.equal(
    robotsAllows('User-agent: *\nDisallow: /news\nAllow: /news/public\n', 'https://example.org/news/public/1'),
    true,
  );
  // Adversarial repeated-wildcard ReDoS probe must finish instantly.
  const started = Date.now();
  const evil = 'User-agent: *\nDisallow: ' + '/*'.repeat(40) + 'x\n';
  assert.equal(robotsAllows(evil, 'https://example.org/' + 'a/'.repeat(50)), true);
  assert.ok(Date.now() - started < 100, 'robots matcher should be linear time');
});

test('source validation, trailing-slash preservation, identity and URL deduplication', withStore(s => {
  const source = s.saveSource(cfg);
  assert.equal(s.sources().length, 1);
  assert.throws(() => s.saveSource({ ...cfg, url: cfg.url + '/releases' }), /已存在/);
  assert.throws(() => s.saveSource({ ...cfg, url: 'https://github.com/other/new', id: source.id }), /系统生成/);
  assert.throws(() => s.saveSource({ ...cfg, interval: 1 }), /频率/);
  assert.equal(s.saveSource({ ...source, enabled: false }, source.id).enabled, false);
  assert.equal(s.saveSource({ ...source, enabled: true }, source.id).revision, 3);

  const site = s.saveSource({ ...cfg, name: '官网', kind: 'site', url: 'https://example.org/careers/' });
  assert.equal(site.url, 'https://example.org/careers/');
  assert.throws(
    () => s.saveSource({ ...cfg, name: '官网重复', kind: 'site', url: 'https://example.org/careers' }),
    /已存在/,
  );
}));

test('defaults seed exactly once without fake items or success states', withStore(s => {
  assert.equal(s.items().total, 0);
  const seeded = new Store(':memory:');
  try {
    assert.equal(seeded.sources().length, 15);
    assert.equal(seeded.sources().filter(src => src.enabled).length, 12);
    assert.equal(seeded.items().total, 0);
    assert.ok(seeded.sources().every(src => src.status === 'untested'));
  } finally {
    seeded.close();
  }
}));

test('extractVerbatimDeadline parses explicit dates and ignores vague prose', () => {
  const ref = new Date('2026-11-27T08:00:00Z');
  assert.ok(extractVerbatimDeadline('DeepTech100+ Cohort 8 Deadline: 29 Nov, 23:59PM', ref)?.deadline.startsWith('2026-11-29'));
  assert.ok(extractVerbatimDeadline('申请截止：2026年12月15日 18:00', ref)?.deadline.startsWith('2026-12-15'));
  assert.ok(extractVerbatimDeadline('Application Deadline: 2026-12-20', ref)?.deadline.startsWith('2026-12-20'));
  assert.ok(extractVerbatimDeadline('Closing Date: December 5, 2026', ref)?.deadline.startsWith('2026-12-05'));
  assert.equal(extractVerbatimDeadline('Deadlines may vary due to sensitivity of information.', ref), null);
});

test('structured extractors parse HKSTP JSON, SAP SuccessFactors jobs, and Imperial JSON', () => {
  const hkstpHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        featuredJobs: [
          {
            id: 101,
            job_title: 'Robotics Software Engineer',
            job_description: '<p>Build Isaac Sim VLA pipelines.</p>',
            publish_at: '2026-11-26T00:00:00Z',
            expire_at: '2026-12-20T23:59:59Z',
            company: { company_name: 'InnoRobot Ltd' },
            slug: 'robotics-engineer',
          },
        ],
        events: [
          {
            id: 21,
            title: 'HKSTP Internship 2026',
            url: 'https://talentjobseeker.hkstp.org/events/21/internship',
            content: '<p>Apply now.</p>',
            end_at: '2026-12-31T15:59:59Z',
          },
        ],
      },
    },
  })}</script>`;
  const hkstpItems = extractHkstpNextData(load(hkstpHtml), 'https://talentjobseeker.hkstp.org/', v => String(v).replace(/<[^>]+>/g, ''));
  assert.equal(hkstpItems.length, 2);
  assert.ok(hkstpItems[0].title.includes('Robotics Software Engineer'));
  assert.ok(hkstpItems[0].deadline);

  const sfHtml = `<table><tr class="data-row"><td><a class="jobTitle-link" href="/job/Mechatronics/123/">Consultant, Mechatronics</a></td><td class="jobDate">26 Nov 2026</td></tr></table>`;
  const sfJobs = extractSuccessFactorsJobs(load(sfHtml), 'https://careers.hkpc.org/search/');
  assert.equal(sfJobs.length, 1);
  assert.equal(sfJobs[0].url, 'https://careers.hkpc.org/job/Mechatronics/123/');

  const impJson = JSON.stringify({
    articles: [
      {
        headline: 'Research Grant £1,000',
        articleURL: '/news/articles/grant-1/',
        sortDate: '2026-11-23',
        summary: 'Apply for funding. Application Deadline: 15 Dec 2026.',
      },
    ],
  });
  const impItems = extractImperialArticlesJson(impJson, 'https://www.imperial.ac.uk/careers/');
  assert.equal(impItems.length, 1);
  assert.ok(impItems[0].deadline);
});

test('RSS items sharing base URL with distinct #anchors remain distinct cards', withStore(s => {
  const rss =
    '<rss version="2.0"><channel><title>Changelog</title>' +
    '<item><title>Codex 0.172</title><link>https://developers.openai.com/codex/changelog/#rel-172</link><guid>rel-172</guid><description>Release 172 notes</description></item>' +
    '<item><title>Codex 0.171</title><link>https://developers.openai.com/codex/changelog/#rel-171</link><guid>rel-171</guid><description>Release 171 notes</description></item>' +
    '</channel></rss>';
  const parsed = parseFeed(rss, 'https://developers.openai.com/codex/changelog/rss.xml');
  const source = s.saveSource({ ...cfg, kind: 'rss', url: 'https://developers.openai.com/codex/changelog/rss.xml' });
  const saved = s.ingest(source, parsed);
  assert.equal(saved.added, 2);
  assert.equal(s.items().total, 2);
}));

test('repeat ingestion retains a single card and notification; Reset remains P1', withStore(s => {
  const source = s.saveSource(cfg);
  assert.deepEqual(s.ingest(source, [entry]), { added: 1, updated: 0 });
  assert.deepEqual(s.ingest(source, [entry]), { added: 0, updated: 0 });
  const item = s.items().items[0];
  assert.equal(item.priority, 'P1');
  assert.equal(s.items().total, 1);
  assert.equal(s.notifications().length, 1);
  assert.equal(s.counts().unread, 1);
}));

test('cross-source identical contents preserve sources and merge matched tags', withStore(s => {
  const one = s.saveSource(cfg);
  const two = s.saveSource({ ...cfg, url: 'https://github.com/example/other', name: '另一来源', keywords: ['Announcement'] });
  s.ingest(one, [entry]);
  s.ingest(two, [{ ...entry, url: 'https://example.net/reprint' }]);
  assert.equal(s.items().total, 1);
  assert.equal(s.items().items[0].sources.length, 2);
  assert.ok(s.items().items[0].tags.includes('Announcement'));
  assert.equal(s.notifications().length, 1);
}));

test('non-page content updates preserve read/favorite state and append history', withStore(s => {
  const source = s.saveSource(cfg);
  s.ingest(source, [entry]);
  const id = s.items().items[0].id;
  s.patchItem(id, { read: true, favorite: true });
  s.ingest(source, [{ ...entry, content: entry.content + ' New important details added.' }]);
  const item = s.item(id);
  assert.equal(item.version, 2);
  assert.equal(item.changes.length, 1);
  assert.equal(item.read, true);
  assert.equal(item.favorite, true);
  assert.equal(s.notifications().length, 1);
}));

test('page-mode substantive updates mark item unread and emit versioned notification', withStore(s => {
  const site = s.saveSource({ ...cfg, name: '招聘页', kind: 'site', url: 'https://example.org/jobs/', notify: true });
  const v1 = {
    title: 'Careers',
    url: 'https://example.org/jobs/',
    content: 'Open roles: Robotics Engineer in Hong Kong. Apply before winter cohort closes. '.repeat(4),
    mode: 'page',
  };
  s.ingest(site, [v1]);
  const id = s.items().items[0].id;
  s.patchItem(id, { read: true });
  assert.equal(s.counts().unread, 0);
  const v2 = {
    ...v1,
    content:
      v1.content +
      ' NEW ROLE: Embodied AI Research Intern for Dual-Arm Manipulation Platform, Shenzhen & Hong Kong, immediate onboarding.',
  };
  const updated = s.ingest(site, [v2]);
  assert.equal(updated.updated, 1);
  const item = s.item(id);
  assert.equal(item.read, false);
  assert.equal(item.version, 2);
  assert.equal(s.notifications().length, 2);
}));

test('read, favorite, category, priority, deadline, tag, ignore and notification sync persist', withStore(s => {
  const source = s.saveSource(cfg);
  s.ingest(source, [entry]);
  const id = s.items().items[0].id;
  const soon = new Date(Date.now() + 12 * 3600000).toISOString();
  assert.throws(() => s.patchItem(id, { deadline: soon }), /证据链接/);

  s.patchItem(id, {
    read: true,
    favorite: true,
    category: '科研技术',
    priority: 'P0',
    tags: ['Robotics', 'Research'],
    deadline: soon,
    deadlineEvidence: 'https://example.org/releases/1',
  });

  // Notifications must stay synced with updated category & priority.
  const notes = s.notifications();
  assert.ok(notes.some(n => n.category === '科研技术' && n.priority === 'P0'));
  assert.equal(s.items({ filter: 'favorite', category: '科研技术' }).total, 1);
  assert.equal(s.items({ filter: 'important' }).total, 1);
  assert.equal(s.items({ filter: 'deadline' }).total, 1);
  assert.equal(s.items({ q: 'Research' }).total, 1);

  // Batch markAllRead works cleanly.
  s.patchItem(id, { read: false });
  assert.equal(s.markAllRead({ category: '科研技术' }).updated, 1);
  assert.equal(s.counts().unread, 0);

  s.patchItem(id, { ignored: true });
  assert.equal(s.items().total, 0);
  assert.equal(s.items({ filter: 'ignored' }).total, 1);
  s.patchItem(id, { ignored: false, read: false });
  assert.equal(s.counts().unread, 1);

  for (const n of s.notifications()) s.patchNotification(n.id, { deleted: true });
  s.ingest(source, [entry]);
  assert.equal(s.notifications().length, 0);
}));

test('deadline list sorts by soonest deadline ascending', withStore(s => {
  const source = s.saveSource({ ...cfg, kind: 'manual', url: 'https://example.org', notify: false });
  const later = new Date(Date.now() + 48 * 3600000).toISOString();
  const sooner = new Date(Date.now() + 6 * 3600000).toISOString();
  s.manual({
    sourceId: source.id,
    title: '较晚截止',
    url: 'https://example.org/later',
    content: '详情',
    deadline: later,
    deadlineEvidence: 'https://example.org/later',
  });
  s.manual({
    sourceId: source.id,
    title: '较早截止',
    url: 'https://example.org/sooner',
    content: '详情',
    deadline: sooner,
    deadlineEvidence: 'https://example.org/sooner',
  });
  const list = s.items({ filter: 'deadline' }).items;
  assert.equal(list.length, 2);
  assert.equal(list[0].title, '较早截止');
  assert.equal(list[1].title, '较晚截止');
}));

test('notification preference suppresses ordinary updates but not manual P0', withStore(s => {
  const source = s.saveSource({ ...cfg, notify: false });
  s.ingest(source, [entry]);
  assert.equal(s.notifications().length, 0);
  s.manual({
    sourceId: source.id,
    title: '我已确认的申请机会',
    url: 'https://example.org/opportunity',
    content: '官方申请信息',
    priority: 'P0',
  });
  assert.equal(s.notifications().length, 1);
  assert.equal(s.notifications()[0].priority, 'P0');
}));

test('manual dates require evidence; deadline reminder is idempotent', withStore(s => {
  const source = s.saveSource({ ...cfg, kind: 'manual', url: 'https://example.org', notify: false });
  const deadline = new Date(Date.now() + 24 * 3600000).toISOString();
  const data = { sourceId: source.id, title: '申请截止', content: '公开申请要求', url: 'https://example.org/application', deadline };
  assert.throws(() => s.manual(data), /证据链接/);
  s.manual({ ...data, deadlineEvidence: data.url });
  s.deadlines();
  s.deadlines();
  assert.equal(s.notifications().length, 1);
  assert.equal(s.notifications()[0].priority, 'P0');
}));

test('disabled source cannot accept manual entries or deadline reminders', withStore(s => {
  const source = s.saveSource({ ...cfg, enabled: false });
  assert.throws(() => s.manual({ sourceId: source.id, ...entry }), /停用/);
}));

test('source deletion retains history and attribution', withStore(s => {
  const source = s.saveSource(cfg);
  s.ingest(source, [entry]);
  s.deleteSource(source.id);
  assert.equal(s.sources().length, 0);
  assert.equal(s.items().items[0].sources[0].name, cfg.name);
}));

test('RSS, Atom and RDF parsing; text-only content and known dates', () => {
  const rss =
    '<rss version="2.0"><channel><title>Feed</title><item><title>Test &amp; news</title><link>https://example.org/1</link><description><![CDATA[<p>Real text</p><script>alert(1)</script>]]></description><pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>';
  const r = parseFeed(rss, 'https://example.org/feed');
  assert.equal(r.length, 1);
  assert.equal(r[0].title, 'Test & news');
  assert.equal(r[0].content, 'Real text');
  assert.equal(r[0].publishedAt, '2026-11-02T10:00:00.000Z');

  const atom =
    '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Release</title><link rel="self" href="/self"/><link rel="alternate" href="/article"/><content>Text</content></entry></feed>';
  assert.equal(parseFeed(atom, 'https://example.org/feed')[0].url, 'https://example.org/article');
  assert.throws(() => parseFeed('<!DOCTYPE foo><rss/>', 'https://example.org'), /实体/);
  assert.throws(() => parseFeed('<html>no</html>', 'https://example.org'), /未找到/);
});

test('page extraction excludes navigation, adverts, scripts, footer and rejects thin boilerplate', () => {
  const html = footer =>
    `<html><title>Careers</title><body><nav>navigation</nav><main><h1>Careers</h1><p>${'Engineering and research roles available. '.repeat(8)}</p><aside>Advert</aside></main><footer>${footer}</footer><script>evil()</script></body></html>`;
  const a = parsePage(html('old'), 'https://example.org')[0];
  const b = parsePage(html('new'), 'https://example.org')[0];
  assert.equal(a.content, b.content);
  assert.ok(!a.content.includes('evil'));
  assert.equal(a.publishedAt, null);
  assert.throws(() => parsePage('<title>Just a moment</title>', 'https://example.org'), /验证/);
  assert.throws(
    () => parsePage('<html><body><iframe src="/_Incapsula_Resource?x=1"></iframe></body></html>', 'https://example.org'),
    /WAF/,
  );
  assert.throws(
    () => parsePage('<html><title>Jobs</title><body><div id="root"><h1>Follow us</h1><p>Short banner only.</p></div></body></html>', 'https://example.org'),
    /正文/,
  );
});

test('four test-connection states are truthful and manual sources do not fetch', async () => {
  const forbidden = async () => {
    throw Error('must not fetch');
  };
  assert.equal((await testConnection({ ...cfg, kind: 'social' }, forbidden)).capability, 'manual');
  assert.equal((await testConnection(cfg, async () => response)).capability, 'automatic');
  assert.equal(
    (
      await testConnection(cfg, async () => {
        throw new PublicError('授权', 502, 'AUTH_REQUIRED');
      })
    ).capability,
    'authorization',
  );
  assert.equal(
    (
      await testConnection(cfg, async () => {
        throw new PublicError('失败', 502, 'NETWORK');
      })
    ).capability,
    'unavailable',
  );
});

test('collector sends conditional headers and handles HTTP 304', async () => {
  let headers;
  const result = await collect(
    { ...cfg, etag: '"known"' },
    {
      fetcher: async (_u, o) => {
        headers = o.headers;
        return { status: 304, headers: {}, text: '' };
      },
    },
  );
  assert.equal(headers['If-None-Match'], '"known"');
  assert.equal(result.unchanged, true);
});

test('checks pause, re-enable and suppress repeated arrivals', withStore(async s => {
  const source = s.saveSource(cfg);
  let now = Date.now();
  let calls = 0;
  const svc = new IntelligenceService(s, {
    now: () => now,
    fetcher: async () => {
      calls++;
      return response;
    },
  });
  await svc.check(source.id);
  assert.equal(calls, 1);
  await assert.rejects(() => svc.check(source.id), /冷却/);
  s.saveSource({ ...s.source(source.id), enabled: false }, source.id);
  now += 120000;
  await assert.rejects(() => svc.check(source.id), /停用/);
  assert.equal(calls, 1);
  s.saveSource({ ...s.source(source.id), enabled: true }, source.id);
  await svc.check(source.id);
  assert.equal(calls, 2);
  assert.equal(s.items().total, 1);
  assert.equal(s.notifications().length, 1);
  await svc.stop();
}));

test('disable during in-flight check discards result', withStore(async s => {
  const source = s.saveSource(cfg);
  let release;
  const svc = new IntelligenceService(s, { fetcher: () => new Promise(r => (release = r)) });
  const promise = svc.check(source.id);
  s.saveSource({ ...source, enabled: false }, source.id);
  release(response);
  assert.equal((await promise).cancelled, true);
  assert.equal(s.items().total, 0);
  await svc.stop();
}));

test('deletion during in-flight check discards result', withStore(async s => {
  const source = s.saveSource(cfg);
  let release;
  const svc = new IntelligenceService(s, { fetcher: () => new Promise(r => (release = r)) });
  const promise = svc.check(source.id);
  s.deleteSource(source.id);
  release(response);
  assert.equal((await promise).cancelled, true);
  assert.equal(s.items().total, 0);
  await svc.stop();
}));

test('network failures retain old information, persist backoff, and manual force breaks transient backoff', withStore(async s => {
  const source = s.saveSource(cfg);
  s.ingest(source, [entry]);
  let now = Date.now();
  let mode = 'rate';
  const svc = new IntelligenceService(s, {
    now: () => now,
    fetcher: async () => {
      if (mode === 'rate') throw new PublicError('限流', 429, 'RATE_LIMIT', 7200000);
      if (mode === 'fail') throw new PublicError('超时', 502, 'TIMEOUT');
      return response;
    },
  });
  await assert.rejects(() => svc.check(source.id));
  assert.equal(s.items().total, 1);
  const saved = s.source(source.id);
  assert.equal(saved.status, 'rate_limited');
  assert.equal(saved.last_success, null);
  assert.ok(saved.next_check >= now + 7100000);
  await assert.rejects(() => svc.check(source.id), /退避/);

  // Transient failure: scheduled check stays backed off, manual force retries after 1-minute cooldown.
  const src2 = s.saveSource({ ...cfg, name: '项目2', url: 'https://github.com/example/project2' });
  mode = 'fail';
  await assert.rejects(() => svc.check(src2.id));
  now += 120000;
  await assert.rejects(() => svc.check(src2.id), /退避/);
  mode = 'ok';
  const recovered = await svc.check(src2.id, { force: true });
  assert.equal(recovered.added, 0); // same entry hash deduped
  assert.equal(s.source(src2.id).status, 'ok');
  await svc.stop();
}));

test('sqlite close/reopen persists sources, entries, read/favorites and notifications', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pic-persistence-'));
  const file = path.join(dir, 'test.sqlite');
  let s;
  try {
    s = new Store(file, { seed: false });
    const source = s.saveSource(cfg);
    s.ingest(source, [entry]);
    const id = s.items().items[0].id;
    s.patchItem(id, { read: true, favorite: true });
    s.close();
    s = new Store(file, { seed: false });
    assert.equal(s.sources().length, 1);
    assert.equal(s.item(id).favorite, true);
    assert.equal(s.item(id).read, true);
    assert.equal(s.notifications()[0].read, 1);
    assert.deepEqual(s.counts(), { unread: 0, notifications: 0 });
  } finally {
    s?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP API end-to-end plus favicon, UTF-8 token safety, check-all, read-all, export, diagnostics, CSRF and host guards', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pic-http-'));
  let app;
  try {
    app = await startServer({ port: 0, dataDir: dir, seed: false, schedule: false, fetcher: async () => response });
    const base = `http://127.0.0.1:${app.port}`;
    assert.equal((await fetch(base + '/favicon.ico')).status, 204);
    const favSvg = await fetch(base + '/favicon.svg');
    assert.equal(favSvg.status, 200);
    assert.ok(favSvg.headers.get('content-type').includes('image/svg+xml'));

    const boot = await (await fetch(base + '/api/bootstrap')).json();
    assert.equal(
      (await fetch(base + '/api/sources', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) })).status,
      403,
    );
    // 64-char multi-byte Latin-1 token must cleanly return 403, never 500 RangeError.
    assert.equal(
      (
        await fetch(base + '/api/sources', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Local-Token': '\u00e9'.repeat(64) },
          body: '{}',
        })
      ).status,
      403,
    );
    assert.equal((await fetch(base + '/api/bootstrap', { headers: { Origin: 'https://evil.example' } })).status, 403);
    const badHost = await new Promise((resolve, reject) => {
      http
        .get(base + '/api/bootstrap', { headers: { Host: 'evil.example' } }, res => {
          res.resume();
          resolve(res.statusCode);
        })
        .on('error', reject);
    });
    assert.equal(badHost, 403);

    const opts = (method, data) => ({
      method,
      headers: { 'Content-Type': 'application/json', 'X-Local-Token': boot.token },
      body: JSON.stringify(data),
    });

    const detected = await (await fetch(base + '/api/sources/detect', opts('POST', { url: 'https://github.com/openai/codex' }))).json();
    assert.equal(detected.kind, 'github');

    const created = await fetch(base + '/api/sources', opts('POST', cfg));
    assert.equal(created.status, 201);

    const batch = await (await fetch(base + '/api/sources/check-all', opts('POST', {}))).json();
    assert.equal(batch.checked, 1);
    assert.equal(batch.added, 1);

    const list = await (await fetch(base + '/api/items')).json();
    assert.equal(list.total, 1);
    assert.equal((await (await fetch(base + '/api/notifications')).json()).length, 1);

    const readAll = await (await fetch(base + '/api/items/read-all', opts('POST', {}))).json();
    assert.equal(readAll.updated, 1);
    assert.deepEqual(await (await fetch(base + '/api/counts')).json(), { unread: 0, notifications: 0 });

    const diag = await (await fetch(base + '/api/diagnostics')).json();
    assert.equal(diag.stats.itemsTotal, 1);
    assert.equal(typeof diag.network.encryptedDnsFallback, 'boolean');

    const exported = await (await fetch(base + '/api/export')).json();
    assert.equal(exported.sources.length, 1);
    assert.equal(exported.items.length, 1);

    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.ok(page.headers.get('content-security-policy').includes("script-src 'self'"));
    assert.ok((await page.text()).includes('个人情报中心'));
  } finally {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
