---
"@usestrider/browser": patch
---

Apply diagnostics presets to locator descriptions in spans, errors, and trace steps, including drag targets, capture hints, handler triggers, and expectation subjects and diagnostic observations. Strict diagnostics redact network URL details and `data:` payloads. They replace `javascript:` URLs, `mailto:` URLs, and locator RegExp arguments with `REDACTED`. Ordinary labels such as `Tel:` stay visible. Local diagnostics retain whole URLs and patterns.
