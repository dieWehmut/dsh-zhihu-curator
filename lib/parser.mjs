import { ErrorCodes, ZhihuError } from './errors.mjs';
import { canonicalContentUrl } from './sources.mjs';
import { attribute, decodeHtml, firstMatch, innerHtml, stripHtml } from './html.mjs';

const isoDate = (value) => {
  let timestamp;
  if (typeof value === 'number') timestamp = value > 1_000_000_000_000 ? value : value * 1000;
  else if (typeof value === 'string' && value.trim()) timestamp = /^\d{9,13}$/.test(value) ? Number(value) * (value.length === 10 ? 1000 : 1) : Date.parse(value);
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8_640_000_000_000_000) return null;
  return new Date(timestamp).toISOString();
};
const titleOf = (item, source) => {
  const raw = item.question?.title ?? item.title ?? item.name ?? source.name;
  return stripHtml(raw).replace(/\s+/g, ' ').slice(0, 500) || `知乎内容 ${source.id}`;
};
const authorOf = (item, source) => stripHtml(item.author?.name ?? item.column?.title ?? item.question?.title ?? source.name).replace(/\s+/g, ' ').slice(0, 160);

// Cover image fields seen in Zhihu API v4 payloads, in priority order. Only the first usable URL is kept.
const COVER_FIELDS = ['cover', 'cover_url', 'title_image', 'thumbnail', 'image_url', 'thumbnail_url', 'image'];

/** Normalize one cover candidate to an absolute http(s) URL, or null. */
function coverUrl(value) {
  const candidate = Array.isArray(value) ? value[0] : value;
  const raw = typeof candidate === 'string' ? candidate : (candidate && typeof candidate === 'object' ? candidate.url : undefined);
  if (typeof raw !== 'string') return null;
  const trimmed = decodeHtml(raw).trim();
  if (!trimmed) return null;
  const absolute = trimmed.startsWith('//') ? 'https:' + trimmed : trimmed;
  let parsed;
  try { parsed = new URL(absolute); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

const coverOf = (item) => {
  if (!item || typeof item !== 'object') return null;
  for (const field of COVER_FIELDS) {
    const url = coverUrl(item[field]);
    if (url) return url;
  }
  return null;
};

/**
 * Resolve the single cover image URL of an item (cover first, at most one image).
 * Accepts normalized items (item.cover) and raw payloads; returns null when no usable http(s) URL exists.
 */
export function resolveCover(item) {
  if (!item || typeof item !== 'object') return null;
  return item.cover !== undefined ? coverUrl(item.cover) : coverOf(item);
}

function normalizeItem(raw, source) {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw.target && typeof raw.target === 'object' ? raw.target : raw;
  const kind = item.type ?? raw.type;
  if (kind && !['answer', 'article', 'question'].includes(kind)) return null;
  if (typeof item.id === 'number' && !Number.isSafeInteger(item.id)) return null;
  const id = item.id === undefined ? '' : String(item.id);
  let urlValue = item.url;
  let key;
  if (kind === 'answer' || (!kind && item.question)) {
    const questionId = item.question?.id;
    if (!/^\d+$/.test(id) || !/^\d+$/.test(String(questionId ?? ''))) return null;
    key = `answer:${id}`;
    urlValue = `https://www.zhihu.com/question/${questionId}/answer/${id}`;
  } else if (kind === 'article' || (!kind && !item.question && /zhuanlan\.zhihu\.com\/p\//.test(String(urlValue ?? '')))) {
    if (!/^\d+$/.test(id)) return null;
    key = `article:${id}`; urlValue = `https://zhuanlan.zhihu.com/p/${id}`;
  } else if (kind === 'question') {
    if (!/^\d+$/.test(id)) return null;
    key = `question:${id}`; urlValue = `https://www.zhihu.com/question/${id}`;
  }
  const canonical = canonicalContentUrl(urlValue);
  key ??= canonical?.key;
  if (!key || !canonical) return null;
  const publishedAt = isoDate(item.created_time ?? item.created ?? item.published ?? item.datePublished ?? item.dateCreated);
  const excerpt = stripHtml(item.excerpt ?? item.summary ?? item.description ?? item.text ?? item.content ?? '');
  return {
    id: key, type: key.split(':')[0], title: titleOf(item, source),
    author: authorOf(item, source), publishedAt, excerpt, cover: coverOf(item),
    content: stripHtml(item.content ?? excerpt), url: canonical.url,
    source: { type: source.type, id: source.id, key: source.key, name: source.name, url: source.url, summary: source.summary },
  };
}

function listOfJson(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return null;
  for (const key of ['data', 'items', 'answers', 'articles', 'results']) {
    if (Array.isArray(data[key])) return data[key];
    if (data[key] && typeof data[key] === 'object') {
      for (const nested of ['data', 'items', 'list']) if (Array.isArray(data[key][nested])) return data[key][nested];
    }
  }
  if (data.id !== undefined || data.target) return [data];
  return null;
}

/** Handles the API v4 data envelope, topic target wrappers, and JSON-LD. */
export function parseJson(payload, source) {
  if (payload === null || typeof payload !== 'object') throw new ZhihuError(ErrorCodes.PARSE, '知乎 JSON 顶层结构无效');
  if (payload.error || (payload.success === false)) throw new ZhihuError(ErrorCodes.FETCH, '知乎接口返回错误');
  const list = listOfJson(payload);
  if (!list) throw new ZhihuError(ErrorCodes.PARSE, '知乎 JSON 中没有可识别的内容列表');
  return list.map((raw) => normalizeItem(raw, source)).filter(Boolean).slice(0, source.limit);
}

function htmlItem(block, source) {
  const titleTag = firstMatch(block, [/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i, /<a\b[^>]*class=["'][^"']*(?:QuestionItem-title|ContentItem-title|PostItem-title)[^"']*["'][^>]*>([\s\S]*?)<\/a>/i]);
  const link = firstMatch(block, [/<a\b[^>]*href=["']([^"']*(?:question\/\d+\/answer\/\d+|zhuanlan\.zhihu\.com\/p\/\d+|\/p\/\d+)[^"']*)["']/i]);
  const rawUrl = decodeHtml(link).replace(/^\/\//, 'https://');
  const canonical = canonicalContentUrl(rawUrl);
  if (!canonical) return null;
  const id = canonical.key;
  const author = stripHtml(firstMatch(block, [/<meta\b[^>]*itemprop=["']name["'][^>]*content=["']([^"']*)["']/i, /<span\b[^>]*class=["'][^"']*AuthorInfo-name[^"']*["'][^>]*>([\s\S]*?)<\/span>/i, /<a\b[^>]*class=["'][^"']*UserLink-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i]));
  const timeTag = block.match(/<(?:time|span|div)\b[^>]*(?:itemprop=["'](?:datePublished|dateCreated)["']|class=["'][^"']*(?:ContentItem-time|Time)[^"']*["'])[^>]*>/i)?.[0] ?? '';
  const datetime = attribute(timeTag, 'datetime') || attribute(timeTag, 'content') || firstMatch(block, [/<time\b[^>]*>([\s\S]*?)<\/time>/i]);
  const excerpt = stripHtml(firstMatch(block, [/<(?:div|span)\b[^>]*class=["'][^"']*(?:RichContent-inner|RichText|CopyrightRichText-richText|QuestionItem-detail|ContentItem-content)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i]));
  const imageTag = block.match(/<img [^>]*>/i)?.[0] ?? '';
  const metaTag = /image/i.test(block) ? (block.match(/<meta [^>]*itemprop=[^>]*>/i)?.[0] ?? '') : '';
  const coverTag = imageTag || metaTag;
  const cover = coverUrl(attribute(coverTag, 'src') || attribute(coverTag, 'data-original') || attribute(coverTag, 'data-actualsrc') || attribute(coverTag, 'content'));
  return { id, type: id.split(':')[0], title: stripHtml(titleTag) || `知乎内容 ${id}`, author: author || source.name, publishedAt: isoDate(datetime), excerpt, cover, content: excerpt, url: canonical.url, source: { type: source.type, id: source.id, key: source.key, name: source.name, url: source.url, summary: source.summary } };
}

/** Read-only fallback for ordinary server-rendered HTML. */
export function parseHtml(html, source) {
  if (typeof html !== 'string' || !html.trim()) throw new ZhihuError(ErrorCodes.PARSE, '知乎 HTML 为空');
  const items = [];
  const seen = new Set();
  const blocks = html.match(/<(?:div|article|li)\b[^>]*class=["'][^"']*(?:List-item|ContentItem|QuestionItem|Feed|ArticleItem|PostItem|Card)[^"']*["'][^>]*>[\s\S]*?(?=<(?:div|article|li)\b[^>]*class=["'][^"']*(?:List-item|ContentItem|QuestionItem|Feed|ArticleItem|PostItem|Card)|<\/body>)/gi) ?? [];
  for (const block of blocks) {
    const item = htmlItem(block, source);
    if (item && !seen.has(item.id)) { items.push(item); seen.add(item.id); }
  }
  if (!items.length) {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const [, attrs, body] of scripts) {
      if (attribute(attrs, 'type').toLowerCase() !== 'application/ld+json') continue;
      let data;
      try { data = JSON.parse(body); } catch { continue; }
      for (const raw of (Array.isArray(data) ? data : [data])) {
        const entity = raw?.mainEntity ?? raw;
        const questionId = entity?.identifier ?? entity?.url?.match(/question\/(\d+)/)?.[1] ?? entity?.acceptedAnswer?.url?.match(/question\/(\d+)/)?.[1] ?? entity?.suggestedAnswer?.[0]?.url?.match(/question\/(\d+)/)?.[1];
        const list = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];
        const candidates = raw?.mainEntity ? [raw.mainEntity, ...list(raw.mainEntity.acceptedAnswer), ...list(raw.mainEntity.suggestedAnswer)] : raw?.acceptedAnswer || raw?.suggestedAnswer ? [raw, ...list(raw.acceptedAnswer), ...list(raw.suggestedAnswer)] : [raw];
        for (const value of candidates) {
          const isAnswer = value?.['@type'] === 'Answer' || value !== raw;
          const answerId = value?.url?.match(/answer\/(\d+)/)?.[1];
          const mapped = isAnswer ? { ...value, id: answerId, type: 'answer', question: { id: questionId, title: entity.name ?? entity.headline }, author: value.author } : { ...value, id: questionId, type: 'question' };
          const item = normalizeItem(mapped, source);
          if (item && !seen.has(item.id)) { items.push(item); seen.add(item.id); }
        }
      }
    }
  }
  if (!items.length && /(?:captcha|安全验证|unhuman)/i.test(html)) throw new ZhihuError(ErrorCodes.FETCH, '知乎要求公开访问验证，本轮不发送');
  if (!items.length) throw new ZhihuError(ErrorCodes.PARSE, 'HTML 中没有可识别的知乎内容；可使用适配该来源的 API JSON');
  return items.slice(0, source.limit);
}

export function parsePayload(payload, source, contentType = '') {
  if (typeof payload === 'string') {
    if (/json/i.test(contentType)) {
      let data; try { data = JSON.parse(payload); } catch { throw new ZhihuError(ErrorCodes.PARSE, '知乎 JSON 无法解析'); }
      return parseJson(data, source);
    }
    return parseHtml(payload, source);
  }
  return parseJson(payload, source);
}
