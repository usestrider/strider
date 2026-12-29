---
"@usestrider/browser": patch
---

An action in an iframe inside a scroller no longer times out with "Nothing matched the locator" when the browser draws too little to say whether the scroller hides the iframe, and an iframe replaced or joined by a second match during that wait is looked for again. The iframe is reported as missing only when it is gone. With the `rendered` check on, the `Timeout` says the page rendered no frame when it drew nothing for long enough to tell.
