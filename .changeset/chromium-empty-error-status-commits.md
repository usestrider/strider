---
"@usestrider/browser": patch
---

On Chromium, `goto` to a URL that answers an error status such as 404 or 500 with an empty body now commits with
that response, as it does for one with a body and as Firefox and WebKit do, instead of failing with
`net::ERR_HTTP_RESPONSE_CODE_FAILURE`. The committed document is the error page Chromium shows in its place, at its
`chrome-error://chromewebdata/` URL.
