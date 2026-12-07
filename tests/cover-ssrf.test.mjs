import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadCover, blockedAddress, MAX_COVER_REDIRECTS } from '../lib/fetcher.mjs';
import { routeFetch } from './helpers/offline.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
const COVER_URL = 'https://pic1.zhimg.com/cover-1001.png';
const imageResponse = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
const redirectTo = (location, status = 302) => new Response(null, { status, headers: { location } });
const config = { timeoutMs: 100 };
const collector = () => { const logs = []; return { logs, logger: { warn: (message) => logs.push(String(message)) } }; };

test('blockedAddress blocks loopback, private, link-local, CGNAT, multicast and reserved literals', () => {
  for (const ip of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '192.0.0.1', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::',
    'fc00::1', 'fd00::1', 'fe80::1', 'fec0::1', 'ff02::1', '2001:db8::1', '100::1',
  ]) assert.ok(blockedAddress(ip), ip + ' must be blocked');
  for (const ip of ['8.8.8.8', '1.1.1.1', '123.6.124.14', '100.128.0.1', '172.32.0.1', '::ffff:8.8.8.8', '2606:4700:4700::1111']) {
    assert.equal(blockedAddress(ip), null, ip + ' must stay allowed');
  }
  assert.equal(blockedAddress('pic1.zhimg.com'), null);
});

test('downloadCover refuses private literals and obfuscated forms before any fetch', async () => {
  for (const url of [
    'http://127.0.0.1/a.png', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/a.png',
    'http://192.168.1.1/a.png', 'http://172.16.0.1/a.png', 'http://100.64.0.1/a.png',
    'http://[::1]/a.png', 'http://[fd00::1]/a.png', 'http://[fe80::1]/a.png', 'http://[::ffff:169.254.169.254]/a.png',
    'http://2130706433/a.png', 'http://0177.0.0.1/a.png', 'http://0x7f.1/a.png', 'http://127.1/a.png',
    'http://example.com@127.0.0.1/a.png',
  ]) {
    const fetches = []; const { logs, logger } = collector();
    const image = await downloadCover(url, config, { fetch: routeFetch({}, fetches), logger });
    assert.equal(image, null, url);
    assert.equal(fetches.length, 0, url + ' must not be fetched');
    assert.equal(logs.length, 1, url);
    assert.ok(logs[0].startsWith('[zhihu] 封面图片下载失败：'), logs[0]);
  }
});

test('downloadCover refuses non-http protocols', async () => {
  for (const url of ['file:///etc/passwd', 'ftp://127.0.0.1/a.png', 'data:image/png;base64,iVBORw0KGgo=']) {
    const fetches = []; const { logger } = collector();
    assert.equal(await downloadCover(url, config, { fetch: routeFetch({}, fetches), logger }), null, url);
    assert.equal(fetches.length, 0, url);
  }
});

test('downloadCover refuses hostnames that resolve into private ranges', async () => {
  for (const records of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '169.254.169.254', family: 4 }],
    [{ address: '10.1.2.3', family: 4 }],
    [{ address: '::1', family: 6 }],
    [{ address: '123.6.124.14', family: 4 }, { address: '10.1.2.3', family: 4 }],
  ]) {
    const fetches = []; const { logs, logger } = collector();
    const image = await downloadCover(COVER_URL, config, { fetch: routeFetch({ [COVER_URL]: imageResponse }, fetches), lookup: async () => records, logger });
    assert.equal(image, null, JSON.stringify(records));
    assert.equal(fetches.length, 0);
    assert.ok(logs[0].includes('解析到内网或保留地址'), logs[0]);
  }
});

test('downloadCover downloads when every resolved record is public', async () => {
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, config, {
    fetch: routeFetch({ [COVER_URL]: imageResponse }, fetches),
    lookup: async () => [{ address: '123.6.124.14', family: 4 }, { address: '2606:4700::1', family: 6 }], logger,
  });
  assert.ok(Buffer.isBuffer(image));
  assert.equal(fetches.length, 1);
  assert.equal(logs.length, 0);
});

test('downloadCover reports DNS failures without fetching', async () => {
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, config, {
    fetch: routeFetch({ [COVER_URL]: imageResponse }, fetches),
    lookup: async () => { const error = new Error('getaddrinfo ENOTFOUND pic1.zhimg.com'); error.code = 'ENOTFOUND'; throw error; }, logger,
  });
  assert.equal(image, null);
  assert.equal(fetches.length, 0);
  assert.ok(logs[0].includes('域名无法解析'), logs[0]);
});

test('downloadCover validates every redirect hop and never follows one into a private range', async () => {
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, config, {
    fetch: routeFetch({ [COVER_URL]: redirectTo('http://169.254.169.254/latest/meta-data/') }, fetches), logger,
  });
  assert.equal(image, null);
  assert.equal(fetches.length, 1, 'only the first hop is requested');
  assert.ok(logs[0].includes('169.254.0.0/16'), logs[0]);
});

test('downloadCover refuses a redirect to a non-http protocol', async () => {
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, config, { fetch: routeFetch({ [COVER_URL]: redirectTo('file:///etc/passwd') }, fetches), logger });
  assert.equal(image, null);
  assert.equal(fetches.length, 1);
  assert.ok(logs[0].includes('重定向地址协议不受支持'), logs[0]);
});

test('downloadCover follows a public redirect and downloads the final image', async () => {
  const second = 'https://pic2.zhimg.com/cover-2.png';
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, config, { fetch: routeFetch({ [COVER_URL]: redirectTo(second), [second]: imageResponse }, fetches), logger });
  assert.ok(Buffer.isBuffer(image));
  assert.deepEqual(fetches.map(({ url }) => url), [COVER_URL, second]);
  assert.equal(logs.length, 0);
});

test('downloadCover stops after MAX_COVER_REDIRECTS hops', async () => {
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, config, { fetch: routeFetch({ [COVER_URL]: redirectTo(COVER_URL) }, fetches), logger });
  assert.equal(image, null);
  assert.equal(fetches.length, MAX_COVER_REDIRECTS + 1);
  assert.ok(logs[0].includes('重定向次数超过上限'), logs[0]);
});


test('downloadCover refuses reserved hostnames before any fetch, even with an injected transport', async () => {
  for (const url of [
    'http://localhost/a.png', 'http://LOCALHOST./a.png', 'http://foo.localhost/a.png',
    'http://metadata/a.png', 'http://metadata.google.internal/a.png', 'http://metadata.goog/a.png',
    'http://api.internal/a.png', 'http://printer.local/a.png', 'http://x.home.arpa/a.png',
    'http://instance-data/latest/', 'http://instance-data.ec2.internal/latest/',
  ]) {
    const fetches = []; const { logs, logger } = collector();
    const image = await downloadCover(url, config, { fetch: routeFetch({}, fetches), logger });
    assert.equal(image, null, url);
    assert.equal(fetches.length, 0, url + ' must not be fetched');
    assert.equal(logs.length, 1, url);
    assert.ok(logs[0].includes('主机名指向内网或保留地址'), logs[0]);
  }
});

test('downloadCover still allows ordinary public hostnames with an injected transport', async () => {
  for (const url of ['https://pic1.zhimg.com/cover-1001.png', 'https://example.com/a.png', 'https://www.zhihu.com/a.png']) {
    const fetches = []; const { logs, logger } = collector();
    const image = await downloadCover(url, config, { fetch: routeFetch({ [url]: imageResponse() }, fetches), logger });
    assert.ok(Buffer.isBuffer(image), url);
    assert.equal(fetches.length, 1, url);
    assert.equal(logs.length, 0, url);
  }
});
test('downloadCover throws instead of falling back when the run is aborted during DNS', async () => {
  const controller = new AbortController();
  const pending = downloadCover(COVER_URL, config, { fetch: routeFetch({ [COVER_URL]: imageResponse }), lookup: () => new Promise(() => {}), signal: controller.signal });
  controller.abort(new Error('run cancelled'));
  await assert.rejects(pending, /run cancelled/);
});

test('downloadCover times out during DNS and falls back to text', async () => {
  const fetches = []; const { logs, logger } = collector();
  const image = await downloadCover(COVER_URL, { timeoutMs: 20 }, { fetch: routeFetch({ [COVER_URL]: imageResponse }, fetches), lookup: () => new Promise(() => {}), logger });
  assert.equal(image, null);
  assert.equal(fetches.length, 0);
  assert.equal(logs.length, 1);
});
