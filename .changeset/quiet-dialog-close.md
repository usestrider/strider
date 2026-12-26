---
"@usestrider/browser": patch
---

On stock WebKit, closing a page no longer waits about 30 seconds for an open dialog on that page. The same is true of a
dialog on a popup of its context that Strider has sent input to. Closing a page whose script never yields no longer
waits on the cleanup of Strider's own file chooser script. A setting held longer than the budget of the call that made
it is now taken back when its scope closes, and a release that fails is logged unless its page or context has gone. A
route whose registration timed out, or that was removed while a request was paused, can now be registered again instead
of failing with "Interception already enabled".
