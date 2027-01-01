---
"@usestrider/browser": minor
---

On Chromium, `page.workers` on a page that was already running when Strider attached to it now waits for the
dedicated workers the page had, rather than reading empty right after connecting, and a clock installed with
`workers: true` reaches them.

Where such a page, or a cross-site iframe of it, is blocked by a dialog or a busy script and has a worker, reading
`page.workers` now waits until it answers, where it returned at once: to bound it, use
`page.workers.waitFor(() => true)` under a `Deadline.within`, or `Effect.timeout` on the read. A worker that answers
nothing itself is waited for until its setup is given up after `Protocol.CommandTimeout`. Installing a
clock with `workers: true` while a cross-site iframe with a worker is blocked now fails with `Timeout`, where it
succeeded without that worker: install without `workers` to leave workers out.
