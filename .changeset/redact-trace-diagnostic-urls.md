---
"@usestrider/browser": patch
---

Apply the trace export diagnostics preset to URLs in uncaught exception names, messages, and stacks and in browser-generated console diagnostics. Strict exports remove URL credentials and fragments, redact query values and script payloads, and preserve stack frame line and column numbers. Local exports retain the original diagnostics. Page-authored console text is included as recorded under both presets.
