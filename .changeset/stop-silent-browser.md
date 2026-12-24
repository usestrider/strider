---
"@usestrider/browser": patch
---

`strider stop` no longer takes minutes when the session's browser has stopped answering. Closing the session's context and pages has 10 seconds in all; past that, a browser the session launched is ended and `stop` says so on stderr, and an attached one is disconnected from and `stop` fails, since the session's context and tabs may still be open there. In the library, a context that could not be removed closes its pages all at once rather than one after another, and Firefox restores each setting under a time limit of five seconds of its own rather than what was left of the call that made it. Firefox also no longer resets a setting, such as the locale or the download folder, of the default context when one declared for an already removed context is released, or adds that context's init scripts to the default one; declaring something for a page or context that has gone fails as `Gone`.
