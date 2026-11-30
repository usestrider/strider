---
"@usestrider/browser": patch
---

Add `referer` and `referrerPolicy` to `Page.GotoOptions`, for a page's or a frame's `goto`. `referer` is an absolute URL the navigation's request sends as `Referer`, which the new document reads as `document.referrer`, whatever the policy of the page being left; `referrerPolicy`, in the `Referrer-Policy` header's spellings, applies to it. A `referer` that isn't an absolute URL, or one given while the page's extra headers set `Referer`, fails with `InvalidInput`. Both are supported on Chromium, and fail with `Unsupported` over WebDriver BiDi and on stock WebKit (`navigation.referrer`, `navigation.referrerPolicy`), which are new in every backend's capability table.
