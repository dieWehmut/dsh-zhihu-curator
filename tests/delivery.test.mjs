import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { runOnce } from '../lib/curator.mjs';
import { fixture, routeFetch, jsonResponse, baseConfig } from './helpers/offline.mjs';
import { apiUrl, normalizeSource } from '../lib/sources.mjs';
import { buildDigest, deliver } from '../lib/publisher.mjs';
import { ErrorCodes } from '../lib/errors.mjs';

const temp = () => mkdtemp(join(tmpdir(), 'zhihu-delivery-'));
const FIXTURE_API = await fixture('api.json');
async function dependencies(extra = {}) {
  const source = normalizeSource({ type: 'user', id: 'reader', limit: 2, summary: true });
  const fetches = [];
  const fetch = routeFetch({ [apiUrl(source)]: () => jsonResponse(JSON.parse(FIXTURE_API)) }, fetches);
  return { config: { sources: [source], ...extra }, fetch, fetches, summaryCallback: async ({ title }) => '摘要：' + title };
}

test('text delivery posts plain OneBot content then commits', async () => {
  const dir = await temp(); const { config, ...deps } = await dependencies();
  const calls = [];
  const onebotFetch = async (url, options) => { calls.push({ url: String(url), body: JSON.parse(options.body) }); return jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 1 } }); };
  const first = await runOnce(baseConfig(dir, config.sources, { onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '12345' } }), { ...deps, onebotFetch });
  assert.equal(first.ok, true); assert.equal(first.count, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_group_msg');
  assert.equal(calls[0].body.group_id, 12345);
  assert.ok(calls[0].body.message.includes('发布时间：2026-02-02T02:40:00.000Z'));
  assert.ok(calls[0].body.message.includes('摘要：摘要：如何建立可持续的阅读习惯？'));
  const second = await runOnce(baseConfig(dir, config.sources, { onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '12345' } }), { ...deps, onebotFetch });
  assert.equal(second.reason, 'no-new-content');
  assert.equal(calls.length, 1);
});

test('PDF dynamically imports fake file module and uploads group file', async () => {
  const dir = await temp();
  const modulePath = join(dir, 'fake-delivery.mjs');
  await writeFile(modulePath, `export async function deliverDigest(digest, options) { globalThis.__pdfTest = { digest, options }; return { ok: true, mode: options.mode, action: 'send_group_msg', target: 'group', groupId: options.groupId, retcode: 0, data: { message_id: 1 }, attempts: 1, confirmation: 'confirmed' }; }`);
  const { config, ...deps } = await dependencies();
  const result = await runOnce(baseConfig(dir, config.sources, { delivery: 'pdf', pdf: { module: pathToFileURL(modulePath).href }, onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '6789' } }), { ...deps, env: { DSH_DIGEST_DELIVERY_MODULE: 'file:///must-not-override.mjs' } });
  assert.equal(result.delivered, true);
  assert.equal(result.delivery.confirmation, 'confirmed');
  assert.equal(globalThis.__pdfTest.options.mode, 'pdf');
  assert.equal(globalThis.__pdfTest.options.groupId, '6789');
  assert.equal('userId' in globalThis.__pdfTest.options, false);
  assert.equal(globalThis.__pdfTest.options.token, undefined);
  assert.equal(globalThis.__pdfTest.digest.items.length, 2);
  assert.ok(globalThis.__pdfTest.digest.items[0].url);
  delete globalThis.__pdfTest;
});

test('digest has required title, source/author, date, summary and URL', () => {
  const digest = buildDigest([{ title: '标题', author: '作者', source: { name: '来源' }, publishedAt: '2026-01-01T00:00:00Z', summary: '摘要', content: '正文', url: 'https://www.zhihu.com/question/1', id: 'question:1' }]);
  for (const key of ['title', 'author', 'date', 'summary', 'content', 'url']) assert.ok(digest[key]);
  assert.ok(digest.items[0].text.includes('摘要：摘要'));
});

test('unconfirmed text and PDF delivery never commit sent state', async () => {
  const dir = await temp();
  const { config, ...deps } = await dependencies();
  for (const [delivery, publisher] of [
    ['text', { sendText: async () => ({ delivered: false }) }],
    ['text', { sendText: async () => ({ ok: true }) }],
    ['text', { sendText: async () => ({ confirmation: 'confirmed' }) }],
    ['pdf', { deliverDigest: async () => ({ delivered: false }) }],
    ['pdf', { deliverDigest: async () => ({ ok: true }) }],
    ['pdf', { deliverDigest: async () => ({ ok: true, confirmation: 'pending' }) }],
  ]) {
    const result = await runOnce(baseConfig(dir, config.sources, { delivery, onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '6789' } }), { ...deps, publisher });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'publish-failed');
    await assert.rejects(access(join(dir, 'state.json')), { code: 'ENOENT' });
  }
});
const datedItems = [{ title: '标题', author: '作者', source: { name: '来源', key: 'user:reader' }, publishedAt: '2026-01-01T00:00:00Z', summary: '摘要', content: '正文', url: 'https://www.zhihu.com/question/1' }];
const textConfig = (onebot) => ({ delivery: 'text', onebot: { endpoint: 'http://127.0.0.1:3000', tokenEnv: '', timeoutMs: 1000, ...onebot }, pdf: {} });

test('text delivery confirms only synchronous OneBot results with non-null data', async () => {
  const send = (payload) => deliver(datedItems, textConfig({ groupId: '12345' }), { onebotFetch: async () => jsonResponse(payload) });
  for (const [payload, match] of [
    [{ status: 'async', retcode: 0, data: { message_id: 1 } }, /异步受理/],
    [{ status: 'ok', retcode: 0 }, /未返回消息结果/],
    [{ status: 'ok', retcode: 0, data: null }, /未返回消息结果/],
    [{ status: 'ok', data: { message_id: 1 } }, /缺少整数 retcode/],
    [{ status: 'ok', retcode: '0', data: { message_id: 1 } }, /缺少整数 retcode/],
    [{ status: 'ok', retcode: 1, data: { message_id: 1 } }, /返回发送失败（retcode 1）/],
    [{ status: 'failed', retcode: 0, data: { message_id: 1 } }, /返回发送失败/],
    [[], /不是 JSON 对象/],
    [null, /不是 JSON 对象/],
  ]) await assert.rejects(send(payload), { code: ErrorCodes.PUBLISH, message: match });
  const sent = await send({ status: 'ok', retcode: 0, data: { message_id: 7 } });
  assert.equal(sent.delivered, true);
  assert.equal(sent.confirmation, 'confirmed');
  assert.equal(sent.action, 'send_group_msg');
  assert.equal(sent.groupId, '12345');
  assert.equal(sent.data.message_id, 7);
  assert.equal('userId' in sent, false);
  const calls = [];
  const priv = await deliver(datedItems, textConfig({ userId: '777' }), { onebotFetch: async (url, options) => { calls.push({ url: String(url), body: JSON.parse(options.body) }); return jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 8 } }); } });
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_private_msg');
  assert.equal(calls[0].body.user_id, 777);
  assert.equal(priv.userId, '777');
  assert.equal(priv.target, 'private');
});

test('missing recipient fails with an actionable config error before any request', async () => {
  let requested = 0;
  const onebotFetch = async () => { requested++; return jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 1 } }); };
  await assert.rejects(deliver(datedItems, textConfig({}), { onebotFetch }), { code: ErrorCodes.CONFIG, message: /groupId 或 userId/ });
  await assert.rejects(deliver(datedItems, { ...textConfig({}), delivery: 'pdf' }, { onebotFetch }), { code: ErrorCodes.CONFIG, message: /groupId 或 userId/ });
  assert.equal(requested, 0);
});

test('PDF delivery refuses undated items before loading the delivery module', async () => {
  const config = { ...textConfig({ groupId: '12345' }), delivery: 'pdf', pdf: { module: 'file:///must-not-load.mjs' } };
  await assert.rejects(deliver([{ ...datedItems[0], title: '无日期条目', publishedAt: undefined }], config, {}), { code: ErrorCodes.PUBLISH, message: /缺少发布时间的条目：无日期条目/ });
});

test('PDF transport adapts the injected fetch to the shared delivery contract', async () => {
  const dir = await temp();
  const modulePath = join(dir, 'contract-delivery.mjs');
  await writeFile(modulePath, `export async function deliverDigest(digest, options) {
    globalThis.__transport = options.transport;
    if (typeof options.transport !== 'function') return { ok: true, mode: options.mode, action: 'upload_group_file', target: 'group', groupId: options.groupId, retcode: 0, data: { message_id: 9 }, attempts: 1, confirmation: 'confirmed' };
    const request = { url: new URL('upload_group_file', options.endpoint).href, action: 'upload_group_file', params: {}, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ group_id: Number(options.groupId) }), timeoutMs: options.timeoutMs, signal: undefined, attempt: 1, maxAttempts: 3 };
    const response = await options.transport(request, { method: 'POST', headers: request.headers, body: request.body, redirect: 'error', signal: undefined });
    const payload = await response.json();
    return { ok: true, mode: options.mode, action: request.action, target: 'group', groupId: options.groupId, filename: 'digest.pdf', retcode: payload.retcode, data: payload.data, attempts: 1, confirmation: 'confirmed' };
  }`);
  const calls = [];
  const onebotFetch = async (url, init) => { calls.push({ url, init }); return jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 9 } }); };
  const config = { ...textConfig({ groupId: '12345' }), delivery: 'pdf', pdf: { module: pathToFileURL(modulePath).href } };
  const result = await deliver(datedItems, config, { onebotFetch });
  assert.equal(result.delivered, true);
  assert.equal(result.confirmation, 'confirmed');
  assert.equal(result.data.message_id, 9);
  assert.equal(typeof calls[0].url, 'string');
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/upload_group_file');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok('headers' in calls[0].init && 'body' in calls[0].init && 'signal' in calls[0].init);
  assert.deepEqual(JSON.parse(calls[0].init.body), { group_id: 12345 });
  assert.equal(typeof globalThis.__transport, 'function');
  const fallback = await deliver(datedItems, config, {});
  assert.equal(fallback.delivered, true);
  assert.equal(globalThis.__transport, undefined);
  delete globalThis.__transport;
});

