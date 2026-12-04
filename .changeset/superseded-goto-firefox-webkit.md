---
"@usestrider/browser": patch
---

A `goto` that a later `goto` replaces before its response arrives now fails with `NavigationSuperseded` on Firefox and stock WebKit, naming the navigation that replaced it, as on Chromium. These browsers report the old load's cancel before the new navigation starts, which was read as `NavigationFailed`.
