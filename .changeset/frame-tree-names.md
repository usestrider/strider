---
"@usestrider/browser": patch
---

`page.frames` now shows each frame's name on Chromium and stock WebKit, as the browser reports it each time the frame
navigates: its `<iframe>` element's `name` attribute, or its `id` where it has no `name`. Chromium reports the frame's
`window.name` instead once the frame has set it and navigated, and doesn't fall back to the `id` for a cross-site
frame. Every name was `None` before. The page's own name stays `None` on every browser, and every frame's name stays
`None` on Firefox, which reports none.
