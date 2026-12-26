---
"@usestrider/browser": patch
---

On Firefox, `goto` and `reload` no longer fail with `NavigationFailed` when a navigation of the page's own starts just before them and Firefox goes on to load the page they asked for. A `goto` that succeeds after such an overlap also returns its response. A `goto` the page overtakes while it is busy fails with `NavigationSuperseded` rather than `NavigationFailed`, and one the page stops with `window.stop()` fails with `NavigationFailed` at once rather than timing out.
