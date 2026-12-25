---
"@usestrider/browser": patch
---

On Firefox, releasing a setting declared for an already removed context no longer resets the default context's, such as its locale or download folder, and that context's init scripts are no longer added to the default one. Firefox also reports `TargetGone` when you declare a setting for a page or context that has gone, including when you start capturing request or response bodies, which previously reported `BackendFailure`.
