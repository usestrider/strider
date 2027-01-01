---
"@usestrider/browser": patch
---

On Chromium, `page.workers` on a page that was already running when Strider attached to it now waits for the
dedicated workers the page had, rather than reading empty right after connecting, and a clock installed with
`workers: true` reaches them. Where such a page is blocked by a dialog or a busy script, reading it waits until the
page answers.
