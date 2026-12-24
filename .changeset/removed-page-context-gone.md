---
"@usestrider/browser": patch
---

On Firefox, releasing a setting declared for an already removed context no longer resets the default context's, such as its locale or download folder, and that context's init scripts are no longer added to the default one. Declaring something for a page or context that has gone fails as `TargetGone`, including when capturing request or response bodies, which failed as a refused call.
