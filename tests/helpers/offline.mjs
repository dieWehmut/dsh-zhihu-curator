import { readFile } from 'node:fs/promises';
const fixtureUrl = (name) => new URL(`../fixtures/${name}`, import.meta.url);
export const fixture = (name) => readFile(fixtureUrl(name), 'utf8');
export function jsonResponse(value, init = {}) {
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  return new Response(body, { status: init.status ?? 200, headers: { 'content-type': 'application/json', ...init.headers } });
}
export function routeFetch(routes, log = []) {
  return async (url, options = {}) => {
    log.push({ url: String(url), options });
    const route = routes[String(url)];
    if (!route) throw new Error('Unexpected network route: ' + String(url));
    const value = typeof route === 'function' ? await route(options) : route;
    return typeof value === 'number' ? jsonResponse({ error: 'fixture HTTP error' }, { status: value }) : value;
  };
}
export const baseConfig = (directory, sources, extra = {}) => ({
  sources, statePath: directory + '/state.json', interval: 60000,
  timeoutMs: 100, retries: 0, retryDelayMs: 0,
  ...extra,
});
