import { ErrorCodes, ZhihuError, safeError } from './errors.mjs';
import { apiUrl } from './sources.mjs';
import { parsePayload } from './parser.mjs';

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
  const timeoutMs = Number.isFinite(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 15_000;
  const { signal, dispose } = composeSignals(options.signal, timeoutMs);
  try {
    const response = await fetchImpl(target.href, { signal, redirect: 'follow', headers: { accept: 'image/*', 'user-agent': 'dsh-zhihu-curator/0.1.0 (+https://github.com/dieWehmut/dsh-zhihu-curator)' } });
    if (options.signal?.aborted) throw cancelled();
    if (!response?.ok) { warn(`HTTP ${response?.status ?? 0}`); return null; }
    const contentType = response.headers?.get?.('content-type') ?? '';
    const mediaType = contentType.split(';')[0].trim().toLowerCase();
    if (!mediaType.startsWith('image/')) { warn(`content-type 不是 image/*（${contentType || '缺失'}）`); return null; }
    const buffer = await responseBuffer(response, MAX_IMAGE_BYTES);
    if (!imageExtension(buffer)) { warn('内容不是 PNG/JPEG/GIF/WebP 图片'); return null; }
    return buffer;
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
