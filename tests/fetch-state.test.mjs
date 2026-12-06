import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, routeFetch, jsonResponse, baseConfig } from './helpers/offline.mjs';
import { normalizeSource, apiUrl } from '../lib/sources.mjs';
import { fetchSource, fetchAll, resolveCookie } from '../lib/fetcher.mjs';
import { readState, filterFresh, markSent, commitState } from '../lib/state.mjs';

test('fetch retries transient failure without leaking optional cookie to results', async () => {
  const source = normalizeSource({ type: 'user', id: 'reader', limit: 2 });
  let calls = 0;
  const routes = { [apiUrl(source)]: async () => ++calls === 1 ? jsonResponse({}, { status: 503 }) : jsonResponse(await fixture('api.json')) };
  const log = [];
  const result = await fetchSource(source, { timeoutMs: 100, retries: 1, retryDelayMs: 0, maxBytes: 1_000_000 }, { fetch: routeFetch(routes, log), cookie: 'fixture-not-a-real-credential' });
  assert.equal(calls, 2);
  assert.equal(result.items.length, 2);
  assert.equal(log[0].options.headers.cookie, 'fixture-not-a-real-credential');
  assert.equal(JSON.stringify(result).includes('fixture-not-a-real-credential'), false);
});

test('HTML fallback works for API HTTP 404', async () => {
  const source = normalizeSource({ type: 'user', id: 'reader', limit: 2 });
  const result = await fetchSource(source, { timeoutMs: 100, retries: 0, retryDelayMs: 0, maxBytes: 1_000_000 }, { fetch: routeFetch({ [apiUrl(source)]: async () => new Response(await fixture('source.html'), { status: 404, headers: { 'content-type': 'text/html' } }) }) });
  assert.equal(result.fallback, 'html');
  assert.equal(result.items.length, 2);
});

test('four isolated sources fetch in one pass', async () => {
  const sources = [normalizeSource({ type: 'user', id: 'reader' }), normalizeSource({ type: 'column', id: 'offline' }), normalizeSource({ type: 'question', id: 42 }), normalizeSource({ type: 'topic', id: 99 })];
  const routes = Object.fromEntries(sources.map((source, index) => [apiUrl(source), jsonResponse({ data: [{ id: 10 + index, type: index === 1 ? 'article' : index === 2 ? 'question' : 'answer', title: 'fixture', question: index === 1 || index === 2 ? undefined : { id: 20 + index, title: 'fixture' }, excerpt: 'offline' }] })]));
  const result = await fetchAll(sources, { timeoutMs: 100, retries: 0, retryDelayMs: 0, maxBytes: 1_000_000 }, { fetch: routeFetch(routes) });
  assert.equal(result.failures.length, 0);
  assert.equal(result.items.length, 4);
});

test('state dedupes duplicates in batch and persists only sent IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhihu-state-'));
  const file = join(dir, 'nested', 'state.json');
  const initial = await readState(file);
  const items = [{ id: 'answer:1' }, { id: 'answer:1' }, { url: 'https://www.zhihu.com/question/1/answer/2' }];
  assert.deepEqual(filterFresh(items, initial).fresh.map((item) => item.id ?? 'answer:2'), ['answer:1', 'answer:2']);
  await commitState(file, (state) => markSent(state, items));
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored.sent, ['answer:1', 'answer:2']);
  assert.equal(filterFresh(items, await readState(file)).fresh.length, 0);
  await assert.rejects(readFile(file + '.lock'), { code: 'ENOENT' });
});

test('cookie supports a name/reference, never config value', async () => {
  assert.equal(await resolveCookie({ cookieEnv: 'OFFLINE_COOKIE', cookieRef: '' }, { env: { OFFLINE_COOKIE: 'local-secret' } }), 'local-secret');
  assert.equal(await resolveCookie({ cookieEnv: '', cookieRef: 'ref:local' }, { credentialReader: async () => 'ref-secret' }), 'ref-secret');
  assert.equal(await resolveCookie({ cookieEnv: '', cookieRef: '' }, {}), '');
});
