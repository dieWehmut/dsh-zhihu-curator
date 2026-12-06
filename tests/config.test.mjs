import test from 'node:test';
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { Config, defaultConfig, resolveConfig } from '../lib/config.mjs';
import { ErrorCodes } from '../lib/errors.mjs';

test('empty configuration is inert and schema defaults resolve', () => {
  const config = resolveConfig();
  assert.deepEqual(config.sources, []);
  assert.equal(config.enabled, false);
  assert.equal(config.expose, false);
  assert.equal(config.dryRun, false);
  assert.equal(config.summary.provider, 'off');
  assert.ok(isAbsolute(config.statePath));
  assert.notStrictEqual(config.summary, defaultConfig.summary);
  const schemaConfig = Config({ summary: {}, onebot: {}, pdf: {} });
  assert.equal(schemaConfig.summary.provider, 'off');
  assert.equal(schemaConfig.onebot.groupId, '');
  assert.equal(schemaConfig.pdf.module, '');
  assert.equal(schemaConfig.sources.length, 0);
});

test('configuration trims IDs and validates numeric, delivery and recipient fields', () => {
  const config = resolveConfig({ deliveryMode: 'pdf', intervalMs: 1000, dryRun: true, onebot: { groupId: ' 123 ' }, pdf: { module: 'dsh-digest-delivery' } });
  assert.equal(config.delivery, 'pdf');
  assert.equal(config.onebot.groupId, '123');
  for (const [raw, match] of [
    [null, /配置必须是对象/],
    [{ onebot: [] }, /onebot 必须是对象/],
    [{ interval: 999 }, /interval/],
    [{ interval: 1_000, intervalMs: 1_000 }, /只能设置一个/],
    [{ retries: -1 }, /retries/],
    [{ maxBytes: 1 }, /maxBytes/],
    [{ maxSent: 99 }, /maxSent/],
    [{ delivery: 'html' }, /delivery/],
    [{ dryRun: 'yes' }, /dryRun/],
    [{ onebot: { groupId: '1', userId: '2' } }, /只能选择一个/],
    [{ onebot: { groupId: 'not-an-id' } }, /QQ 数字 ID/],
    [{ onebot: { endpoint: 'https://example.invalid/' } }, /回环 HTTP URL/],
    [{ enabled: true }, /groupId 或 userId/],
  ]) assert.throws(() => resolveConfig(raw), { code: ErrorCodes.CONFIG, message: match });
});

test('direct credentials and unsafe summary endpoints are rejected before I/O', () => {
  for (const raw of [
    { cookie: 'offline-secret' },
    { onebot: { token: 'offline-secret' } },
    { summary: { apiKey: 'offline-secret' } },
    { sources: [{ type: 'user', id: 'reader', headers: { cookie: 'offline-secret' } }] },
  ]) {
    assert.throws(() => resolveConfig(raw), (error) => error.code === ErrorCodes.CONFIG && !String(error).includes('offline-secret'));
  }
  for (const baseUrl of ['not a url', 'http://example.invalid/v1']) {
    assert.throws(() => resolveConfig({ summary: { provider: 'http', model: 'offline', baseUrl } }), { code: ErrorCodes.CONFIG });
  }
  assert.throws(() => resolveConfig({ summary: { provider: 'http', baseUrl: 'http://127.0.0.1:1234/v1' } }), { code: ErrorCodes.CONFIG });
  assert.throws(() => resolveConfig({ pdf: { module: 'https://example.invalid/module.js' } }), /pdf.module/);
  const config = resolveConfig({ summary: { provider: 'http', model: 'offline', baseUrl: 'http://127.0.0.1:1234/v1', apiKeyEnv: 'OFFLINE_KEY' } });
  assert.equal(config.summary.apiKeyEnv, 'OFFLINE_KEY');
  assert.equal('apiKey' in config.summary, false);
});
