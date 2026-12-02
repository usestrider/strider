---
"@usestrider/browser": patch
---

Add `DialogClose`, which reports each dialog that closes on a page or in a context: the `Dialog`, its outcome as the browser reported it (`Accepted`, with the text a prompt was answered with, `Dismissed`, or `Unknown` where stock WebKit doesn't say how a dialog Strider didn't answer closed), and who decided it: a `Dialog.handle` handler, the context's `dialogs` policy, or something outside Strider, such as the user.
