---
"@usestrider/browser": patch
---

On Firefox, when a page sends its own tab to a `data:` URL that Firefox blocks there, such as `data:text/html,…` by a
link or `location.href`, the navigation now ends as `NavigationFailed`, and the page stays usable. Firefox reports
nothing after such a response, so the page's next evaluation or action waited until it timed out. A page that sends
itself again to a blocked `data:` URL its tab has already shown still times out.
