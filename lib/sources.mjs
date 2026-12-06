import { ZhihuError, ErrorCodes } from './errors.mjs';

export const SOURCE_TYPES = Object.freeze(['user', 'column', 'question', 'topic']);
const aliases = { users: 'user', people: 'user', columns: 'column', questions: 'question', topics: 'topic' };
const hosts = new Set(['zhihu.com', 'www.zhihu.com', 'zhuanlan.zhihu.com']);

function validUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new ZhihuError(ErrorCodes.CONFIG, '来源必须是有效的知乎 URL 或 ID'); }
  if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.username || url.password) {
    throw new ZhihuError(ErrorCodes.CONFIG, '仅支持无内嵌凭据的知乎 HTTPS 公开来源');
  }
  return url;
}

function sourceId(source) { return `${source.type}:${source.id}`; }

/** Accepts a URL/ID string or { type, url | id, limit, summary }. */
export function normalizeSource(input) {
  const raw = typeof input === 'string' ? { url: input } : input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ZhihuError(ErrorCodes.CONFIG, '每个来源必须是 URL/ID 字符串或对象');
  if (raw.cookie !== undefined || raw.headers !== undefined) throw new ZhihuError(ErrorCodes.CONFIG, '来源不接受 Cookie 或自定义请求头，请使用 cookieRef/cookieEnv');
  let type = aliases[raw.type] ?? raw.type;
  let id;
  let pageUrl;
  if (typeof raw.url === 'string' && raw.url.trim()) {
    const url = validUrl(raw.url.trim());
    const parts = url.pathname.split('/').filter(Boolean).map((part) => {
      try { return decodeURIComponent(part); } catch { throw new ZhihuError(ErrorCodes.CONFIG, '来源 URL 的 ID 无法解码'); }
    });
    if (url.hostname === 'zhuanlan.zhihu.com') {
      type ??= 'column';
      if (type !== 'column' || parts.length !== 1 || parts[0] === 'p') throw new ZhihuError(ErrorCodes.CONFIG, '专栏 URL 应为 https://zhuanlan.zhihu.com/<专栏ID>');
      id = parts[0];
    } else if (parts[0] === 'people' && parts.length >= 2) {
      type ??= 'user';
      if (type !== 'user') throw new ZhihuError(ErrorCodes.CONFIG, 'URL 与来源类型不一致');
      id = parts[1];
    } else if (parts[0] === 'question' && /^\d+$/.test(parts[1] ?? '')) {
      type ??= 'question';
      if (type !== 'question') throw new ZhihuError(ErrorCodes.CONFIG, 'URL 与来源类型不一致');
      id = parts[1];
    } else if (parts[0] === 'topic' && /^\d+$/.test(parts[1] ?? '')) {
      type ??= 'topic';
      if (type !== 'topic') throw new ZhihuError(ErrorCodes.CONFIG, 'URL 与来源类型不一致');
      id = parts[1];
    } else throw new ZhihuError(ErrorCodes.CONFIG, '无法识别知乎用户、专栏、问题或话题 URL');
  } else {
    id = raw.id;
    if (typeof id === 'number' && Number.isSafeInteger(id)) id = String(id);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new ZhihuError(ErrorCodes.CONFIG, 'URL/ID 来源必须提供有效 ID');
    if (!SOURCE_TYPES.includes(type)) throw new ZhihuError(ErrorCodes.CONFIG, '纯 ID 来源必须指定 user/column/question/topic 类型');
    if ((type === 'question' || type === 'topic') && !/^\d+$/.test(id)) throw new ZhihuError(ErrorCodes.CONFIG, '问题和话题 ID 必须为数字');
  }
  if (!SOURCE_TYPES.includes(type)) throw new ZhihuError(ErrorCodes.CONFIG, '不支持的来源类型');
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id) || ((type === 'question' || type === 'topic') && !/^\d+$/.test(id))) {
    throw new ZhihuError(ErrorCodes.CONFIG, '来源 ID 格式不正确');
  }
  const limit = raw.limit ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new ZhihuError(ErrorCodes.CONFIG, '每类来源数量 limit 必须为 1–50 的整数');
  if (raw.summary !== undefined && typeof raw.summary !== 'boolean') throw new ZhihuError(ErrorCodes.CONFIG, '来源 summary 必须为布尔值');
  const encoded = encodeURIComponent(id);
  if (type === 'user') pageUrl = `https://www.zhihu.com/people/${encoded}/answers`;
  if (type === 'column') pageUrl = `https://zhuanlan.zhihu.com/${encoded}`;
  if (type === 'question') pageUrl = `https://www.zhihu.com/question/${encoded}`;
  if (type === 'topic') pageUrl = `https://www.zhihu.com/topic/${encoded}/hot`;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : ({ user: '知乎用户', column: '知乎专栏', question: '知乎问题', topic: '知乎话题' })[type] + ` ${id}`;
  if (typeof raw.summary !== 'boolean' && raw.summary !== undefined) throw new ZhihuError(ErrorCodes.CONFIG, '来源 summary 必须为布尔值');
  return Object.freeze({ type, id, key: sourceId({ type, id }), name, url: pageUrl, limit, summary: raw.summary ?? true });
}

export function normalizeSources(inputs) {
  if (!Array.isArray(inputs)) throw new ZhihuError(ErrorCodes.CONFIG, 'sources 必须是数组');
  const sources = inputs.map(normalizeSource);
  const keys = new Set();
  for (const source of sources) {
    if (keys.has(source.key)) throw new ZhihuError(ErrorCodes.CONFIG, `重复来源：${source.key}`);
    keys.add(source.key);
  }
  return sources;
}

export function apiUrl(source) {
  const id = encodeURIComponent(source.id);
  const limit = source.limit;
  const include = 'content,excerpt,created_time,updated_time,question,author';
  if (source.type === 'user') return `https://www.zhihu.com/api/v4/members/${id}/answers?include=${encodeURIComponent(include)}&limit=${limit}&offset=0&sort_by=created`;
  if (source.type === 'column') return `https://zhuanlan.zhihu.com/api/columns/${id}/articles?limit=${limit}`;
  if (source.type === 'question') return `https://www.zhihu.com/api/v4/questions/${id}/answers?include=${encodeURIComponent(include)}&limit=${limit}&offset=0&sort_by=default`;
  return `https://www.zhihu.com/api/v4/topics/${id}/feeds/essence?limit=${limit}`;
}

export function canonicalContentUrl(value) {
  try {
    const url = new URL(value, 'https://www.zhihu.com');
    if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.username || url.password) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    let key;
    let pathname;
    if (url.hostname === 'zhuanlan.zhihu.com' && parts[0] === 'p' && /^\d+$/.test(parts[1] ?? '') && parts.length === 2) {
      key = `article:${parts[1]}`; pathname = `/p/${parts[1]}`;
    } else if (parts[0] === 'question' && /^\d+$/.test(parts[1] ?? '')) {
      if (parts[2] === 'answer' && /^\d+$/.test(parts[3] ?? '') && parts.length === 4) {
        key = `answer:${parts[3]}`; pathname = `/question/${parts[1]}/answer/${parts[3]}`;
      } else if (parts.length === 2) { key = `question:${parts[1]}`; pathname = `/question/${parts[1]}`; }
    } else if (parts[0] === 'answer' && /^\d+$/.test(parts[1] ?? '') && parts.length === 2) {
      key = `answer:${parts[1]}`; pathname = url.pathname;
    }
    if (!key) return null;
    return { key, url: `https://${url.hostname}${pathname}` };
  } catch { return null; }
}

export function contentIdentity(item) {
  if (item?.id && typeof item.id === 'string') return item.id;
  return canonicalContentUrl(item?.url)?.key ?? null;
}
