---
"@usestrider/browser": patch
---

Redact unquoted data URLs after an explicit `data URL:` label in strict trace exports of uncaught exceptions and browser-generated console diagnostics. The label stays visible and the value is redacted through the end of its line. Unlabeled prose still requires a compact or media-type header followed by a comma. Local exports retain the recorded text.
