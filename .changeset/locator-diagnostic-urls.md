---
"@usestrider/browser": patch
---

Apply diagnostics presets to locator descriptions in spans, errors, and trace steps, including drag targets, capture hints, handler triggers, and expectation subjects and diagnostic observations. Strict diagnostics keep paths and any explicit hosts and ports in relative selector URLs while removing credentials and fragments and redacting query values. This covers URL attributes with CSS namespace prefixes, XPath `contains` and `starts-with` checks, and each URL in `ping` and `srcset`. CSS `*=` and `$=` and XPath `contains` on URL attributes also redact bare query values and ambiguous value tails, including text before a query separator and tokens ending in Base64 padding. Strict also redacts network URL details and `data:` payloads. It replaces `javascript:` URLs, `mailto:` URLs, and locator RegExp arguments with `REDACTED`. Ordinary labels such as `Tel:` stay visible. Local diagnostics retain whole URLs and patterns.
