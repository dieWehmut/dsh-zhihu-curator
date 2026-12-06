import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ErrorCodes, ZhihuError, safeError } from './errors.mjs';
import { contentIdentity } from './sources.mjs';

export const emptyState = () => ({ version: 1, sent: [], lastRunAt: null, lastSuccessAt: null, failures: {}, sources: {} });

function normalizeState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ZhihuError(ErrorCodes.STATE, '去重状态必须是对象');
  if (value.version !== undefined && value.version !== 1) throw new ZhihuError(ErrorCodes.STATE, '不支持的去重状态版本');
  const sent = Array.isArray(value.sent) ? [...new Set(value.sent.filter((id) => typeof id === 'string' && id))] : [];
  const failures = value.failures && typeof value.failures === 'object' && !Array.isArray(value.failures) ? Object.fromEntries(Object.entries(value.failures).filter(([key, v]) => typeof key === 'string' && typeof v?.message === 'string').map(([key, v]) => [key, { message: v.message.slice(0, 240), count: Number.isSafeInteger(v.count) ? Math.min(v.count, 1_000_000) : 1, at: typeof v.at === 'string' ? v.at : null }])) : {};
  return { ...emptyState(), sent, lastRunAt: typeof value.lastRunAt === 'string' ? value.lastRunAt : null, lastSuccessAt: typeof value.lastSuccessAt === 'string' ? value.lastSuccessAt : null, failures, sources: value.sources && typeof value.sources === 'object' && !Array.isArray(value.sources) ? value.sources : {} };
}

export async function readState(file) {
  try { return normalizeState(JSON.parse(await readFile(file, 'utf8'))); }
  catch (error) {
    if (error?.code === 'ENOENT') return emptyState();
    if (error instanceof ZhihuError) throw error;
    throw new ZhihuError(ErrorCodes.STATE, `无法读取去重状态：${safeError(error)}`, { cause: error });
  }
}

export function filterFresh(items, state) {
  const sent = new Set(state.sent); const seen = new Set(); const fresh = []; const duplicates = [];
  for (const item of items) {
    const id = contentIdentity(item);
    if (!id || sent.has(id) || seen.has(id)) { if (id) duplicates.push(item); continue; }
    seen.add(id); fresh.push(item);
  }
  return { fresh, duplicates };
}

export function markSent(state, items, { maxSent = 10_000, now = new Date(), failedSources = [], fetchedSources = [], noContent = false } = {}) {
  const ids = items.map(contentIdentity).filter(Boolean);
  const failures = { ...state.failures };
  for (const key of fetchedSources) delete failures[key];
  for (const key of failedSources) {
    const previous = failures[key];
    failures[key] = { message: typeof key === 'string' ? '抓取未完成，将在下轮重试' : '失败', count: (previous?.count ?? 0) + 1, at: now.toISOString() };
  }
  const sources = { ...state.sources };
  for (const key of fetchedSources) sources[key] = { at: now.toISOString(), status: noContent ? 'no-content' : 'ok' };
  return { ...state, sent: [...new Set([...state.sent, ...ids])].slice(-maxSent), lastRunAt: now.toISOString(), lastSuccessAt: ids.length > 0 && failedSources.length === 0 ? now.toISOString() : state.lastSuccessAt, failures, sources };
}

export async function commitState(file, update, options = {}) {
  const directory = dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let lock;
  const lockPath = `${file}.lock`;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) { throw new ZhihuError(ErrorCodes.BUSY, '已有状态提交正在运行，下轮再试', { cause: error }); }
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const previous = await readState(file);
    const next = normalizeState(typeof update === 'function' ? update(previous) : update);
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(next, null, 2) + '\n', 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, file);
    return next;
  } catch (error) {
    try { await unlink(temp); } catch {}
    if (error instanceof ZhihuError) throw error;
    throw new ZhihuError(ErrorCodes.STATE, `无法写入去重状态：${safeError(error)}`, { cause: error });
  } finally { await lock?.close(); try { await unlink(lockPath); } catch {} }
}
