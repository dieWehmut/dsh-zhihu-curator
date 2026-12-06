import { resolveConfig } from './config.mjs';
import { ErrorCodes, ZhihuError, safeError } from './errors.mjs';
import { fetchAll } from './fetcher.mjs';
import { readState, filterFresh, markSent, commitState } from './state.mjs';
import { summarize } from './summary.mjs';
import { deliver } from './publisher.mjs';

/** Fetch -> dedupe -> summarize -> confirmed delivery -> atomic dedupe commit. */
export async function runOnce(rawConfig, dependencies = {}) {
  const config = rawConfig?.sources && rawConfig?.statePath && rawConfig?.maxSent && rawConfig?.onebot && rawConfig?.pdf && rawConfig?.summary ? rawConfig : resolveConfig(rawConfig);
  const { signal } = dependencies;
  signal?.throwIfAborted();
  if (!config.sources.length) return { ok: true, skipped: true, reason: 'no-sources', fetched: 0, fresh: 0, count: 0, ids: [] };
  const { items, failures } = await (dependencies.fetchAll ?? fetchAll)(config.sources, config, {
    fetch: dependencies.fetch, signal, env: dependencies.env,
    readFile: dependencies.readFile, credentialReader: dependencies.resolveCredential,
    logger: dependencies.logger,
  });
  if (failures.length) {
    dependencies.logger?.warn?.(`[zhihu] 抓取失败 ${failures.length}/${config.sources.length}，本轮不发送`);
    return { ok: false, skipped: true, reason: 'fetch-failed', code: ErrorCodes.FETCH, fetched: items.length, fresh: 0, count: 0, ids: [], failures: failures.map(({ source }) => ({ source })) };
  }
  const state = await (dependencies.readState ?? readState)(config.statePath);
  const { fresh, duplicates } = (dependencies.filterFresh ?? filterFresh)(items, state);
  if (!fresh.length) return { ok: true, skipped: true, reason: 'no-new-content', fetched: items.length, fresh: 0, duplicates: duplicates.length, count: 0, ids: [] };
  const summarized = await (dependencies.summarize ?? summarize)(fresh, config.summary, {
    callback: dependencies.summaryCallback, signal, logger: dependencies.logger,
    httpFetch: dependencies.summaryFetch, env: dependencies.env,
    apiKey: config.summary.apiKeyEnv ? dependencies.env?.[config.summary.apiKeyEnv] ?? await dependencies.resolveCredential?.(config.summary.apiKeyEnv) : undefined,
    summaryEnabled: true,
  });
  const dryRun = dependencies.dryRun ?? config.dryRun;
  if (dryRun) return { ok: true, dryRun: true, skipped: false, fetched: items.length, fresh: fresh.length, count: summarized.length, ids: summarized.map((item) => item.id), items: summarized };
  let token = '';
  if (config.onebot.tokenEnv) {
    token = dependencies.env?.[config.onebot.tokenEnv] ?? await dependencies.resolveCredential?.(config.onebot.tokenEnv);
    if (!token) throw new ZhihuError(ErrorCodes.CONFIG, 'OneBot token 凭证不可用');
  }
  let published;
  try {
    published = await deliver(summarized, config, {
      signal, token, env: dependencies.env, publisher: dependencies.publisher,
      onebotFetch: dependencies.onebotFetch, now: dependencies.now,
      // Image mode downloads the cover with the same fetch and logs fallbacks through the same logger.
      fetch: dependencies.fetch, logger: dependencies.logger,
    });
  } catch (error) {
    return { ok: false, skipped: true, reason: 'publish-failed', code: ErrorCodes.PUBLISH, message: safeError(error, '推送失败，未标记已读'), fetched: items.length, fresh: fresh.length, count: 0, ids: [] };
  }
  // Once delivery is confirmed, finish the commit even if the caller's signal was aborted.
  await (dependencies.commitState ?? commitState)(config.statePath, (current) => markSent(current, summarized, {
    maxSent: config.maxSent, fetchedSources: config.sources.map((source) => source.key),
  }));
  return { ok: true, skipped: false, fetched: items.length, fresh: fresh.length, count: summarized.length, ids: summarized.map((item) => item.id), delivered: published.delivered, digest: published.digest, delivery: published };
}

export function createCurator(rawConfig = {}, dependencies = {}) {
  const config = resolveConfig(rawConfig);
  return Object.freeze({ config, run: (options = {}) => runOnce(config, { ...dependencies, ...options }) });
}
