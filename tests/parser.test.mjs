import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/offline.mjs';
import { normalizeSource } from '../lib/sources.mjs';
import { parseJson, parseHtml } from '../lib/parser.mjs';
import { decodeHtml } from '../lib/html.mjs';

test('mock API JSON parses bounded answers and canonical URLs', async () => {
  const source = normalizeSource({ type: 'user', id: 'reader', limit: 1 });
  const items = parseJson(JSON.parse(await fixture('api.json')), source);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'answer:1001');
  assert.equal(items[0].url, 'https://www.zhihu.com/question/2001/answer/1001');
  assert.equal(items[0].title, '如何建立可持续的阅读习惯？');
  assert.equal(items[0].author, '林默');
  assert.equal(items[0].publishedAt, '2026-02-02T02:40:00.000Z');
});

test('mock SSR HTML handles itemprop attributes and entity escapes', async () => {
  const source = normalizeSource({ type: 'user', id: 'reader', limit: 2 });
  const items = parseHtml(await fixture('source.html'), source);
  assert.deepEqual(items.map((item) => item.id), ['answer:1001', 'answer:1002']);
  assert.equal(items[0].author, '林默');
  assert.ok(items[0].excerpt.includes('固定时间阅读'));
});

test('mock wrapped API and JSON-LD normalize answers', async () => {
  const user = normalizeSource({ type: 'user', id: 'reader', limit: 2 });
  const wrapped = parseJson(JSON.parse(await fixture('wrapped.json')), user);
  assert.equal(wrapped[0].id, 'answer:3001');
  const question = normalizeSource('https://www.zhihu.com/question/7001');
  const linked = parseHtml(await fixture('jsonld.html'), question);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].id, 'answer:8001');
  assert.equal(linked[0].author, '回答者');
  assert.equal(linked[0].summary, undefined);
});

test('each source type supports URL or explicit ID', () => {
  for (const value of ['https://www.zhihu.com/people/example', 'https://zhuanlan.zhihu.com/example', 'https://www.zhihu.com/question/42', 'https://www.zhihu.com/topic/42/hot']) assert.ok(normalizeSource(value).key);
  for (const type of ['user', 'column', 'question', 'topic']) assert.equal(normalizeSource({ type, id: type === 'question' || type === 'topic' ? 42 : 'example' }).type, type);
});

test('parser rejects unknown payloads and direct source credentials', async () => {
  const source = normalizeSource({ type: 'topic', id: 42 });
  assert.throws(() => parseJson({ nonsense: [] }, source), { code: 'PARSE_ERROR' });
  assert.throws(() => parseHtml('<html>not a feed</html>', source), { code: 'PARSE_ERROR' });
  assert.throws(() => normalizeSource({ type: 'user', id: 'reader', cookie: 'not-permitted' }), { code: 'CONFIG_ERROR' });
});

test('parser treats out-of-range timestamps as unknown instead of aborting a run', async () => {
  const source = normalizeSource({ type: 'user', id: 'reader' });
  const result = parseJson({ data: [{ id: 1, type: 'answer', question: { id: 2, title: '时间边界' }, created_time: 1e100 }] }, source);
  assert.equal(result.length, 1);
  assert.equal(result[0].publishedAt, null);
});

test('HTML decoding keeps malformed numeric entities inside the Unicode scalar range', () => {
  assert.equal(decodeHtml('&#1114112;&#x110000;&#55296;'), '');
  assert.equal(decodeHtml('&#20320;&#x597d;'), '你好');
});
