import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitState, emptyState, filterFresh, markSent, readState } from '../lib/state.mjs';
import { ErrorCodes } from '../lib/errors.mjs';

const directory = () => mkdtemp(join(tmpdir(), 'zhihu-state-test-'));
const fixedNow = new Date('2026-12-06T00:00:00.000Z');

test('missing state is empty and malformed state is never silently replaced', async () => {
  const dir = await directory();
  const file = join(dir, 'state.json');
  assert.deepEqual(await readState(file), emptyState());
  for (const [content, match] of [['{', /读取去重状态/], ['[]', /必须是对象/], ['{"version":2}', /不支持/]]) {
    await writeFile(file, content);
    await assert.rejects(readState(file), { code: ErrorCodes.STATE, message: match });
    assert.equal(await readFile(file, 'utf8'), content);
    await assert.rejects(commitState(file, emptyState()), { code: ErrorCodes.STATE });
    assert.equal(await readFile(file, 'utf8'), content);
  }
});

test('state normalizes duplicate entries and invalid failure counts safely', async () => {
  const dir = await directory();
  const file = join(dir, 'state.json');
  await writeFile(file, JSON.stringify({ version: 1, sent: ['answer:1', 'answer:1', '', 42], failures: {
    good: { message: 'ok', count: -5 }, invalid: { count: 2 },
  } }));
  const state = await readState(file);
  assert.deepEqual(state.sent, ['answer:1']);
  assert.equal(state.failures.good.count, -5);
  assert.equal('invalid' in state.failures, false);
  const next = await commitState(file, (current) => ({ ...current, sent: [...current.sent, 'answer:1', 'answer:2'] }));
  assert.deepEqual(next.sent, ['answer:1', 'answer:2']);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('markSent records partial failures without advancing success or committing empty content', () => {
  const previous = { ...emptyState(), sent: ['answer:old'], failures: {
    'user:good': { message: 'old', count: 2 },
    'user:bad': { message: 'old', count: 3 },
  } };
  const next = markSent(previous, [{ id: 'answer:new' }], {
    fetchedSources: ['user:good'], failedSources: ['user:bad'], maxSent: 100, now: fixedNow,
  });
  assert.deepEqual(next.sent, ['answer:old', 'answer:new']);
  assert.equal(next.failures['user:good'], undefined);
  assert.equal(next.failures['user:bad'].count, 4);
  assert.equal(next.sources['user:good'].status, 'ok');
  assert.equal(next.lastSuccessAt, previous.lastSuccessAt);
  const success = markSent(next, [{ id: 'answer:delivered' }], { fetchedSources: ['user:good'], now: fixedNow });
  assert.equal(success.lastSuccessAt, fixedNow.toISOString());
  const noContent = markSent(next, [], { fetchedSources: ['user:good'], noContent: true, now: new Date('2026-12-06T01:00:00.000Z') });
  assert.deepEqual(noContent.sent, next.sent);
  assert.equal(noContent.sources['user:good'].status, 'no-content');
  assert.equal(noContent.lastSuccessAt, next.lastSuccessAt);
  assert.deepEqual(filterFresh([{ id: 'answer:new' }, { id: 'answer:fresh' }, { id: 'answer:fresh' }], next).fresh, [{ id: 'answer:fresh' }]);
});

test('state commits atomically and a held lock blocks without changing content', async () => {
  const dir = await directory();
  const file = join(dir, 'nested', 'state.json');
  const lock = join(dir, 'nested', 'state.json.lock');
  await mkdir(dir + '/nested');
  await writeFile(lock, 'offline test lock', { flag: 'wx', mode: 0o600 });
  await assert.rejects(commitState(file, emptyState()), { code: ErrorCodes.BUSY });
  assert.equal(await readFile(lock, 'utf8'), 'offline test lock');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const otherDir = await directory();
  const otherFile = join(otherDir, 'state.json');
  const saved = await commitState(otherFile, { sent: ['answer:one'] });
  const before = await readFile(otherFile, 'utf8');
  await writeFile(otherFile + '.lock', 'held');
  await assert.rejects(commitState(otherFile, { sent: ['answer:two'] }), { code: ErrorCodes.BUSY });
  assert.equal(await readFile(otherFile, 'utf8'), before);
  assert.deepEqual(saved.sent, ['answer:one']);
});
