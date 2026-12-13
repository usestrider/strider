---
"@usestrider/browser": patch
---

On a WebKit Strider launches, a page you create now starts with focus, as it does on Chromium and Firefox:
`document.hasFocus()` is true, an element's `focus()` fires its `focus` event, and `:focus` matches, with no `activate`
first. Before, the page opened without focus, so `focus` and `blur` handlers never ran.

When creating a page times out while it waits to be given focus, as while another page's open dialog holds up the
check of its emulated focus, Strider now starts closing the page at the deadline instead of leaving it open until the
wait ends.
