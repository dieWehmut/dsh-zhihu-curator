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
import { buildDigest } from '../lib/publisher.mjs';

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
  const onebotFetch = async (url, options) => { calls.push({ url: String(url), body: JSON.parse(options.body) }); return jsonResponse({ status: 'ok', retcode: 0 }); };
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
  await writeFile(modulePath, 'export async function deliverDigest(digest, options) { globalThis.__pdfTest = { digest, options }; return { delivered: true, mode: options.mode }; }');
  const { config, ...deps } = await dependencies();
  const result = await runOnce(baseConfig(dir, config.sources, { delivery: 'pdf', pdf: { module: pathToFileURL(modulePath).href }, onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '6789' } }), { ...deps, env: { DSH_DIGEST_DELIVERY_MODULE: 'file:///must-not-override.mjs' } });
  assert.equal(result.delivered, true);
  assert.equal(globalThis.__pdfTest.options.mode, 'pdf');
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
    ['pdf', { deliverDigest: async () => ({ delivered: false }) }],
  ]) {
    const result = await runOnce(baseConfig(dir, config.sources, { delivery, onebot: { endpoint: 'http://127.0.0.1:3000', groupId: '6789' } }), { ...deps, publisher });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'publish-failed');
    await assert.rejects(access(join(dir, 'state.json')), { code: 'ENOENT' });
  }
});
