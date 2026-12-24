---
"@usestrider/browser": patch
---

On WebKit, a page that removes or hides `Date`, `BigInt`, or `ArrayBuffer` no longer stops locators and evaluation. Where the script that prepares a page's realm throws for another reason, the operation now fails at once with `BackendFailure` and what threw, instead of treating the realm as gone.
