import { ErrorCodes, ZhihuError, safeError } from './errors.mjs';
import { apiUrl } from './sources.mjs';
import { parsePayload } from './parser.mjs';
import net from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

export const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); }, { once: true });
});

export function composeSignals(parent, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ZhihuError(ErrorCodes.FETCH, '请求超时')), timeoutMs);
  const abort = () => controller.abort(parent.reason ?? new ZhihuError(ErrorCodes.ABORTED, '请求已取消'));
  parent?.addEventListener('abort', abort, { once: true });
  if (parent?.aborted) abort();
  return { signal: controller.signal, dispose() { clearTimeout(timer); parent?.removeEventListener('abort', abort); } };
}

/** Read a response body as a Buffer, aborting as soon as it exceeds maxBytes. */
async function responseBuffer(response, maxBytes) {
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > maxBytes) throw new ZhihuError(ErrorCodes.FETCH, '响应超过大小限制');
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new ZhihuError(ErrorCodes.FETCH, '响应超过大小限制');
    return buffer;
  }
  const reader = response.body.getReader(); const chunks = []; let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); throw new ZhihuError(ErrorCodes.FETCH, '响应超过大小限制'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

const responseBytes = async (response, maxBytes) => (await responseBuffer(response, maxBytes)).toString('utf8');

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;


/** Cover downloads must never reach loopback, private, link-local (cloud metadata), CGNAT, multicast or reserved addresses. */
const DENY_IPV4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const COVER_PROTOCOLS = new Set(['http:', 'https:']);
/**
 * Hostnames that always denote a local or cloud-metadata endpoint. They are refused even when an injected
 * transport owns name resolution (lookup is null) and the DNS pre-check cannot run.
 */
const DENIED_HOSTNAMES = new Set(['localhost', 'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal']);
const DENIED_HOST_SUFFIXES = ['.localhost', '.internal', '.local', '.home.arpa'];
export const MAX_COVER_REDIRECTS = 3;

const ipv4ToInt = (ip) => ip.split('.').reduce((acc, part) => (acc * 256 + Number(part)) >>> 0, 0);
const ipv4Mask = (bits) => (bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0);

/** Matched CIDR for a blocked IPv4 literal, otherwise null. */
function blockedIPv4(ip) {
  const value = ipv4ToInt(ip);
  for (const [base, bits] of DENY_IPV4) {
    const mask = ipv4Mask(bits);
    if (((value & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0)) return base + '/' + bits;
  }
  return null;
}

/** Expand any IPv6 literal (::-compression and embedded dotted quad included) to its 8 groups. */
function ipv6Groups(address) {
  let text = address; let tail = [];
  const embedded = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (embedded) {
    const quad = embedded[1].split('.').map(Number);
    if (quad.length !== 4 || quad.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    tail = [(quad[0] << 8) | quad[1], (quad[2] << 8) | quad[3]];
    text = text.slice(0, -embedded[1].length);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':').filter(Boolean).map((group) => (/^[0-9a-fA-F]{1,4}$/.test(group) ? parseInt(group, 16) : NaN)));
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  if (left.concat(right).some((group) => Number.isNaN(group))) return null;
  const known = left.length + right.length + tail.length;
  if (halves.length === 2) return known > 8 ? null : left.concat(new Array(8 - known).fill(0), right, tail);
  return known === 8 ? left.concat(tail) : null;
}

/** Matched range for a blocked IPv4/IPv6 literal; null for public addresses and for non-IP hostnames. */
export function blockedAddress(address) {
  const version = net.isIP(address);
  if (version === 4) return blockedIPv4(address);
  if (version !== 6) return null;
  const groups = ipv6Groups(address);
  if (!groups) return 'IPv6 无法解析';
  const quad = (high, low) => [high >> 8, high & 255, low >> 8, low & 255].join('.');
  if (groups.every((group) => group === 0)) return '::/128';
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return '::1/128';
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    const hit = blockedIPv4(quad(groups[6], groups[7]));
    return hit ? '64:ff9b::/96 -> ' + hit : '64:ff9b::/96';
  }
  if (groups[0] === 0x2002) {
    const hit = blockedIPv4(quad(groups[1], groups[2]));
    return hit ? '2002::/16 -> ' + hit : '2002::/16';
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return 'fc00::/7';
  if ((groups[0] & 0xffc0) === 0xfe80) return 'fe80::/10';
  if ((groups[0] & 0xffc0) === 0xfec0) return 'fec0::/10';
  if ((groups[0] & 0xff00) === 0xff00) return 'ff00::/8';
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return '2001:db8::/32';
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return '100::/64';
  // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (IPv4-compatible) carry a v4 address in the last 32 bits.
  const embedded = quad(groups[6], groups[7]);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const hit = blockedIPv4(embedded);
    return hit ? '::ffff:0:0/96 -> ' + hit : null;
  }
  if (groups.slice(0, 6).every((group) => group === 0)) {
    const hit = blockedIPv4(embedded);
    return hit ? '::/96 -> ' + hit : null;
  }
  return null;
}

/** Await a promise while honouring an abort signal; dns.lookup has no signal option. */
function withSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * Why this cover URL must not be fetched, or null when it is safe. IP literals are rejected before any DNS
 * work; hostnames are resolved once and every returned record must be public, so a single private answer
 * blocks the download.
 */
async function coverUrlVerdict(url, options) {
  const lookup = options.lookup; const signal = options.signal;
  if (!COVER_PROTOCOLS.has(url.protocol)) return '封面地址协议不受支持（' + url.protocol + '）';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return '封面地址缺少主机名';
  const literal = blockedAddress(host);
  if (literal) return '封面地址指向内网或保留地址（' + host + ' ∈ ' + literal + '）';
  const name = host.toLowerCase().replace(/\.$/, '');
  if (DENIED_HOSTNAMES.has(name) || DENIED_HOST_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    return '封面地址主机名指向内网或保留地址（' + host + '）';
  }
  if (!lookup) return null;
  let records;
  try { records = await withSignal(lookup(host, { all: true, verbatim: true }), signal); }
  catch (error) {
    // An aborted run or an expired deadline must not be reported as a DNS failure.
    if (signal?.aborted) throw signal.reason ?? error;
    return '封面地址域名无法解析（' + (error?.code ?? 'DNS') + '）';
  }
  for (const record of Array.isArray(records) ? records : [records]) {
    const hit = blockedAddress(record?.address ?? '');
    if (hit) return '封面地址解析到内网或保留地址（' + host + ' → ' + record.address + ' ∈ ' + hit + '）';
  }
  return null;
}

/** Detect PNG / JPEG / GIF / WebP from the leading magic bytes; returns the extension or null. */
export function imageExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/**
 * Download a cover image for image delivery. Only http/https URLs are fetched; the response must be
 * image/* with PNG/JPEG/GIF/WebP magic bytes and at most MAX_IMAGE_BYTES. Never throws for recoverable
 * failures: returns null and logs the reason so the caller can fall back to text delivery.
 */
export async function downloadCover(url, config, options = {}) {
  const warn = (reason) => options.logger?.warn?.(`[zhihu] 封面图片下载失败：${reason}`);
  // A cancelled run must not silently fall back to text delivery.
  const cancelled = () => options.signal?.aborted ? (options.signal.reason ?? new ZhihuError(ErrorCodes.ABORTED, '请求已取消')) : null;
  const abortReason = cancelled();
  if (abortReason) throw abortReason;
  let target;
  try { target = new URL(url); } catch { warn('封面地址不是有效 URL'); return null; }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') { warn(`封面地址协议不受支持（${target.protocol}）`); return null; }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') { warn('运行环境缺少 fetch，可注入离线 fetch'); return null; }

  // An injected fetch (offline tests, custom transport) owns name resolution; global fetch gets a DNS pre-check.
  const lookup = options.lookup ?? (options.fetch ? null : dnsLookup);
  const timeoutMs = Number.isFinite(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 15_000;
  const { signal, dispose } = composeSignals(options.signal, timeoutMs);
  try {
    // Every hop is validated again: a redirect may not leave the public internet.
    let current = target;
    for (let hop = 0; hop <= MAX_COVER_REDIRECTS; hop += 1) {
      const verdict = await coverUrlVerdict(current, { lookup, signal });
      if (verdict) { warn(verdict); return null; }
      const response = await fetchImpl(current.href, { signal, redirect: 'manual', headers: { accept: 'image/*', 'user-agent': 'dsh-zhihu-curator/0.1.0 (+https://github.com/dieWehmut/dsh-zhihu-curator)' } });
      if (options.signal?.aborted) throw cancelled();
      const status = response?.status ?? 0;
      if (status >= 300 && status < 400) {
        const location = response.headers?.get?.('location');
        if (!location) { warn('HTTP ' + status + ' 重定向缺少 location'); return null; }
        let next;
        try { next = new URL(location, current); } catch { warn('重定向地址不是有效 URL'); return null; }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') { warn('重定向地址协议不受支持（' + next.protocol + '）'); return null; }
        try { await response.body?.cancel?.(); } catch { /* the hop is abandoned either way */ }
        current = next;
        continue;
      }
      if (!response?.ok) { warn('HTTP ' + status); return null; }
      const contentType = response.headers?.get?.('content-type') ?? '';
      const mediaType = contentType.split(';')[0].trim().toLowerCase();
      if (!mediaType.startsWith('image/')) { warn('content-type 不是 image/*（' + (contentType || '缺失') + '）'); return null; }
      const buffer = await responseBuffer(response, MAX_IMAGE_BYTES);
      if (!imageExtension(buffer)) { warn('内容不是 PNG/JPEG/GIF/WebP 图片'); return null; }
      return buffer;
    }
    warn('重定向次数超过上限（' + MAX_COVER_REDIRECTS + '）');
    return null;
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    warn(safeError(error, '请求失败'));
    return null;
  } finally { dispose(); }
}

/** Does not persist the returned credential; the caller passes it only in request headers. */
export async function resolveCookie(config, { env = process.env, readFile, credentialReader } = {}) {
  if (config.cookieEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.cookieEnv)) throw new ZhihuError(ErrorCodes.CONFIG, 'cookieEnv 不是合法环境变量名');
    const value = env[config.cookieEnv];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (config.cookieRef) {
    let value;
    if (credentialReader) value = await credentialReader(config.cookieRef);
    else if (config.cookieRef.startsWith('file:') && readFile) value = await readFile(new URL(config.cookieRef), 'utf8');
    else if (readFile) value = await readFile(config.cookieRef, 'utf8');
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export async function fetchSource(source, config, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ZhihuError(ErrorCodes.FETCH, '运行环境缺少 fetch，可注入离线 fetch');
  const cookie = options.cookie !== undefined ? options.cookie : await resolveCookie(config, options);
  let lastError;
  for (let attempt = 0; attempt <= config.retries; attempt++) {
    options.signal?.throwIfAborted();
    if (attempt) await delay(config.retryDelayMs * (2 ** (attempt - 1)), options.signal);
    const { signal, dispose } = composeSignals(options.signal, config.timeoutMs);
    try {
      const response = await fetchImpl(apiUrl(source), { signal, redirect: 'follow', headers: { accept: 'application/json, text/html;q=0.9', 'user-agent': 'dsh-zhihu-curator/0.1.0 (+https://github.com/dieWehmut/dsh-zhihu-curator)', ...(cookie ? { cookie } : {}) } });
      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) throw new ZhihuError(ErrorCodes.FETCH, `知乎接口暂时不可用（HTTP ${response.status}）`);
        if ([401, 403].includes(response.status)) throw new ZhihuError(ErrorCodes.FETCH, `知乎公开接口拒绝访问（HTTP ${response.status}）`);
        const html = await responseBytes(response, config.maxBytes);
        const items = parsePayload(html, source, response.headers?.get?.('content-type') ?? '');
        return { source, items, attempts: attempt + 1, fallback: 'html' };
      }
      const body = await responseBytes(response, config.maxBytes);
      return { source, items: parsePayload(body, source, response.headers?.get?.('content-type') ?? ''), attempts: attempt + 1, fallback: false };
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      lastError = error;
    } finally { dispose(); }
  }
  throw new ZhihuError(lastError?.code ?? ErrorCodes.FETCH, safeError(lastError, '知乎抓取失败'), { cause: lastError });
}

export async function fetchAll(sources, config, options = {}) {
  const items = []; const failures = []; const successful = [];
  const jobs = sources.map(async (source) => {
    try {
      const result = await fetchSource(source, config, options);
      return { result, source };
    } catch (error) {
      options.onError?.(source, error);
      return { failure: { source: source.key, message: safeError(error, '抓取失败') }, source };
    }
  });
  for (const job of jobs) {
    const result = await job;
    if (result.result) { items.push(...result.result.items); successful.push(result.source); }
    if (result.failure) failures.push(result.failure);
  }
  return { items, failures, sources: successful };
}
