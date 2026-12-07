# dsh-zhihu-curator

面向 DeepSeek Harness / Cordis 的可选知乎精选插件：关注公开用户、专栏、问题和话题，本地解析、摘要、去重，然后按显式配置投递为 OneBot 文本、PDF 或封面图片。

- 版本：**0.1.1**；Node.js **>=22**；[MIT](./LICENSE)。
- 仓库：<https://github.com/dieWehmut/dsh-zhihu-curator>。
- 默认不配置来源、不启动定时器、不暴露模型工具。不自动扫码、不绕过验证或反爬机制。
- 优先读取公开 API JSON；公开页面作为回退。知乎页面结构可能改变，不支持所有历史/地区页面形态。
- 每次只有**全部来源抓取成功、存在新内容、摘要与投递均成功**才写入去重状态。抓取失败、投递未确认、无新内容都不发送或标已读。下一轮仍重新抓取，天然重试。

## 安装与启用

安装插件并安装其运行依赖后，在 Cordis 配置引用 `dsh-zhihu-curator`，或按 `cordis.patch.yml` 的 bundle 模板合并配置。首次先用 `dryRun: true` 检查 mock/公开来源。

```yaml
- insert:
    - id: dsh-zhihu-curator
      name: dsh-zhihu-curator
      config:
        enabled: true
        expose: true
        interval: 3600000
        delivery: text
        dryRun: false
        sources:
          - https://www.zhihu.com/people/example
          - url: https://zhuanlan.zhihu.com/example
            limit: 3
            summary: false
          - { type: question, id: 20000000, limit: 5, summary: true }
          - { type: topic, id: 19550000, limit: 5, summary: true }
        onebot:
          endpoint: http://127.0.0.1:3000
          groupId: "123456789"
          tokenEnv: DSH_ZHIHU_ONEBOT_TOKEN
```

ID 需写成 `{type, id}`；数字 ID 和字符串 ID 均可（配置 UI 的字符串也可）。`type` 仅支持 `user`、`column`、`question`、`topic`。URL 必须是无内嵌凭据的知乎 HTTPS 地址。每源 `limit` 为 1–50，`summary` 默认 true；false 只截取本地正文，不调用 AI。

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `sources` | `[]` | 四类来源 URL/ID 列表 |
| `enabled` | `false` | 是否启动周期循环 |
| `interval` | `3600000` | 抓取间隔毫秒，最小 1000 |
| `delivery` | `text` | `text`、`pdf` 或 `image` |
| `imageWithText` | `false` | 仅 `image`：true 时随图片一起发送本轮摘要文本 |
| `imageTextAttached` | `false` | 仅 `image`：文字附在图片消息上（`attached`）还是单独发一条（`separate`） |
| `dryRun` | `false` | true 时不投递、不写状态 |
| `statePath` | 用户本地数据目录 | 原子 JSON 去重文件 |
| `expose` | `false` | 注册 `zhihu_curator_run` |
| `timeoutMs` / `retries` / `retryDelayMs` | `15000` / `1` / `500` | 单来源请求超时、重试次数、退避起点 |
| `maxSent` | `10000` | 去重 ID 上限 |

手动工具**默认 dryRun=true**。仅在用户明确要求发送时才调用 `{ "dryRun": false }`。工具结果只返回计数、原因和内容 ID，不把 Cookie、令牌、正文诊断写入会话历史。

## 摘要

`summary.provider` 为 `off`（默认）时，按源开关截取公开正文；启用 `http` 时，可连接显式配置的 OpenAI-compatible chat completions 地址：

```yaml
summary:
  provider: http
  baseUrl: https://api.example.com/v1/chat/completions
  model: example-model
  apiKeyEnv: DSH_ZHIHU_SUMMARY_API_KEY
  required: false
  maxChars: 240
  timeoutMs: 30000
```

`required: false` 时摘要失败退回本地摘要；`true` 时整轮不投递、不标已读。`apiKeyEnv` 存变量名，不存密钥。程序也可注入 `summaryCallback(item, {signal})`，异步返回字符串：

```js
import { createCurator } from 'dsh-zhihu-curator';
const service = createCurator(config, {
  fetch: offlineFetch, // 测试部署需要显式注入；生产默认 Node fetch
  summaryCallback: async ({ title, author, date, url, source, content }) => '本地摘要',
});
const preview = await service.run({ dryRun: true });
```

回调不会收到 Cookie、令牌、原始响应或内部服务状态。

## text、PDF 与 image

`text` 直接向**回环 HTTP** OneBot v11 `send_group_msg` / `send_private_msg` 发纯文本。OneBot `groupId` / `userId` 二选一；`tokenEnv` 是环境变量名。发送网络异常、未收到成功响应不会自动重试（防止重复发送）。

`pdf` 通过动态 `import()` 加载 `dsh-digest-delivery`，按其固定 `deliverDigest` 接口渲染 PDF 并调用 `upload_group_file` / `upload_private_file`。安装同级插件，或指定：

```sh
export DSH_DIGEST_DELIVERY_MODULE=file:///absolute/path/to/dsh-digest-delivery/src/index.js
```

也可以配置 `pdf.module`（同一 file URL）；显式配置优先于环境变量。可选 `pdf.fontPath`、`pdf.filename`。每条 digest 含标题、作者/来源、发布时间（未知时显示「未知」）、摘要、规范 URL。PDF 的生成与上传失败都会中止本轮，不写已读状态。

`image` 把每轮第一条带封面的内容做成图片消息：按条目顺序取第一个可用封面（字段优先级 `cover`、`cover_url`、`title_image`、`thumbnail`、`image_url`、`thumbnail_url`、`image`；数组取第一项、对象取 `url`，`//` 开头补 `https:`，只接受 http/https），只取 1 张。封面下载复用插件自己的 fetcher 与 `timeoutMs`，要求响应成功、`content-type` 为 `image/*`、内容魔数是 PNG/JPEG/GIF/WebP，且不超过 5 MiB。

封面地址还会做 SSRF 防护：回环、私网、链路本地（含云元数据 `169.254.0.0/16`）、CGNAT、组播与保留地址一律拒绝，IPv4 的十进制/十六进制/八进制混淆写法与 IPv6 的 `::ffff:` 映射形式都会先归一化再判定；`localhost`、`metadata.google.internal`、`*.internal`、`*.local`、`*.home.arpa` 等主机名直接拒绝，不依赖 DNS。重定向改为手动逐跳校验，每一跳重新判定地址，最多 `MAX_COVER_REDIRECTS`（3）跳，跳到非 http/https 协议立即中止。判定发生在任何网络请求之前，被拒时 `fetch` 一次都不会被调用。

拿到图片后按与 `pdf` 相同的方式加载 `dsh-digest-delivery`（同级插件、`DSH_DIGEST_DELIVERY_MODULE` 或 `pdf.module`），调用其 `deliverDigest`：传入 `mode: 'image'`、`image`（Buffer）、`imageFilename: digest-cover.<png|jpg|gif|webp>`，以及 `imageText`（仅 `imageWithText: true` 时为本轮摘要文本，否则不传）和 `imageTextMode`（`imageTextAttached` 为 true 时 `attached`，否则 `separate`）。

收件人 `onebot.groupId` / `onebot.userId` 在下载封面、加载模块之前校验，配错直接报配置错误，不发任何请求。条目没有封面或封面下载失败都不会让整轮失败：记录告警后退回 `text` 投递。已读语义与 `text`、`pdf` 完全一致——只有共享模块返回 `ok: true` 且 `confirmation: 'confirmed'` 才写入去重状态。

## Cookie 与隐私

公开访问优先，不要求登录。确有需要时只配置 `cookieEnv` 为环境变量名，或 `cookieRef` 为 Cordis 凭据引用；支持部署层注入 `credentialReader`。**禁止 `cookie` 字段、直接 OneBot token、直接 summary API key**。Cookie 只用于当次请求头，不进入状态、摘要、digest、日志、工具结果或测试 fixture。本仓库 fixtures 全部是虚构公开内容，不包含真实凭证。

不要提交 Cookie、令牌、本地 state 或用户私有内容到仓库；见 `.gitignore`。

## 离线开发与验证

```sh
npm install
npm test
npm run check
npm pack --dry-run
```

测试使用 Node 内置 test runner 与注入的 Response/mock 模块，覆盖 HTML/JSON 解析、重试、多来源、状态去重、text/PDF、失败重试、dry-run 和生命周期；**不需要真实知乎、QQ 或在线服务**。CI（`.github/workflows/ci.yml`）在 Node 22/24 执行 `npm ci --ignore-scripts`、`npm run check` 与 `npm pack --dry-run`。release workflow（`.github/workflows/release.yml`）在 GitHub Release **发布（published）** 时触发，执行 `npm ci --ignore-scripts`、`npm run check` 与 `npm pack`，把产出的 tarball 上传为名为 `dsh-zhihu-curator-<tag>` 的 Actions artifact；它不自动 push、不配置发布凭据，也不会把 tarball 挂到 Release 资产，需要手动 `gh release upload <tag> dsh-zhihu-curator-<version>.tgz`。

## 边界

公开 API/页面由知乎控制，变更可能导致抓取失败；失败保护优先于强猜结构。这里不提供验证码处理、账号登录、代理池或绕过访问限制。定时器每轮互斥，不会并发执行；停用/卸载插件时取消未完成任务。单进程状态文件有排他锁和原子替换，不承诺多进程分布式一致性。
