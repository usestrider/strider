---
"@usestrider/browser": patch
---

On Chromium, a response body read for a cross-site iframe's document now completes. Chromium starts that request on the parent page's session and finishes it on the iframe's own, which alone can return the body; Strider kept it on the parent's, so `NetworkResponse.next` with a body decoder, and reading or streaming the body, waited until it timed out.
