import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, routeFetch, jsonResponse, baseConfig } from './helpers/offline.mjs';
import { runOnce } from '../lib/curator.mjs';
import { normalizeSource, apiUrl } from '../lib/sources.mjs';
import { mountCurator } from '../lib/host.mjs';
import { fetchAll } from '../lib/fetcher.mjs';

const temp = () => mkdtemp(join(tmpdir(), 'zhihu-lifecycle-'));
const source = normalizeSource({ type: 'user', id: 'reader' });
const good = async () => routeFetch({ [apiUrl(source)]: jsonResponse(await fixture('api.json')) });

test('one failed source blocks delivery and does not write state', async () => {
  const dir = await temp();
  const sources = [source, normalizeSource({ type: 'topic', id: 99 })];
  const fetch = routeFetch({ [apiUrl(source)]: jsonResponse(await fixture('api.json')), [apiUrl(sources[1])]: jsonResponse({}, { status: 403 }) });
  let sent = 0;
  const result = await runOnce(baseConfig(dir, sources), { fetch, onebotFetch: async () => { sent++; return jsonResponse({ status: 'ok' }); }, onebot: {} });
  assert.equal(result.reason, 'fetch-failed'); assert.equal(sent, 0);
  await assert.rejects(access(join(dir, 'state.json')), { code: 'ENOENT' });
});

test('publish rejection does not mark sent; next attempt can retry', async () => {
  const dir = await temp();
  const failed = await runOnce(baseConfig(dir, [source], { onebot: { groupId: '1' } }), { fetch: await good(), onebotFetch: async () => jsonResponse({ status: 'failed', retcode: 1 }) });
  assert.equal(failed.ok, false); assert.equal(failed.reason, 'publish-failed');
  await assert.rejects(access(join(dir, 'state.json')), { code: 'ENOENT' });
  const result = await runOnce(baseConfig(dir, [source], { onebot: { groupId: '1' } }), { fetch: await good(), onebotFetch: async () => jsonResponse({ status: 'ok', retcode: 0, data: { message_id: 1 } }) });
  assert.equal(result.ok, true); assert.equal(result.count, 2);
});

test('dry run returns preview without write or delivery', async () => {
  const dir = await temp(); let called = 0;
  const result = await runOnce(baseConfig(dir, [source], { dryRun: true }), { fetch: await good(), publisher: { sendText: async () => { called++; } } });
  assert.equal(result.dryRun, true); assert.equal(called, 0);
  await assert.rejects(access(join(dir, 'state.json')), { code: 'ENOENT' });
});

test('multi-source limits and per-source summary flags are honored', async () => {
  const dir = await temp();
  const column = normalizeSource({ type: 'column', id: 'offline', limit: 1, summary: false });
  const routes = {
    [apiUrl(source)]: jsonResponse(await fixture('api.json')),
    [apiUrl(column)]: jsonResponse(await fixture('article.json')),
  };
  const callbackTitles = [];
  const result = await runOnce(baseConfig(dir, [source, column], { dryRun: true }), { fetch: routeFetch(routes), summaryCallback: async ({ title }) => { callbackTitles.push(title); return 'callback'; } });
  assert.equal(result.count, 3); assert.equal(callbackTitles.length, 2);
  assert.equal(result.items[2].summary, '确定边界、构造样例、验证失败路径。');
});

test('Cordis mount disposes timer/tool and rejects overlapping run', async () => {
  const dir = await temp();
  const registered = []; let unregister = 0; let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const ctx = { credentials: { resolve: async () => '' }, tools: { register(tool) { registered.push(tool); return () => { unregister++; }; } }, effect(fn) { this.dispose = fn(); } };
  const dispose = mountCurator(ctx, baseConfig(dir, [{ type: 'user', id: 'reader', summary: true }], { expose: true, interval: 1000 }), { fetchAll: async (sources, config, { signal }) => { const result = await fetchAll(sources, config, { fetch: await good(), signal }); await pending; return result; }, dryRun: true });
  assert.equal(registered.length, 1);
  
  const active = registered[0].execute({ dryRun: true }, { signal: undefined, summaryCallback: undefined });
  // This invocation is local and never contacts a real network.
  assert.equal(active instanceof Promise, true);
  
  await new Promise((resolve) => setImmediate(resolve));
  const overlap = await registered[0].execute({ dryRun: true }, {});
  assert.equal(overlap.ok, false);
  assert.equal(overlap.code, 'BUSY');
  assert.equal(overlap.message, '已有知乎任务正在运行');
  release();
  const value = await active;
  assert.equal(value.ok, true);
  await dispose();
  assert.equal(unregister, 1);
});

test('Cordis disposal aborts an active run and unregisters the tool', async () => {
  const dir = await temp();
  const registered = [];
  let unregister = 0;
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  const ctx = { tools: { register(tool) { registered.push(tool); return () => { unregister++; }; } } };
  const dispose = mountCurator(ctx, baseConfig(dir, [{ type: 'user', id: 'reader' }], { expose: true }), {
    fetchAll: async (sources, config, { signal }) => {
      started();
      return await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const active = registered[0].execute({ dryRun: true }, {});
  await running;
  await dispose();
  assert.deepEqual(await active, { ok: false, code: 'ABORTED', message: '任务已取消' });
  assert.equal(unregister, 1);
});
