---
"@usestrider/browser": patch
---

`CookieJar.set` now makes a cookie scoped by an `https:` URL `Secure` when `secure` is left out, so a `SameSite=None`
cookie for an https URL is kept instead of being dropped by Chromium and stock WebKit or refused by Firefox. Pass
`secure: false` to set one that isn't `Secure`. A domain and path scope still defaults to `false`.
