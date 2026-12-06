---
"@usestrider/browser": patch
---

On Chromium, a script the browser blocks before sending its request, because the page's content security policy
refuses it or because it is plain HTTP on an HTTPS page, now fails with the browser's reason for the block (`csp` or
`mixed-content`) as its error text, in the request's failure and its `RequestFailed` event, instead of an empty
text. A frame navigation the content security policy refuses now fails with the browser's error,
`net::ERR_BLOCKED_BY_CSP`, instead of `error page`.
