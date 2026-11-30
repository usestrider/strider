---
"@usestrider/browser": minor
---

`CookieJar.set` accepts a cookie with an empty name, which a browser sends as its value alone, and
`remove({ name: "" })` removes it. Firefox refuses such a cookie, so `set` fails there with `Unsupported`
(`cookies.nameless`, a new capability), and so do `newContext({ storageState })` and `setStorageState` for a state
that holds one, before anything is applied. A cookie whose name and value are both empty is still `InvalidInput`.

Breaking: `CookieJar.toCookie` returns `Result<Cookies.Cookie, Cookies.CookiesError>` instead of throwing on a
cookie `effect/http` can't represent. Browsers store names outside the HTTP token grammar, such as `""` or
`cart[item]`, and those fail with the reason `InvalidCookieName`. To migrate, keep the cookies that convert:
`Array.filterMap(listed, (cookie) => CookieJar.toCookie(cookie))` in place of `listed.map(CookieJar.toCookie)`, or
handle the failure with `Result.match`.
