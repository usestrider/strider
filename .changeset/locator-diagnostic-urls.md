---
"@usestrider/browser": patch
---

Apply diagnostics presets to locator descriptions in spans, errors, and trace steps, including drag targets, capture hints, handler triggers, and expectation subjects and diagnostic observations. Strict diagnostics redact network URL details, hide `data:` payloads, and withhold URLs such as `javascript:` and `mailto:` and locator RegExp arguments. Local diagnostics retain whole URLs and patterns.
