import { pathToFileURL } from 'node:url';
import { ErrorCodes, ZhihuError, safeError } from './errors.mjs';
import { composeSignals } from './fetcher.mjs';

export function formatItem(item, index) {
  const lines = [`${index + 1}. ${item.title}`, `来源：${item.author || item.source.name}`];
  if (item.publishedAt) lines.push(`发布时间：${item.publishedAt}`);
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
      date: item.publishedAt ?? '', publishedAt: item.publishedAt ?? '',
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

export function createOneBot(options) {
  const endpoint = onebotUrl(options.endpoint);
  const fetchImpl = options.transport ?? options.fetch ?? globalThis.fetch;
  const target = options.groupId ? 'group' : options.userId ? 'private' : null;
  if (!target || (options.groupId && options.userId)) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot groupId/userId 必须二选一');
  if (!/^\d{1,20}$/.test(String(target === 'group' ? options.groupId : options.userId))) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot 目标 ID 无效');
  if (options.tokenEnv && !options.token) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot token 凭证不可用');
  return async function sendText(text) {
    const { signal, dispose } = composeSignals(options.signal, options.timeoutMs ?? 15_000);
    let response;
    try {
      response = await fetchImpl(new URL(target === 'group' ? 'send_group_msg' : 'send_private_msg', endpoint.href.endsWith('/') ? endpoint : endpoint.href + '/'), {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
        body: JSON.stringify(target === 'group' ? { group_id: Number(options.groupId), message: text } : { user_id: Number(options.userId), message: text }),
      });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 请求失败或超时；不会自动重试未知发送结果', { cause: error });
    } finally { dispose(); }
    if (!response.ok) throw new ZhihuError(ErrorCodes.PUBLISH, `OneBot 未确认发送（HTTP ${response.status}）`);
    let data;
    try { data = await response.json(); } catch { throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 响应不是 JSON，无法确认发送'); }
    if (data?.status === 'failed' || (data?.retcode !== undefined && data.retcode !== 0)) throw new ZhihuError(ErrorCodes.PUBLISH, 'OneBot 返回发送失败');
    return { delivered: true, target, response: data };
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

/** Dry-run never calls this function; PDF delivery performs rendering and upload atomically. */
export async function deliver(items, config, options = {}) {
  const digest = buildDigest(items, { now: options.now });
  if (options.delivery === false) return { delivered: false, digest };
  if (config.delivery === 'text') {
    const send = options.publisher?.sendText ?? createOneBot({ ...config.onebot, signal: options.signal, token: options.token, transport: options.onebotFetch });
    const result = await send(digest.content);
    if (result?.delivered !== true) throw new ZhihuError(ErrorCodes.PUBLISH, 'text 投递未明确确认成功，未标记已读');
    return { ...result, digest };
  }
  if (options.publisher?.deliverDigest) {
    const result = await options.publisher.deliverDigest(digest, { mode: 'pdf', ...config.onebot, token: options.token, fontPath: config.pdf.fontPath, filename: config.pdf.filename, transport: options.onebotFetch });
    return validatePdfDelivery(result, digest);
  }
  const delivery = await loadDeliveryModule(config, options.env);
  const result = await delivery.deliverDigest(digest, {
    mode: 'pdf', ...config.onebot, token: options.token,
    timeoutMs: config.onebot.timeoutMs, fontPath: config.pdf.fontPath || undefined,
    filename: config.pdf.filename || undefined, transport: options.onebotFetch,
  });
  return validatePdfDelivery(result, digest);
}

function validatePdfDelivery(result, digest) {
  if (result?.delivered !== true) throw new ZhihuError(ErrorCodes.PUBLISH, 'PDF 投递未明确确认成功，未标记已读');
  return { ...result, digest };
}

export function safePublishError(error) { return safeError(error, '推送失败，内容未标记已读'); }
