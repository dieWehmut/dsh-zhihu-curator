# Changelog

## 0.1.2 — 2026-12-07

- **安全修复**：封面下载加入 SSRF 防护。拒绝回环、私网、链路本地（含云元数据 `169.254.0.0/16`）、CGNAT、组播与保留地址，覆盖 IPv4 混淆写法与 IPv6 `::ffff:`/6to4/NAT64 形式；拒绝 `localhost`、`metadata.google.internal`、`*.internal`、`*.local`、`*.home.arpa` 等主机名；重定向改为手动逐跳校验（上限 3 跳）并禁止跳到非 http/https 协议。判定先于任何网络请求，被拒时 `fetch` 零调用。
- 新增 `tests/cover-ssrf.test.mjs`（14 条）：地址判定、混淆形式、主机名黑名单、DNS 解析到私网、重定向逐跳校验与跳数上限、取消语义不降级。
- `README.md` 与 `SECURITY.md` 补充 SSRF 防护说明与已知 DNS 重绑定（TOCTOU）残留窗口。

## 0.1.1 — 2026-12-07

- **行为变更**：无日期条目由「拒绝投递」改为渲染「未知」并继续投递；缺失、`null` 或空白的 `publishedAt` 不再触发拒绝。
- 将可选 peer 依赖 `dsh-digest-delivery` 的范围升级为 `^0.2.0`，对齐宽松的可选发布时间契约。

## 0.1.0 — 2026-12-05

- Four independently configurable public Zhihu source types.
- Offline-tested fetch retry, bounded responses, parsing, and deduplication.
- Opt-in timer, AI callback or HTTP summaries, and OneBot text/PDF delivery.
- Delivery-confirmed atomic state commits; failure/no-new-content never marks sent.
- Cookie and token indirection without secret logging or test credentials.
