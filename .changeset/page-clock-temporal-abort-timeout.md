---
"@usestrider/browser": patch
---

The page clock now drives `Temporal.Now` and `AbortSignal.timeout`. `Temporal.Now.instant`, `zonedDateTimeISO`,
`plainDateTimeISO`, `plainDateISO`, and `plainTimeISO` report the clock's time, in the page's own time zone unless
given one, and the rest of `Temporal` stays the browser's. A signal from `AbortSignal.timeout` aborts with a
`TimeoutError` when the clock reaches its time, so `adjust`, `setTime`, `pauseAt`, and `resume` move it as they
move a timer. Both read real time under every clock mode before. A dedicated worker that gets the clock gets both.
