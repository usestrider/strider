---
"@usestrider/browser": patch
---

An action in an iframe inside a scroller no longer times out with "Nothing matched the locator" when the browser draws too little to say whether the scroller hides the iframe. The `Timeout` now says the page rendered no frame, when it rendered none, and the iframe is reported as missing only when it is gone.
