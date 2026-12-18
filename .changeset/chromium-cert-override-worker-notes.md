---
"@usestrider/browser": patch
---

Clarify Chromium's per-page certificate-error override behavior for workers in `UserContext.Options` (`acceptInsecureCerts` and `clientCertificates`) documentation and `Browser.capabilities` notes. Dedicated workers inherit their owning page's override and work; because CDP has no per-worker or per-context certificate override and browser-wide `Security.setIgnoreCertificateErrors` would leak across sibling contexts, HTTPS service-worker registration, service-worker fetches to untrusted HTTPS origins (and all HTTPS fetches under `clientCertificates`), and shared-worker fetches to untrusted HTTPS origins not already loaded by the creating page (and untouched HTTPS origins under `clientCertificates`) fail.
