---
"@usestrider/browser": patch
---

On Firefox, a navigation a page starts to a URL whose scheme Firefox doesn't load itself, such as `tel:`,
`mailto:`, or an app's own, now ends at once as `NavigationFailed`, as on Chromium and WebKit. Firefox reports that
such a navigation started and nothing after, so the page's next evaluation or action waited until it timed out. Where
a site's handler opens the URL, its page is reported as a navigation of its own.
