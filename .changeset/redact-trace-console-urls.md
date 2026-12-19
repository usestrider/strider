---
"@usestrider/browser": patch
---

Apply the diagnostics preset at trace export to console location URLs. Strict exports remove credentials and
fragments, redact query values, and hide script payloads in `javascript:` and `data:` URLs. Local exports keep the
full URLs. Both keep the recorded line and column.
