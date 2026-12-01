---
"@usestrider/browser": patch
---

A navigation no longer fails as superseded when an earlier one the browser had already started commits after it,
as a tab's own first load can right after `Browser.connect` attaches to it. The earlier load's commit is reported as
a navigation of its own, and the later one ends when it commits or fails. This applies on Chromium, Firefox, and
WebKit.
