import { resolveConfig, Config } from './config.mjs';
import { createCurator, runOnce } from './curator.mjs';
import { safeError } from './errors.mjs';

export const name = 'dsh-zhihu-curator';
export const inject = Object.freeze(['tools', 'credentials']);
export { Config };

const output = { schema: { type: 'object', properties: { ok: { type: 'boolean' }, dryRun: { type: 'boolean' }, skipped: { type: 'boolean' }, reason: { type: 'string' }, code: { type: 'string' }, message: { type: 'string' }, duplicates: { type: 'integer' }, fetched: { type: 'integer' }, fresh: { type: 'integer' }, count: { type: 'integer' }, ids: { type: 'array', items: { type: 'string' } } }, required: ['ok'] } };

function summary(result) {
  return { ok: result.ok, ...Object.fromEntries(['code','message','dryRun','skipped','reason','fetched','fresh','duplicates','count','ids'].map((key) => [key, result[key]]).filter(([, value]) => value !== undefined)) };
}

/** All resources belong to the plugin effect; repeated ticks never overlap. */
export function mountCurator(ctx, rawConfig = {}, dependencies = {}) {
  const config = resolveConfig(rawConfig);
  const lifetime = new AbortController();
  const logger = dependencies.logger ?? console;
  const resolveCredential = async (ref) => {
    try {
      if (!ctx.credentials?.resolve) return '';
      const value = await ctx.credentials.resolve(ref);
      return typeof value === 'string' ? value : typeof value?.value === 'string' ? value.value : '';
    } catch { return ''; }
  };
  const service = createCurator(config, {
    resolveCredential, env: dependencies.env ?? {}, logger,
    ...dependencies,
  });
  let active;
  let timer;
  const disposers = [];
  async function exclusive(callerSignal, operation) {
    if (active) return { ok: false, code: 'BUSY', message: '已有知乎任务正在运行' };
    const signal = callerSignal ? AbortSignal.any([lifetime.signal, callerSignal]) : lifetime.signal;
    if (signal.aborted) return { ok: false, code: 'ABORTED', message: '任务已取消' };
    const task = Promise.resolve().then(() => operation(signal));
    active = task;
    try { return await task; }
    catch (error) {
      if (signal.aborted) return { ok: false, code: 'ABORTED', message: '任务已取消' };
      return { ok: false, code: error.code ?? 'PROCESS', message: safeError(error, '操作失败') };
    } finally { active = undefined; }
  }
  async function dispose() {
    lifetime.abort(); clearInterval(timer);
    for (const unregister of disposers.splice(0).reverse()) await unregister();
    await active?.catch(() => {});
  }
  try {
    if (config.expose) {
      disposers.push(ctx.tools.register({
        name: 'zhihu_curator_run',
        description: '抓取知乎公开内容并生成摘要。默认 dryRun=true：不发送、不写状态；仅在用户明确要求投递时才传 dryRun=false。',
        parameters: { type: 'object', properties: { dryRun: { type: 'boolean', default: true } }, additionalProperties: false },
        output,
        execute: (args, exec = {}) => exclusive(exec.signal, (signal) => service.run({ dryRun: args?.dryRun !== false, signal })).then(summary),
      }));
    }
  } catch (error) { for (const dispose of disposers.reverse()) dispose(); throw error; }
  if (config.enabled) {
    timer = setInterval(async () => {
      const result = await exclusive(lifetime.signal, (signal) => service.run({ signal }));
      if (!lifetime.signal.aborted && !result.ok) logger.warn?.(`知乎定时任务：${result.code}`);
    }, config.interval);
    timer.unref();
  }
  return dispose;
}

export function apply(ctx, config = {}, dependencies = {}) {
  return ctx.effect(() => mountCurator(ctx, config, dependencies));
}
