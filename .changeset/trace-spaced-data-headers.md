---
"@usestrider/browser": patch
---

Redact unquoted data URLs after an explicit `data URL:` label in strict trace exports of uncaught exceptions and browser-generated console diagnostics. The label stays visible and the value is redacted through the end of its line. In unlabeled prose, the payload of an unquoted data URL can remain visible even under strict export if the header contains spaces and falls outside recognized media-type syntax. Local exports retain the recorded text.
