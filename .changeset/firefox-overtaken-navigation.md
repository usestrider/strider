---
"@usestrider/browser": patch
---

On Firefox, `goto` no longer fails with `NavigationFailed` when the page starts a navigation of its own just after it, as a popup's first load can. It succeeds when Firefox goes on to load its URL, and fails with `NavigationSuperseded` when Firefox drops it for the other navigation. A page's own navigation that another one replaces is now reported as superseded too, rather than failed. On Firefox, pass `url` to `Popup.next` before calling `goto` on a popup that loads a page of its own, so that load can't beat the `goto`.
