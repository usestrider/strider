---
"@usestrider/vitest": patch
---

`VitestBrowser` loads `@usestrider/browser/Trace` only when a context is recorded under the layer's `trace` option, so the package root and `VitestBrowser` no longer import Browser's experimental Trace module, at run time or in their declarations. `TraceOptions` now spells out its `screenshots` and `screencast` fields rather than reading them from `Trace.CaptureOptions`; the accepted values are unchanged. Recording runs only on the `@usestrider/browser` versions the adapter was tested with: the same major and minor as the version it was built with, and not lower. On another version, or when the Trace module is missing, fails to load or lacks `record`, one warning per test file (per worker when Vitest's `isolate` is off), `VitestBrowser: failure tracing is unavailable`, gives the reason, and tests run untraced with their usual result, identity and attachments.
