---
"@usestrider/browser": minor
---

`CookieJar.set` without `sameSite` now leaves the cookie's SameSite unset, so the browser applies its own default, as
it does for a cookie a page sets without one. It used to write `Lax`, so setting back the cookies `list` reports
turned each one that had no SameSite into a Lax cookie; now `sameSite: Option.getOrUndefined(cookie.sameSite)` sets
it back unchanged. Pass `sameSite: "lax"` to keep the old behavior.
