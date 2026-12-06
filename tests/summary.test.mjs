import test from 'node:test';
import assert from 'node:assert/strict';
import { callbackSummary, httpSummary, localSummary, summarize } from '../lib/summary.mjs';
import { ErrorCodes, ZhihuError } from '../lib/errors.mjs';
import { jsonResponse } from './helpers/offline.mjs';

const item = (summary = true) => ({
  title: '离线标题', author: '匿名', publishedAt: '2026-01-01T00:00:00.000Z',
  url: 'https://www.zhihu.com/question/1/answer/2', content: '第一段。  第二段。'.repeat(20),
  source: { name: '离线来源', key: 'user:reader', summary },
});
const httpConfig = { provider: 'http', required: false, maxChars: 20, baseUrl: 'http://127.0.0.1:9999/v1/chat/completions', model: 'offline-model', timeoutMs: 1000 };

test('local and callback summaries normalize output and enforce limits', async () => {
  assert.equal(localSummary({ excerpt: '  一行\n 二行  ' }), '一行 二行');
  assert.equal(localSummary(item(), 20).length, 20);
  assert.ok(localSummary(item(), 20).endsWith('…'));
  let argument;
  const frozen = item();
  const result = await callbackSummary(frozen, async (value) => {
    argument = value;
    assert.ok(Object.isFrozen(value));
    return '  回调摘要，超过上限会被截断。  ';
  }, { maxChars: 8 });
  assert.equal(result, '回调摘要，超过上');
  assert.deepEqual(Object.keys(argument).sort(), ['author', 'content', 'date', 'source', 'title', 'url']);
  await assert.rejects(callbackSummary(item(), async () => '  '), { code: ErrorCodes.SUMMARY });
});

test('HTTP summary uses injected transport without leaking credentials', async () => {
  const calls = [];
  const secret = 'offline-api-secret';
  const summary = await httpSummary(item(), httpConfig, {
    apiKey: secret,
    fetch: async (url, options) => {
      calls.push({ url: String(url), options });
      return jsonResponse({ choices: [{ message: { content: '  这是一段足够长的离线摘要，用于测试最大长度。  ' } }] });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.authorization, `Bearer ${secret}`);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'offline-model');
  assert.ok(!JSON.stringify(body).includes(secret));
  assert.equal(summary.length, httpConfig.maxChars);
  for (const response of [jsonResponse({}, { status: 500 }), jsonResponse({ choices: [{ message: { content: '' } }] })]) {
    await assert.rejects(httpSummary(item(), httpConfig, { fetch: async () => response }), { code: ErrorCodes.SUMMARY });
  }
  await assert.rejects(httpSummary(item(), { ...httpConfig, apiKeyEnv: 'MISSING' }, {}), { code: ErrorCodes.CONFIG });
  await assert.rejects(httpSummary(item(), httpConfig, { fetch: async () => { throw new Error(secret); } }), (error) => error.code === ErrorCodes.SUMMARY && !String(error).includes(secret));
});

test('summary fallback, required mode and per-source opt-out compose correctly', async () => {
  const warnings = [];
  const [fallback] = await summarize([item()], httpConfig, {
    httpFetch: async () => { throw new Error('offline failure'); },
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.equal(fallback.summary, localSummary(fallback, httpConfig.maxChars));
  assert.equal(warnings.length, 1);
  await assert.rejects(summarize([item()], { ...httpConfig, required: true }, { httpFetch: async () => { throw new Error('offline failure'); } }), { code: ErrorCodes.SUMMARY });
  let callbackCalls = 0;
  const callback = async () => { callbackCalls += 1; return '远程摘要'; };
  const results = await summarize([item(false), item()], httpConfig, { callback });
  assert.equal(callbackCalls, 1);
  assert.equal(results[0].summary, localSummary(results[0], httpConfig.maxChars));
  assert.equal(results[1].summary, '远程摘要');
  await summarize([item()], httpConfig, { callback, summaryEnabled: false });
  assert.equal(callbackCalls, 1);
});

test('HTTP summary aborts pending transport and disposes its timer', async () => {
  const controller = new AbortController();
  const pending = httpSummary(item(), httpConfig, {
    signal: controller.signal,
    fetch: (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const reason = new ZhihuError(ErrorCodes.ABORTED, 'offline cancellation');
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
});
