import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP, BlockList } from 'node:net';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';

export class PublicError extends Error {
  constructor(message, status = 400, code = 'INVALID', retryMs = 0) {
    super(message);
    Object.assign(this, { status, code, retryMs });
  }
}

const denied = new BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  denied.addSubnet(ip, prefix);
}

// Conservative IPv6: only global unicast, excluding special-use/tunnel networks.
const denied6 = new BlockList();
for (const [ip, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
]) {
  denied6.addSubnet(ip, prefix, 'ipv6');
}

export function publicIP(ip) {
  const family = isIP(ip);
  if (family === 4) return !denied.check(ip, 'ipv4');
  return family === 6 && /^[23][\da-f]{3}:/i.test(ip) && !denied6.check(ip, 'ipv6');
}

export function validateURL(value, { preserveHash = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PublicError('请输入完整的公开 http(s) 网址。');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.port && !['80', '443'].includes(url.port))
  ) {
    throw new PublicError('仅允许无账号密码、标准端口的 HTTP / HTTPS 公开网址。');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    (!host.includes('.') && !isIP(host)) ||
    /(^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(host) ||
    (isIP(host) && !publicIP(host))
  ) {
    throw new PublicError('不允许访问本机、内网或保留地址。', 400, 'SSRF_BLOCKED');
  }
  if (url.href.length > 2048) {
    throw new PublicError('网址过长。');
  }
  if (!preserveHash) url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url;
}

// Preserves trailing slash for actual HTTP requests so sites do not waste a 301 round-trip.
export function preserveURL(value) {
  return validateURL(value).href;
}

// Strips trailing slash on non-root paths for canonical deduplication keys.
export function normalizeURL(value, { preserveHash = false } = {}) {
  const u = validateURL(value, { preserveHash });
  if (u.pathname !== '/') u.pathname = u.pathname.replace(/\/+$/, '');
  return u.href;
}

export function detectKind(value) {
  const u = validateURL(value);
  if (/(^|\.)(x\.com|twitter\.com|linkedin\.com|facebook\.com|instagram\.com)$/.test(u.hostname)) {
    return 'social';
  }
  if (/\.(rss|atom|xml)$|\/(feed|rss|atom)(\/|$)/i.test(u.pathname)) {
    return 'rss';
  }
  if (u.hostname === 'github.com' && /^\/[^/]+\/[^/]+/.test(u.pathname)) {
    return 'github';
  }
  return 'site';
}

export function githubURL(value) {
  const u = validateURL(value);
  const m = u.pathname.match(/^\/([\w.-]+)\/([\w.-]+)(?:\/releases(?:\.atom)?\/?)?\/?$/);
  if (u.hostname !== 'github.com' || !m) {
    throw new PublicError('GitHub 来源请填写 https://github.com/组织/项目 或其 releases 地址。');
  }
  return `https://github.com/${m[1]}/${m[2].replace(/\.git$/, '')}`;
}

let encryptedDnsFallback = false;
let githubToken = '';
const dnsCache = new Map();

export function configureNetwork(options = {}) {
  encryptedDnsFallback = options.encryptedDnsFallback === true;
  const rawToken =
    typeof options.githubToken === 'string' && options.githubToken.trim()
      ? options.githubToken.trim()
      : typeof process.env.GITHUB_TOKEN === 'string'
        ? process.env.GITHUB_TOKEN.trim()
        : '';
  githubToken = rawToken;
  dnsCache.clear();
}

export function getNetworkConfig() {
  return {
    encryptedDnsFallback,
    githubAuthConfigured: Boolean(githubToken),
  };
}

export function fakeDNSAddress(ip) {
  return /^198\.(18|19)\./.test(ip) || /^2001:2:/i.test(ip);
}

async function querySingleDoH(endpointUrl, pinnedIp, host, recordType, family, typeCode) {
  const reply = await safeFetch(
    endpointUrl + '?' + new URLSearchParams({ name: host, type: recordType }),
    {
      headers: { Accept: 'application/dns-json' },
      resolver: async () => [{ address: pinnedIp, family: 4 }],
      maxBytes: 65536,
      timeout: 5000,
      redirects: 0,
    },
  );
  let data;
  try {
    data = JSON.parse(reply.text);
  } catch {
    throw new PublicError('公开加密 DNS 返回无效数据。', 502, 'DNS');
  }
  const records = (Array.isArray(data.Answer) ? data.Answer : []).filter(a => a.type === typeCode);
  if (data.Status !== 0 || !records.length) {
    throw new PublicError('未查询到公网 DNS 记录。', 502, 'DNS');
  }
  if (records.some(a => !publicIP(a.data))) {
    throw new PublicError('公开加密 DNS 未返回可安全访问的公网地址。', 400, 'SSRF_BLOCKED');
  }
  const ttl = Math.min(300, Math.max(60, Math.min(...records.map(a => Number(a.TTL) || 60))));
  return {
    addresses: records.map(a => ({ address: a.data, family })),
    ttl,
  };
}

async function queryPublicDoH(host, recordType, family, typeCode) {
  // Race two pinned public DoH resolvers (Cloudflare 1.1.1.1 & AliDNS 223.5.5.5) with full TLS & publicIP checks.
  try {
    return await Promise.any([
      querySingleDoH('https://cloudflare-dns.com/dns-query', '1.1.1.1', host, recordType, family, typeCode),
      querySingleDoH('https://dns.alidns.com/resolve', '223.5.5.5', host, recordType, family, typeCode),
    ]);
  } catch (agg) {
    const errors = agg?.errors || [agg];
    const ssrf = errors.find(e => e?.code === 'SSRF_BLOCKED');
    if (ssrf) throw ssrf;
    return null;
  }
}

export async function resolvePublicDNS(host, options) {
  const addresses = await lookup(host, options);
  if (
    !encryptedDnsFallback ||
    isIP(host) ||
    !addresses.length ||
    !addresses.every(a => fakeDNSAddress(a.address))
  ) {
    return addresses;
  }
  const fakeV4 = addresses.find(a => a.family === 4 && fakeDNSAddress(a.address));
  const cached = dnsCache.get(host);
  if (cached && cached.until > Date.now()) {
    return fakeV4 ? [...cached.addresses, { ...fakeV4, verifiedFakeProxy: true }] : cached.addresses;
  }

  // Explicit user opt-in: verify via public DoH that the domain resolves strictly to public IPs.
  // Internal/LAN/private domains fail publicIP() verification and are always rejected.
  let found = await queryPublicDoH(host, 'A', 4, 1);
  if (!found || !found.addresses?.length) {
    found = await queryPublicDoH(host, 'AAAA', 6, 28);
  }
  if (!found || !found.addresses?.length) {
    throw new PublicError('公开加密 DNS 未返回可安全访问的公网地址。', 502, 'DNS');
  }
  if (dnsCache.size > 200) dnsCache.clear();
  dnsCache.set(host, {
    addresses: found.addresses,
    until: Date.now() + found.ttl * 1000,
  });
  // Attach the local Clash Fake-IP ONLY as a vetted route after DoH proved the domain is strictly public.
  return fakeV4 ? [...found.addresses, { ...fakeV4, verifiedFakeProxy: true }] : found.addresses;
}

function createDecompressor(encoding) {
  const normalized = String(encoding || '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized === 'identity') return null;
  if (normalized === 'gzip' || normalized === 'x-gzip') return createGunzip();
  if (normalized === 'deflate') return createInflate();
  if (normalized === 'br') return createBrotliDecompress();
  throw new PublicError(`暂不支持来源的压缩编码（${normalized}）。`, 502, 'ENCODING');
}

function formatLimitMB(bytes) {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

function singleRequest(url, selected, requestHeaders, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve(val);
    };

    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(
      url,
      {
        method: 'GET',
        agent: false,
        headers: requestHeaders,
        lookup: (_host, opts, cb) =>
          opts.all ? cb(null, [selected]) : cb(null, selected.address, selected.family),
      },
      res => {
        const noBodyStatus = res.statusCode === 204 || res.statusCode === 304 || [301, 302, 303, 307, 308].includes(res.statusCode);
        const encoding = noBodyStatus ? '' : res.headers['content-encoding'];
        let decompressor = null;
        try {
          decompressor = createDecompressor(encoding);
        } catch (err) {
          res.destroy();
          done(err);
          return;
        }

        const rawLimit = maxBytes;
        const contentLength = Number(res.headers['content-length'] || 0);
        if (contentLength > rawLimit) {
          res.destroy();
          done(new PublicError(`响应超过 ${formatLimitMB(maxBytes)}，已停止读取。`, 502, 'TOO_LARGE'));
          return;
        }

        let rawBytes = 0;
        let outputBytes = 0;
        const chunks = [];

        const abortTooLarge = () => {
          res.destroy();
          if (decompressor) decompressor.destroy();
          done(new PublicError(`响应超过 ${formatLimitMB(maxBytes)}，已停止读取。`, 502, 'TOO_LARGE'));
        };

        res.on('error', err =>
          done(err instanceof PublicError ? err : new PublicError('读取来源响应中断；请稍后重试。', 502, 'NETWORK')),
        );

        if (decompressor) {
          res.on('data', chunk => {
            rawBytes += chunk.length;
            if (rawBytes > rawLimit) abortTooLarge();
          });
          decompressor.on('data', chunk => {
            outputBytes += chunk.length;
            if (outputBytes > maxBytes) {
              abortTooLarge();
              return;
            }
            chunks.push(chunk);
          });
          decompressor.on('error', () => {
            res.destroy();
            done(new PublicError('来源压缩响应解压失败。', 502, 'ENCODING'));
          });
          decompressor.on('end', () => {
            done(null, {
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
              url: url.href,
            });
          });
          res.pipe(decompressor);
        } else {
          res.on('data', chunk => {
            outputBytes += chunk.length;
            if (outputBytes > maxBytes) {
              abortTooLarge();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            done(null, {
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
              url: url.href,
            });
          });
        }
      },
    );

    const deadline = setTimeout(() => {
      request.destroy(new PublicError('连接超时；已保留原有信息。', 502, 'TIMEOUT'));
    }, Math.max(1, timeoutMs));

    request.once('error', err => {
      if (err instanceof PublicError) {
        done(err);
        return;
      }
      const retriable = ['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(err.code);
      const wrapped = new PublicError('网络连接失败；请稍后重试或查看原网站。', 502, 'NETWORK');
      wrapped.retriable = retriable;
      done(wrapped);
    });
    request.end();
  });
}

export async function safeFetch(
  value,
  {
    headers = {},
    maxBytes = 8 * 1024 * 1024,
    timeout = 20000,
    redirects = 4,
    resolver = resolvePublicDNS,
    beforeRequest,
    robotsRequest = false,
  } = {},
) {
  let url = validateURL(value);
  let activeHeaders = { ...headers };
  let fetchStarted = Date.now();

  for (let step = 0; step <= redirects; step++) {
    if (beforeRequest) {
      await beforeRequest(url.href);
      // Do not penalize the target HTTP fetch timeout with robots.txt lookup latency.
      if (step === 0) fetchStarted = Date.now();
    }

    const remaining = timeout - (Date.now() - fetchStarted);
    if (remaining <= 0) throw new PublicError('连接超时；已保留原有信息。', 502, 'TIMEOUT');

    const host = url.hostname.replace(/^\[|\]$/g, '');
    let timer;
    let addresses;
    try {
      addresses = await Promise.race([
        resolver(host, { all: true, verbatim: true }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new PublicError('域名解析超时。', 502, 'TIMEOUT')), remaining);
        }),
      ]);
    } catch (e) {
      if (e instanceof PublicError) throw e;
      throw new PublicError('域名暂时无法解析。', 502, 'NETWORK');
    } finally {
      clearTimeout(timer);
    }

    const publicAddrs = addresses.filter(a => !a.verifiedFakeProxy);
    const fakeProxyAddr = encryptedDnsFallback
      ? addresses.find(a => a.verifiedFakeProxy && fakeDNSAddress(a.address))
      : null;
    if (!publicAddrs.length || publicAddrs.some(a => !publicIP(a.address))) {
      throw new PublicError('域名解析到内网或保留地址，已阻止请求。', 400, 'SSRF_BLOCKED');
    }

    const requestHeaders = {
      'User-Agent': 'PersonalIntelligence/1.0 (+local user-selected public sources)',
      Accept: 'application/atom+xml, application/rss+xml, application/json, text/html, text/plain;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br, identity',
      ...activeHeaders,
    };

    // Only attach optional GitHub API token to api.github.com over HTTPS.
    if (url.protocol === 'https:' && url.hostname === 'api.github.com') {
      requestHeaders['X-GitHub-Api-Version'] = '2022-11-28';
      if (githubToken && !requestHeaders.Authorization && !requestHeaders.authorization) {
        requestHeaders.Authorization = `Bearer ${githubToken}`;
      }
    }

    // When Clash Fake-IP is active and DoH already verified the domain is strictly public, try Clash Fake-IP
    // first so domain-based proxy rules apply cleanly, with DoH public IP as fallback (and vice versa).
    const candidates = fakeProxyAddr
      ? [fakeProxyAddr, publicAddrs[0]]
      : publicAddrs.length > 1
        ? publicAddrs.slice(0, 2)
        : [publicAddrs[0], publicAddrs[0]];

    let response;
    for (let i = 0; i < candidates.length; i++) {
      const budget = Math.max(1, timeout - (Date.now() - fetchStarted));
      try {
        response = await singleRequest(url, candidates[i], requestHeaders, maxBytes, budget);
        break;
      } catch (err) {
        const hasNext = i + 1 < candidates.length && timeout - (Date.now() - fetchStarted) > 2500;
        if ((err.retriable || err.code === 'TIMEOUT') && hasNext) {
          await new Promise(r => setTimeout(r, 300));
          continue;
        }
        throw err;
      }
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.headers.location || step === redirects) {
        throw new PublicError('重定向次数过多或目标缺失。', 502, 'REDIRECT');
      }
      const next = validateURL(new URL(response.headers.location, url).href);
      if (url.protocol === 'https:' && next.protocol !== 'https:') {
        throw new PublicError('已阻止 HTTPS 降级重定向。', 502, 'REDIRECT');
      }
      const sameOrigin = next.origin === url.origin;
      if (sameOrigin) {
        // Keep conditional cache headers on same-origin redirects; never carry auth across hosts.
        const kept = {};
        for (const [k, v] of Object.entries(activeHeaders)) {
          if (/^(if-none-match|if-modified-since|accept)$/i.test(k)) kept[k] = v;
        }
        activeHeaders = kept;
      } else {
        activeHeaders = {};
      }
      url = next;
      continue;
    }

    if (robotsRequest && response.status >= 400 && response.status < 500) return response;

    if (
      response.status === 429 ||
      (response.status === 403 && response.headers['x-ratelimit-remaining'] === '0')
    ) {
      const retry = response.headers['retry-after'];
      const ms = retry
        ? /^\d+$/.test(retry)
          ? Number(retry) * 1000
          : Date.parse(retry) - Date.now()
        : Number(response.headers['x-ratelimit-reset'] || 0) * 1000 - Date.now();
      const hint =
        url.hostname === 'api.github.com' && !githubToken
          ? 'GitHub 匿名接口限流（60次/小时）；可在 config.local.json 或环境变量配置 GITHUB_TOKEN 提升配额，已安排退避。'
          : '来源限流；已安排退避，不会重复密集请求。';
      throw new PublicError(hint, 429, 'RATE_LIMIT', Math.min(86400000, Math.max(60000, ms || 3600000)));
    }

    if ([401, 403].includes(response.status)) {
      throw new PublicError(
        '来源要求授权或拒绝自动访问；可在原网站关注或手动录入，不绕过限制。',
        502,
        'AUTH_REQUIRED',
      );
    }

    if (response.status !== 304 && (response.status < 200 || response.status >= 300)) {
      throw new PublicError(`来源返回 HTTP ${response.status}；不是“没有新信息”。`, 502, `HTTP_${response.status}`);
    }

    return response;
  }
}
