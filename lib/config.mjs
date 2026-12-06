import { homedir } from 'node:os';
import { resolve } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { ErrorCodes, ZhihuError } from './errors.mjs';
import { normalizeSources } from './sources.mjs';

const dataDir = resolve(homedir(), '.local/share/dsh-zhihu-curator');
const MAX_TIMER_MS = 2_147_483_647;
export const defaultConfig = Object.freeze({
  sources: Object.freeze([]), interval: 3_600_000, enabled: false, expose: false,
  delivery: 'text', imageWithText: false, imageTextAttached: false,
  dryRun: false, statePath: resolve(dataDir, 'state.json'),
  timeoutMs: 15_000, retries: 1, retryDelayMs: 500, maxBytes: 4_000_000,
  cookieRef: '', cookieEnv: '', maxSent: 10_000,
  summary: Object.freeze({ provider: 'off', required: false, maxChars: 240, baseUrl: '', apiKeyEnv: '', model: '', timeoutMs: 30_000 }),
  onebot: Object.freeze({ endpoint: 'http://127.0.0.1:3000', tokenEnv: '', groupId: '', userId: '', timeoutMs: 15_000 }),
  pdf: Object.freeze({ fontPath: '', filename: '', module: '' }),
});

const boolean = (value, fallback, name) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new ZhihuError(ErrorCodes.CONFIG, `${name} 必须为布尔值`);
  return value;
};
const integer = (value, fallback, name, min = 1, max = Number.MAX_SAFE_INTEGER) => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new ZhihuError(ErrorCodes.CONFIG, `${name} 必须为 ${min}–${max} 的整数`);
  return value;
};
const text = (value, fallback, name) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new ZhihuError(ErrorCodes.CONFIG, `${name} 必须为字符串`);
  return value.trim();
};

export function resolveConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ZhihuError(ErrorCodes.CONFIG, '配置必须是对象');
  if (raw.intervalMs !== undefined && raw.interval !== undefined) throw new ZhihuError(ErrorCodes.CONFIG, 'interval 与 intervalMs 只能设置一个');
  const onebot = raw.onebot ?? {};
  const summary = raw.summary ?? {};
  const pdf = raw.pdf ?? {};
  for (const [obj, name] of [[onebot, 'onebot'], [summary, 'summary'], [pdf, 'pdf']]) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ZhihuError(ErrorCodes.CONFIG, `${name} 必须是对象`);
  }
  const delivery = raw.delivery ?? raw.deliveryMode ?? defaultConfig.delivery;
  if (!['text', 'pdf', 'image'].includes(delivery)) throw new ZhihuError(ErrorCodes.CONFIG, 'delivery 必须为 text、pdf 或 image');
  if (raw.cookie !== undefined || onebot.token !== undefined || summary.apiKey !== undefined) throw new ZhihuError(ErrorCodes.CONFIG, '密钥不得直接写入配置，请使用 cookieRef/cookieEnv/tokenEnv/apiKeyEnv');
  const groupId = text(onebot.groupId, '', 'onebot.groupId');
  const userId = text(onebot.userId, '', 'onebot.userId');
  if (groupId && userId) throw new ZhihuError(ErrorCodes.CONFIG, '群聊 groupId 与私聊 userId 只能选择一个');
  for (const [value, name] of [[groupId, 'groupId'], [userId, 'userId']]) if (value && !/^\d+$/.test(value)) throw new ZhihuError(ErrorCodes.CONFIG, `${name} 必须为 QQ 数字 ID`);
  const provider = text(summary.provider, 'off', 'summary.provider');
  if (!['off', 'http'].includes(provider)) throw new ZhihuError(ErrorCodes.CONFIG, 'summary.provider 必须为 off 或 http；callback 通过代码注入');
  const endpoint = text(onebot.endpoint, defaultConfig.onebot.endpoint, 'onebot.endpoint');
  let endpointUrl;
  try { endpointUrl = new URL(endpoint); } catch { throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot endpoint 必须为 URL'); }
  if (endpointUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpointUrl.hostname) || endpointUrl.username || endpointUrl.password || endpointUrl.search || endpointUrl.hash || !endpointUrl.pathname.endsWith('/')) {
    throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot endpoint 仅支持以 / 结尾、无查询或凭据的回环 HTTP URL');
  }
  const statePath = resolve(text(raw.statePath, defaultConfig.statePath, 'statePath'));
  const module = text(pdf.module, '', 'pdf.module');
  if (module && !module.startsWith('file://') && module !== 'dsh-digest-delivery') throw new ZhihuError(ErrorCodes.CONFIG, 'pdf.module 必须为 file:// URL 或 dsh-digest-delivery');
  if (raw.sources?.some((source) => source && typeof source === 'object' && ('cookie' in source || 'headers' in source || 'token' in source))) throw new ZhihuError(ErrorCodes.CONFIG, '来源不得包含 cookie、headers 或 token；仅支持 cookieRef/cookieEnv');
  const config = {
    sources: normalizeSources(raw.sources ?? []),
    interval: integer(raw.interval ?? raw.intervalMs, defaultConfig.interval, 'interval', 1000, MAX_TIMER_MS),
    enabled: boolean(raw.enabled, false, 'enabled'), expose: boolean(raw.expose, false, 'expose'),
    dryRun: boolean(raw.dryRun, false, 'dryRun'), delivery, statePath,
    // image 模式：默认只发图片一条；imageWithText 追加摘要文本，imageTextAttached 决定文字与图片同一条消息。
    imageWithText: boolean(raw.imageWithText, false, 'imageWithText'),
    imageTextAttached: boolean(raw.imageTextAttached, false, 'imageTextAttached'),
    timeoutMs: integer(raw.timeoutMs, defaultConfig.timeoutMs, 'timeoutMs', 1, 300_000),
    retries: integer(raw.retries, 1, 'retries', 0, 5),
    retryDelayMs: integer(raw.retryDelayMs, 500, 'retryDelayMs', 0, 60_000),
    maxBytes: integer(raw.maxBytes, defaultConfig.maxBytes, 'maxBytes', 1024, 20_000_000),
    cookieRef: text(raw.cookieRef, '', 'cookieRef'), cookieEnv: text(raw.cookieEnv, '', 'cookieEnv'),
    maxSent: integer(raw.maxSent, defaultConfig.maxSent, 'maxSent', 100, 100_000),
    // Omit empty recipients: spreading config.onebot into dsh-digest-delivery must never pass groupId/userId as ''.
    onebot: { endpoint, tokenEnv: text(onebot.tokenEnv, '', 'onebot.tokenEnv'), timeoutMs: integer(onebot.timeoutMs, 15_000, 'onebot.timeoutMs', 1, 300_000), ...(groupId ? { groupId } : {}), ...(userId ? { userId } : {}) },
    summary: { provider, required: boolean(summary.required, false, 'summary.required'), maxChars: integer(summary.maxChars, 240, 'summary.maxChars', 20, 4000), baseUrl: text(summary.baseUrl, '', 'summary.baseUrl'), apiKeyEnv: text(summary.apiKeyEnv, '', 'summary.apiKeyEnv'), model: text(summary.model, '', 'summary.model'), timeoutMs: integer(summary.timeoutMs, 30_000, 'summary.timeoutMs', 1, 300_000) },
    pdf: { fontPath: text(pdf.fontPath, '', 'pdf.fontPath'), filename: text(pdf.filename, '', 'pdf.filename'), module },
  };
  if (provider === 'http') {
    if (!config.summary.baseUrl || !config.summary.model) throw new ZhihuError(ErrorCodes.CONFIG, 'HTTP 摘要需要 summary.baseUrl 和 summary.model');
    let url;
    try { url = new URL(config.summary.baseUrl); } catch { throw new ZhihuError(ErrorCodes.CONFIG, 'summary.baseUrl 必须为有效 URL'); }
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) throw new ZhihuError(ErrorCodes.CONFIG, 'summary.baseUrl 仅支持 HTTPS 或回环 HTTP');
  }
  if (!config.dryRun && config.enabled && !groupId && !userId) throw new ZhihuError(ErrorCodes.CONFIG, '启用定时投递前必须配置 groupId 或 userId');
  return config;
}

export const Config = Schema.object({
  sources: Schema.array(Schema.any()).default([]).description('知乎用户、专栏、问题、话题 URL，或 {type,id,limit,summary} 对象'),
  interval: Schema.number().default(defaultConfig.interval).description('定时抓取间隔（毫秒，最小 1000）'),
  enabled: Schema.boolean().default(false).description('启用定时循环；安装后不会自动启动'),
  expose: Schema.boolean().default(false).description('暴露 zhihu_curator_run 工具，默认 dryRun=true'),
  delivery: Schema.union([Schema.const('text'), Schema.const('pdf'), Schema.const('image')]).default('text'),
  imageWithText: Schema.boolean().default(false).description('image 模式同时投递摘要文本；默认只发图片'),
  imageTextAttached: Schema.boolean().default(false).description('image 模式的文字与图片合并为一条消息；默认分两条发送'),
  dryRun: Schema.boolean().default(false).description('定时任务只预览，不发送且不提交去重状态'),
  statePath: Schema.string().default(defaultConfig.statePath),
  cookieRef: Schema.string().default('').description('可选 Cordis Cookie 凭据引用；从不写入日志'),
  cookieEnv: Schema.string().default('').description('可选 Cookie 环境变量名，而非 Cookie 值'),
  onebot: Schema.object({ endpoint: Schema.string().default(defaultConfig.onebot.endpoint), tokenEnv: Schema.string().default(''), groupId: Schema.string().default(''), userId: Schema.string().default(''), timeoutMs: Schema.number().default(15000) }).default({}),
  summary: Schema.object({ provider: Schema.union([Schema.const('off'), Schema.const('http')]).default('off'), required: Schema.boolean().default(false), maxChars: Schema.number().default(240), baseUrl: Schema.string().default(''), apiKeyEnv: Schema.string().default(''), model: Schema.string().default(''), timeoutMs: Schema.number().default(30000) }).default({}),
  pdf: Schema.object({ fontPath: Schema.string().default(''), filename: Schema.string().default(''), module: Schema.string().default('').description('默认使用 DSH_DIGEST_DELIVERY_MODULE 或 dsh-digest-delivery') }).default({}),
});
