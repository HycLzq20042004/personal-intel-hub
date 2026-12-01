import { safeFetch, PublicError } from './network.mjs';

const cache = new Map();

// Linear-time wildcard matcher for RFC 9309 robots.txt patterns (* and trailing $); immune to ReDoS.
function matchRobotsPattern(rawPattern, target) {
  if (!rawPattern) return false;
  const anchored = rawPattern.endsWith('$');
  const body = anchored ? rawPattern.slice(0, -1) : rawPattern + '*';
  const p = body.replace(/\*+/g, '*');
  let pi = 0;
  let ti = 0;
  let star = -1;
  let match = 0;
  while (ti < target.length) {
    if (pi < p.length && p[pi] === target[ti]) {
      pi++;
      ti++;
    } else if (pi < p.length && p[pi] === '*') {
      star = pi++;
      match = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++match;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

export function robotsAllows(text, url) {
  const groups = [];
  let agents = [];
  let rules = [];
  let hasRules = false;
  const finish = () => {
    if (agents.length) groups.push({ agents, rules });
    agents = [];
    rules = [];
    hasRules = false;
  };

  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    if (key === 'user-agent') {
      if (hasRules) finish();
      const agent = value.toLowerCase();
      if (agent) agents.push(agent);
    } else if ((key === 'allow' || key === 'disallow') && agents.length) {
      hasRules = true;
      if (value) rules.push({ allow: key === 'allow', pattern: value });
    }
  }
  finish();

  // RFC 9309: match exact product token (ignoring optional /version), never substring-match.
  const specific = groups.filter(g =>
    g.agents.some(a => {
      if (a === '*') return false;
      const product = a.split('/')[0].trim();
      return product === 'personalintelligence';
    }),
  );
  const selected = specific.length ? specific : groups.filter(g => g.agents.includes('*'));
  const parsed = new URL(url);
  const target = parsed.pathname + parsed.search;

  let longest = -1;
  let allowed = true;
  for (const rule of selected.flatMap(g => g.rules)) {
    const matchLen = rule.pattern.endsWith('$') ? rule.pattern.length - 1 : rule.pattern.length;
    if (
      matchRobotsPattern(rule.pattern, target) &&
      (matchLen > longest || (matchLen === longest && rule.allow))
    ) {
      longest = matchLen;
      allowed = rule.allow;
    }
  }
  return allowed;
}

export function clearRobotsCache() {
  cache.clear();
}

export async function checkRobots(url, fetcher = safeFetch) {
  const origin = new URL(url).origin;
  const old = cache.get(origin);
  let text = old && old.until > Date.now() ? old.text : null;
  if (text === null) {
    const response = await fetcher(origin + '/robots.txt', {
      maxBytes: 256 * 1024, timeout: 10000, robotsRequest: true,
    });
    if (response.status >= 400 && response.status < 500) {
      text = '';
    } else if (response.status < 200 || response.status >= 300) {
      throw new PublicError(`robots.txt 返回 HTTP ${response.status}，暂缓访问。`, 502, 'ROBOTS_UNAVAILABLE');
    } else if (/text\/html|application\/xhtml/i.test(response.headers['content-type'] || '') ||
        /^\s*(?:<!--[^]*?-->\s*)*<(?:!doctype\s+html|html|head|body)\b/i.test(response.text)) {
      throw new PublicError('robots.txt 返回 HTTP 200 HTML（疑似 WAF 或兜底页），无法读取标准 text/plain 规则。请在浏览器人工确认，或切换为手动维护源。', 502, 'ROBOTS_HTML');
    } else {
      text = response.text;
    }
    if (cache.size > 200) cache.clear();
    cache.set(origin, { text, until: Date.now() + 3600000 });
  }
  if (!robotsAllows(text, url)) {
    throw new PublicError(
      '该来源 robots.txt 不允许此路径自动访问；请使用官方接口或手动录入。',
      502,
      'UNSUPPORTED',
    );
  }
}
