---
"@usestrider/browser": patch
---

`CookieJar.set` accepts a cookie with an empty name, which a browser sends as its value alone, and
`remove({ name: "" })` removes it. Firefox refuses such a cookie, so `set` fails there with `Unsupported`
(`cookies.nameless`, a new capability), and so do `newContext({ storageState })` and `setStorageState` for a state
that holds one, before anything is applied. A cookie whose name and value are both empty is still `InvalidInput`.
