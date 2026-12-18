---
"@usestrider/browser": patch
---

On Firefox, retry realm-addressed WebDriver BiDi script commands (`script.callFunction`, `script.evaluate`, and `script.disown`) when Firefox 158 rejects them with `unknown error: TypeError: can't access property "context", realm is null` while an unrelated iframe or tab is tearing down. Retries are paced by Firefox's round trips, capped at 8 attempts so persistent triggers still fail promptly, and stop immediately if the target realm ends.
