# Changelog

## 0.1.1 — 2026-12-07

- **行为变更**：无日期条目由「拒绝投递」改为渲染「未知」并继续投递；缺失、`null` 或空白的 `publishedAt` 不再触发拒绝。
- 将可选 peer 依赖 `dsh-digest-delivery` 的范围升级为 `^0.2.0`，对齐宽松的可选发布时间契约。

## 0.1.0 — 2026-12-05

- Four independently configurable public Zhihu source types.
- Offline-tested fetch retry, bounded responses, parsing, and deduplication.
- Opt-in timer, AI callback or HTTP summaries, and OneBot text/PDF delivery.
- Delivery-confirmed atomic state commits; failure/no-new-content never marks sent.
- Cookie and token indirection without secret logging or test credentials.
