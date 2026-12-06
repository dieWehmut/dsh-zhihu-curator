export class ZhihuError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'ZhihuError';
    this.code = code;
  }
}

export const ErrorCodes = Object.freeze({
  CONFIG: 'CONFIG_ERROR', FETCH: 'FETCH_ERROR', PARSE: 'PARSE_ERROR',
  STATE: 'STATE_ERROR', DELIVERY: 'DELIVERY_ERROR', SUMMARY: 'SUMMARY_ERROR',
  BUSY: 'BUSY', ABORTED: 'ABORTED', NO_CONTENT: 'NO_CONTENT', SOURCES: 'SOURCES_UNAVAILABLE',
  PUBLISH: 'PUBLISH_ERROR',
});

/** Errors never include upstream response bodies, request headers, or credentials. */
export function safeError(error, fallback = '操作失败') {
  const message = typeof error?.message === 'string' ? error.message : fallback;
  return message.replace(/(?:cookie|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]').slice(0, 240);
}
