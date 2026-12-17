---
"@usestrider/browser": minor
---

A HAR entry's `startedDateTime`, and its page's when the page starts with a request, is now when the browser started the request, not when Strider handled the request's event, so a busy host no longer dates entries late (a page that starts with a load uses wall time anchored when the recording started). `NetworkRequest` has a new `wallTime` field: the browser's wall-clock time when it started the hop, in milliseconds since the epoch, read from each protocol's request event, with each redirect hop having its own. Code that constructs a `NetworkRequest`, or decodes one encoded before this change, must now supply `wallTime`, a finite number within the range a `Date` can hold; where the browser reports a time outside it, Strider uses the host's wall clock.
