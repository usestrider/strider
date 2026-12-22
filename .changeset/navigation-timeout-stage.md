---
"@usestrider/browser": patch
---

A navigation that times out after the browser accepted it, from `goto`, `reload`, `back` or `forward`, says how far
it got: that the browser reported nothing of it, that it started and sent no request, that its request was sent and
had no response (with the URL and how long before the deadline), that a route paused its request and hadn't decided
it (with the route's pattern), or that its response came with a status and no document committed. On Chromium and Firefox, which answer a navigation's command only once its response comes, it also names the stage while the command is unanswered, but only when exactly one navigation started in the frame since the command was sent, no other navigation command was in flight there meanwhile, and that navigation went to the `goto`'s URL or the URL `reload` reloads; otherwise, `back` and `forward` included, it says the browser didn't answer. Its hint used to
say only that the navigation had no outcome. URLs and patterns are redacted under the active diagnostics preset.
