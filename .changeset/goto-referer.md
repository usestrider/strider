---
"@usestrider/browser": patch
---

Add `referer` and `referrerPolicy` to `Page.GotoOptions`, for a page's or a frame's `goto`. `referer` is an absolute URL the navigation's request sends as `Referer`, which the new document reads as `document.referrer`, whatever the policy of the page being left; `referrerPolicy`, in the `Referrer-Policy` header's spellings, applies to it. A `referer` that isn't an absolute URL fails with `InvalidInput`. While the page's extra headers set `Referer`, they own it: `goto` with either option fails with `InvalidInput` before anything is sent, and a `goto` without them sends the extra header. Both are supported on Chromium, and fail with `Unsupported` over WebDriver BiDi and on stock WebKit (`navigation.referrer`, `navigation.referrerPolicy`), which are new in every backend's capability table.
