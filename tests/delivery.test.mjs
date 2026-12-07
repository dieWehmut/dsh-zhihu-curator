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

test('PDF delivery hands undated items to the delivery module as unknown instead of failing the run', async () => {
  const dir = await temp();
  const modulePath = join(dir, 'undated-delivery.mjs');
  await writeFile(modulePath, `export async function deliverDigest(digest, options) { globalThis.__undatedTest = { digest, options }; return { ok: true, mode: options.mode, action: 'upload_group_file', target: 'group', groupId: options.groupId, retcode: 0, data: { message_id: 1 }, attempts: 1, confirmation: 'confirmed' }; }`);
  const undated = [{ ...datedItems[0], title: '无日期条目', publishedAt: undefined }];
  const config = { ...textConfig({ groupId: '12345' }), delivery: 'pdf', pdf: { module: pathToFileURL(modulePath).href } };
  const result = await deliver(undated, config, {});
  assert.equal(result.delivered, true);
  assert.equal(result.confirmation, 'confirmed');
  const { digest, options } = globalThis.__undatedTest;
  delete globalThis.__undatedTest;
  assert.equal(options.mode, 'pdf');
  assert.equal(digest.items[0].publishedAt, undefined);
  assert.equal(digest.items[0].date, '未知');
  assert.ok(digest.items[0].text.includes('发布时间：未知'));
  assert.ok(digest.content.includes('发布时间：未知'));
});

test('text delivery shows an unknown publish time instead of an empty value', async () => {
  const calls = [];
  const onebotFetch = async (url, options) => { calls.push({ url: String(url), body: JSON.parse(options.body) }); return jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 1 } }); };
  const undated = [{ ...datedItems[0], title: '无日期条目', publishedAt: undefined }];
  const sent = await deliver(undated, textConfig({ groupId: '12345' }), { onebotFetch });
  assert.equal(sent.delivered, true);
  assert.ok(calls[0].body.message.includes('发布时间：未知'));
  assert.equal(calls[0].body.message.includes('发布时间：undefined'), false);
});

test('digest renders unknown publish times without inventing one from the run clock', () => {
  const source = { name: '来源', key: 'user:reader' };
  const digest = buildDigest([
    { title: '缺失', source, url: 'https://www.zhihu.com/question/1' },
    { title: '空值', publishedAt: null, source, url: 'https://www.zhihu.com/question/2' },
    { title: '空白', publishedAt: '   ', source, url: 'https://www.zhihu.com/question/3' },
    { title: '日期对象', publishedAt: new Date('2026-01-01T00:00:00Z'), source, url: 'https://www.zhihu.com/question/4' },
  ], { now: new Date('2026-12-07T06:00:00Z') });
  assert.deepEqual(digest.items.map((item) => item.date), ['未知', '未知', '未知', '2026-01-01T00:00:00.000Z']);
  assert.deepEqual(digest.items.map((item) => item.publishedAt), [undefined, undefined, '   ', new Date('2026-01-01T00:00:00Z')]);
  for (const item of digest.items.slice(0, 3)) {
    assert.ok(item.text.includes('发布时间：未知'));
    assert.equal(item.text.includes('2026-12-07'), false);
  }
  assert.ok(digest.items[3].text.includes('发布时间：2026-01-01T00:00:00.000Z'));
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
// --- image delivery: one cover image, otherwise the run falls back to text ---
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
const COVER_URL = 'https://pic1.zhimg.com/cover-1001.png';
const imageResponse = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
/** api.json payload with a cover field on the first answer. */
const coverApi = () => {
  const payload = JSON.parse(FIXTURE_API);
  payload.data[0].cover = COVER_URL;
  return payload;
};
const imageConfig = (onebot, extra = {}) => ({ ...textConfig(onebot), delivery: 'image', ...extra });
const warnings = () => { const logs = []; return { logs, logger: { warn: (message) => logs.push(String(message)) } }; };

test('image delivery downloads the first cover and asks the delivery module for an image', async () => {
  const dir = await temp();
  const modulePath = join(dir, 'fake-image-delivery.mjs');
  await writeFile(modulePath, `export async function deliverDigest(digest, options) { globalThis.__imageTest = { digest, options }; return { ok: true, mode: options.mode, action: 'send_group_msg', target: 'group', groupId: options.groupId, retcode: 0, data: { message_id: 1 }, attempts: 1, confirmation: 'confirmed', textSent: options.imageText !== undefined }; }`);
  const source = normalizeSource({ type: 'user', id: 'reader', limit: 2, summary: true });
  const fetches = [];
  const fetch = routeFetch({ [apiUrl(source)]: () => jsonResponse(coverApi()), [COVER_URL]: imageResponse }, fetches);
  const result = await runOnce(baseConfig(dir, [source], { delivery: 'image', imageWithText: true, imageTextAttached: true, pdf: { module: pathToFileURL(modulePath).href }, onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '6789' } }), {
    fetch, summaryCallback: async ({ title }) => '摘要：' + title,
  });
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.delivery.confirmation, 'confirmed');
  const options = globalThis.__imageTest.options;
  assert.equal(options.mode, 'image');
  assert.equal(options.groupId, '6789');
  assert.equal('userId' in options, false);
  assert.equal(options.token, undefined);
  assert.equal(options.endpoint, 'http://127.0.0.1:3000/');
  assert.ok(Buffer.isBuffer(options.image));
  assert.deepEqual(options.image, PNG);
  assert.equal(options.imageFilename, 'digest-cover.png');
  assert.equal(options.imageText, globalThis.__imageTest.digest.content);
  assert.equal(options.imageTextMode, 'attached');
  assert.ok(options.imageText.includes('摘要：如何建立可持续的阅读习惯？'));
  assert.equal(fetches.filter(({ url }) => url === COVER_URL).length, 1, 'exactly one cover is downloaded');
  await access(join(dir, 'state.json'));
  delete globalThis.__imageTest;
});

test('image delivery defaults to image only with a separate text message', async () => {
  const calls = [];
  const result = await deliver([{ ...datedItems[0], cover: COVER_URL }], imageConfig({ groupId: '12345' }), {
    fetch: routeFetch({ [COVER_URL]: imageResponse }),
    publisher: { deliverDigest: async (digest, options) => { calls.push({ digest, options }); return { ok: true, confirmation: 'confirmed', mode: options.mode }; } },
  });
  assert.equal(result.delivered, true);
  assert.equal(result.mode, 'image');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.imageFilename, 'digest-cover.png');
  assert.equal(calls[0].options.imageText, undefined);
  assert.equal(calls[0].options.imageTextMode, 'separate');
});

test('image delivery falls back to text when no item has a cover', async () => {
  const { logs, logger } = warnings();
  const calls = [];
  const result = await deliver(datedItems, imageConfig({ groupId: '12345' }), {
    logger,
    fetch: routeFetch({}),
    publisher: { sendText: async (text) => { calls.push(text); return { ok: true, confirmation: 'confirmed', mode: 'text' }; } },
  });
  assert.equal(result.delivered, true);
  assert.equal(result.mode, 'text');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('标题'));
  assert.deepEqual(logs, ['[zhihu] 未取得可用封面图片（条目没有封面），本轮退回 text 投递']);
});

test('image delivery falls back to text when the cover download fails', async () => {
  const { logs, logger } = warnings();
  const calls = [];
  const result = await deliver([{ ...datedItems[0], cover: COVER_URL }], imageConfig({ groupId: '12345' }), {
    logger,
    fetch: routeFetch({ [COVER_URL]: 500 }),
    publisher: { sendText: async (text) => { calls.push(text); return { ok: true, confirmation: 'confirmed', mode: 'text' }; } },
  });
  assert.equal(result.delivered, true);
  assert.equal(result.mode, 'text');
  assert.equal(calls.length, 1);
  assert.equal(logs.length, 2);
  assert.ok(logs[0].startsWith('[zhihu] 封面图片下载失败：'));
  assert.equal(logs[1], '[zhihu] 未取得可用封面图片（封面下载失败），本轮退回 text 投递');
});

test('image delivery rejects a non-image or oversized cover response and falls back to text', async () => {
  for (const [label, response] of [
    ['html', () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['not an image', () => new Response(Buffer.from('not an image at all'), { status: 200, headers: { 'content-type': 'image/png' } })],
  ]) {
    const { logs, logger } = warnings();
    const calls = [];
    const result = await deliver([{ ...datedItems[0], cover: COVER_URL }], imageConfig({ groupId: '12345' }), {
      logger,
      fetch: routeFetch({ [COVER_URL]: response }),
      publisher: { sendText: async (text) => { calls.push(text); return { ok: true, confirmation: 'confirmed', mode: 'text' }; } },
    });
    assert.equal(result.mode, 'text', label);
    assert.equal(calls.length, 1, label);
    assert.equal(logs.length, 2, label);
    assert.ok(logs[0].startsWith('[zhihu] 封面图片下载失败：'), label);
  }
});

test('unconfirmed image delivery never commits sent state', async () => {
  for (const publisher of [
    { deliverDigest: async () => ({ ok: false, confirmation: 'failed' }) },
    { deliverDigest: async () => ({ ok: true }) },
    { deliverDigest: async () => ({ confirmation: 'confirmed' }) },
    { deliverDigest: async () => ({ ok: true, confirmation: 'pending' }) },
  ]) {
    const dir = await temp();
    const source = normalizeSource({ type: 'user', id: 'reader', limit: 2, summary: true });
    const fetch = routeFetch({ [apiUrl(source)]: () => jsonResponse(coverApi()), [COVER_URL]: imageResponse });
    const result = await runOnce(baseConfig(dir, [source], { delivery: 'image', onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '6789' } }), {
      fetch, publisher, summaryCallback: async ({ title }) => '摘要：' + title,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'publish-failed');
    await assert.rejects(access(join(dir, 'state.json')), { code: 'ENOENT' });
  }
});

test('image delivery requires a recipient before any cover download or module import', async () => {
  const fetches = [];
  await assert.rejects(deliver([{ ...datedItems[0], cover: COVER_URL }], imageConfig({}), {
    fetch: routeFetch({ [COVER_URL]: imageResponse }, fetches),
  }), { code: ErrorCodes.CONFIG });
  assert.equal(fetches.length, 0);
});

test('真实共享包契约哨兵：缺失、null 和空白 publishedAt 均校验通过并显示未知', async (t) => {
  const moduleUrl = process.env.DSH_DIGEST_DELIVERY_MODULE || 'file:///root/dsh工作区/dsh-digest-delivery/src/index.js';
  let sharedDelivery;
  let validateDigest;
  try {
    sharedDelivery = await import(moduleUrl);
    ({ validateDigest } = await import(new URL('./validation.js', moduleUrl)));
  } catch {
    t.skip('真实共享包模块无法解析');
    return;
  }

  const source = { name: '契约哨兵来源', key: 'contract:sentinel' };
  const digest = buildDigest([
    { title: '缺失日期', source, summary: '摘要', url: 'https://www.zhihu.com/question/contract-missing' },
    { title: '空日期', publishedAt: null, source, summary: '摘要', url: 'https://www.zhihu.com/question/contract-null' },
    { title: '空白日期', publishedAt: '   ', source, summary: '摘要', url: 'https://www.zhihu.com/question/contract-blank' },
  ], { now: new Date('2026-12-07T06:00:00Z') });

  assert.equal(typeof validateDigest, 'function');
  assert.doesNotThrow(() => validateDigest(digest));
  assert.equal(typeof sharedDelivery.formatDigestText, 'function', '真实共享包必须导出文本渲染入口 formatDigestText');
  const text = sharedDelivery.formatDigestText(digest);
  assert.equal(text.match(/发布时间：未知/g)?.length, 3);
  assert.equal(typeof sharedDelivery.displayPublishedAt, 'function');
  assert.equal(sharedDelivery.UNKNOWN_PUBLISHED_AT, '未知');
});
