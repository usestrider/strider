---
"@usestrider/browser": patch
---

On Firefox, when a page starts a navigation and Firefox reports it at a URL whose scheme it doesn't load itself, such
as `tel:`, `mailto:`, or an app's own, the navigation now ends at once as `NavigationFailed`, as on Chromium and
WebKit. Where nothing opens such a URL, Firefox reports that the navigation started and nothing after, so the page's
next evaluation or action waited until it timed out. Where a site's handler opens the URL, its page is reported as a
navigation of its own.
