import { pathToFileURL } from 'node:url';
import { ErrorCodes, ZhihuError, safeError } from './errors.mjs';
import { composeSignals, downloadCover, imageExtension } from './fetcher.mjs';
import { resolveCover } from './parser.mjs';

/** Same placeholder as dsh-digest-delivery's UNKNOWN_PUBLISHED_AT; the shared package owns that constant. */
const UNKNOWN_PUBLISHED_AT = '未知';

/** Mirror of the shared package's displayPublishedAt: absent, blank or non-string values render as 未知, never as a guessed time. */
function displayPublishedAt(value) {
  if (value === undefined || value === null) return UNKNOWN_PUBLISHED_AT;
  const text = value instanceof Date ? value.toISOString() : value;
  return typeof text === 'string' && text.trim() ? text : UNKNOWN_PUBLISHED_AT;
}

export function formatItem(item, index) {
  const lines = [`${index + 1}. ${item.title}`, `来源：${item.author || item.source.name}`];
  lines.push(`发布时间：${displayPublishedAt(item.publishedAt)}`);
  if (item.summary) lines.push(`摘要：${item.summary}`);
  lines.push(item.url);
  return lines.join('\n');
}

export function buildDigest(items, { now = new Date(), title } = {}) {
  const date = now.toISOString().slice(0, 10);
  return {
    title: title ?? `知乎精选 ${date}`,
    source: '知乎公开内容', generatedAt: now.toISOString(),
    // Keep flat fields for plain text and older delivery consumers.
    author: '知乎公开内容', date: now.toISOString(),
    summary: `共 ${items.length} 条，来自 ${new Set(items.map((item) => item.source.key)).size} 个来源。`,
    content: items.map(formatItem).join('\n\n'),
    url: items[0]?.url ?? 'https://www.zhihu.com',
    items: items.map((item, index) => ({
      title: item.title, author: item.author || item.source.name,
      // An unknown time stays absent in publishedAt so dsh-digest-delivery renders 未知; the flat date carries the rendered text.
      date: displayPublishedAt(item.publishedAt), publishedAt: item.publishedAt ?? undefined,
      summary: item.summary || item.excerpt,
      body: item.content || item.excerpt, content: item.content || item.excerpt, url: item.url,
      source: item.source.name, text: formatItem(item, index),
    })),
  };
}

export function onebotUrl(value) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot endpoint 不是有效 URL'); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(endpoint.hostname)) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot 只支持回环 HTTP 地址');
  endpoint.username = ''; endpoint.password = ''; endpoint.search = ''; endpoint.hash = '';
  return endpoint;
}

/** Resolve the single OneBot recipient; empty values are omitted so dsh-digest-delivery never receives ''. */
function onebotTarget({ groupId, userId }) {
  const group = groupId ? String(groupId) : undefined;
  const privateId = userId ? String(userId) : undefined;
  if ((group === undefined) === (privateId === undefined)) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot groupId/userId 必须二选一：投递前必须配置 groupId 或 userId');
  const id = group ?? privateId;
  if (!/^\d{1,20}$/.test(id)) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot 目标 ID 无效');
  return group === undefined
    ? { action: 'send_private_msg', target: 'private', key: 'userId', id, params: { user_id: Number(id) } }
    : { action: 'send_group_msg', target: 'group', key: 'groupId', id, params: { group_id: Number(id) } };
}

export function createOneBot(options) {
  const endpoint = onebotUrl(options.endpoint);
  const fetchImpl = options.transport ?? options.fetch ?? globalThis.fetch;
  const { action, target, key, id, params } = onebotTarget(options);
  if (options.tokenEnv && !options.token) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot token 凭证不可用');
  return async function sendText(text) {
    const { signal, dispose } = composeSignals(options.signal, options.timeoutMs ?? 15_000);
    let response;
    try {
      response = await fetchImpl(new URL(action, endpoint.href.endsWith('/') ? endpoint : endpoint.href + '/'), {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
        body: JSON.stringify({ ...params, message: text }),
      });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 请求失败或超时；不会自动重试未知发送结果', { cause: error });
    } finally { dispose(); }
    if (!response.ok) throw new ZhihuError(ErrorCodes.PUBLISH, `OneBot 未确认发送（HTTP ${response.status}）`);
    let data;
    try { data = await response.json(); } catch { throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 响应不是 JSON，无法确认发送'); }
    // Same contract as dsh-digest-delivery parseResponse: only a synchronous, non-null result is confirmed.
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 响应不是 JSON 对象，无法确认发送');
    if (!Object.hasOwn(data, 'retcode') || !Number.isSafeInteger(data.retcode)) throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 响应缺少整数 retcode，无法确认发送');
    if (data.retcode !== 0 || (Object.hasOwn(data, 'status') && !['ok', 'async'].includes(data.status))) throw new ZhihuError(ErrorCodes.PUBLISH, `OneBot 返回发送失败（retcode ${data.retcode}）`);
    if (data.status === 'async') throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 异步受理，发送结果未确认，未标记已读');
    if (!Object.hasOwn(data, 'data') || data.data === null || data.data === undefined) throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 未返回消息结果，发送结果未确认，未标记已读');
    return { ok: true, mode: 'text', action, target, [key]: id, retcode: data.retcode, data: data.data, attempts: 1, confirmation: 'confirmed' };
  };
}

export async function loadDeliveryModule(config, env = process.env) {
  const specifier = config.pdf.module || env.DSH_DIGEST_DELIVERY_MODULE || 'dsh-digest-delivery';
  let url;
  try { url = new URL(specifier); } catch { url = null; }
  if (url && url.protocol !== 'file:') throw new ZhihuError(ErrorCodes.CONFIG, 'DSH_DIGEST_DELIVERY_MODULE 必须为 file:/// 绝对模块 URL');
  const resolved = url ? url.href : specifier.startsWith('/') ? pathToFileURL(specifier).href : specifier;
  let module;
  try { module = await import(resolved); }
  catch (error) { throw new ZhihuError(ErrorCodes.PUBLISH, '无法加载 dsh-digest-delivery；请安装或通过 pdf.module/DSH_DIGEST_DELIVERY_MODULE 指定 file:/// 模块', { cause: error }); }
  if (typeof module.deliverDigest !== 'function') throw new ZhihuError(ErrorCodes.PUBLISH, 'dsh-digest-delivery 未导出 deliverDigest');
  return module;
}

/** Options for dsh-digest-delivery: exactly one recipient and no empty token, so it never fails before its first request. */
function pdfOptions(config, options) {
  const { key, id } = onebotTarget(config.onebot);
  return {
    mode: 'pdf', endpoint: onebotUrl(config.onebot.endpoint).href, [key]: id,
    token: options.token || undefined, timeoutMs: config.onebot.timeoutMs,
    fontPath: config.pdf?.fontPath || undefined, filename: config.pdf?.filename || undefined,
    // dsh-digest-delivery calls transport(request, init); the injected onebotFetch keeps the fetch signature (url, init).
    transport: typeof options.onebotFetch === 'function' ? (request, init) => options.onebotFetch(request.url, init) : undefined,
  };
}

/** Only dsh-digest-delivery's own contract (ok + confirmation) counts as sent; `delivered` is derived for callers. */
function confirmDelivery(kind, result, digest) {
  if (result?.ok !== true || result?.confirmation !== 'confirmed') throw new ZhihuError(ErrorCodes.PUBLISH, `${kind} 投递未明确确认成功，未标记已读`);
  return { ...result, delivered: true, digest };
}

/** Options for image delivery: the same recipient/endpoint/token/transport as PDF, plus one cover image. */
function imageOptions(config, options, digest, image, extension) {
  const { key, id } = onebotTarget(config.onebot);
  return {
    mode: 'image', endpoint: onebotUrl(config.onebot.endpoint).href, [key]: id,
    token: options.token || undefined, timeoutMs: config.onebot.timeoutMs,
    transport: typeof options.onebotFetch === 'function' ? (request, init) => options.onebotFetch(request.url, init) : undefined,
    image, imageFilename: `digest-cover.${extension}`,
    imageText: config.imageWithText ? digest.content : undefined,
    imageTextMode: config.imageTextAttached ? 'attached' : 'separate',
  };
}

/** Plain text delivery; also the fallback when image mode has no usable cover. */
async function deliverText(digest, config, options) {
  const send = options.publisher?.sendText ?? createOneBot({ ...config.onebot, signal: options.signal, token: options.token, transport: options.onebotFetch });
  return confirmDelivery('text', await send(digest.content), digest);
}

/** First item that exposes a usable http(s) cover wins; cover first, at most one image. */
function firstCover(items) {
  for (const item of items) {
    const url = resolveCover(item);
    if (url) return url;
  }
  return null;
}

/** Dry-run never calls this function; PDF delivery performs rendering and upload atomically. */
export async function deliver(items, config, options = {}) {
  const digest = buildDigest(items, { now: options.now });
  if (options.delivery === false) return { delivered: false, digest };
  if (config.delivery === 'text') return deliverText(digest, config, options);
  if (config.delivery === 'image') {
    // Reject a misconfigured recipient before any cover download, module import or text fallback.
    onebotTarget(config.onebot);
    // A missing or unusable cover never fails the run: it falls back to text delivery and says why.
    const cover = firstCover(items);
    const image = cover
      ? await downloadCover(cover, config, { signal: options.signal, fetch: options.fetch, logger: options.logger })
      : null;
    if (!image) {
      options.logger?.warn?.(cover
        ? '[zhihu] 未取得可用封面图片（封面下载失败），本轮退回 text 投递'
        : '[zhihu] 未取得可用封面图片（条目没有封面），本轮退回 text 投递');
      return deliverText(digest, config, options);
    }
    // Validate the recipient before any module import or injected publisher call.
    const deliveryOptions = imageOptions(config, options, digest, image, imageExtension(image));
    if (options.publisher?.deliverDigest) {
      return confirmDelivery('image', await options.publisher.deliverDigest(digest, deliveryOptions), digest);
    }
    const delivery = await loadDeliveryModule(config, options.env);
    return confirmDelivery('image', await delivery.deliverDigest(digest, deliveryOptions), digest);
  }
  // Validate the recipient before any module import or injected publisher call.
  const deliveryOptions = pdfOptions(config, options);
  if (options.publisher?.deliverDigest) {
    return confirmDelivery('PDF', await options.publisher.deliverDigest(digest, deliveryOptions), digest);
  }
  const delivery = await loadDeliveryModule(config, options.env);
  return confirmDelivery('PDF', await delivery.deliverDigest(digest, deliveryOptions), digest);
}

export function safePublishError(error) { return safeError(error, '推送失败，内容未标记已读'); }
