---
"@usestrider/browser": patch
---

A full-detail HAR recording now writes one `log.pages` entry per top-level document load (keyed by document id),
titled with the document's `<title>` read best-effort once the document reaches `complete`, with
`pageTimings.onContentLoad` and `pageTimings.onLoad`. An empty `<title>` is preserved as `""`; if the read fails or
the page has already navigated away, `title` falls back to the document's URL with credentials redacted unless
`include` names `"credentials"`. Iframe, dedicated-worker, and page-bound WebSocket requests now share their top-level
document's `pageref` while keeping their own frame in `_frameref`. With `detail: "minimal"`, `pages` stays empty,
entries omit `pageref`, and no title reads are made; `Trace.record` likewise makes no title reads and keeps the
top-level page id as `pageref` in `trace.network`.
