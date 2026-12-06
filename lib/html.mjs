const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'" };

export function decodeHtml(value = '') {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x') || lower.startsWith('#')) {
      const codePoint = Number.parseInt(lower.slice(lower.startsWith('#x') ? 2 : 1), lower.startsWith('#x') ? 16 : 10);
      if (!Number.isSafeInteger(codePoint) || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return '';
      return String.fromCodePoint(codePoint);
    }
    return entities[lower] ?? match;
  });
}

export function stripHtml(value = '') {
  return decodeHtml(String(value)
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?\s*>|<\/(?:p|div|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/[\t\r ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function attribute(tag, name) {
  const match = String(tag).match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? decodeHtml(match[1] ?? match[2] ?? match[3] ?? '') : '';
}

export function innerHtml(html, classPattern) {
  const expression = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*class\\s*=\\s*(?:"[^"]*(?:${classPattern})[^"]*"|'[^']*(?:${classPattern})[^']*')[^>]*>([\\s\\S]*?)<\/\\1>`, 'i');
  return html.match(expression)?.[2] ?? '';
}

export function firstMatch(html, patterns) {
  for (const pattern of patterns) { const value = html.match(pattern)?.[1]; if (value) return value; }
  return '';
}
