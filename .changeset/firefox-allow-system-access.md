---
"@usestrider/browser": patch
---

Add `Firefox.LaunchOptions.allowSystemAccess`, which launches Firefox with `--remote-allow-system-access` so a context's or a page's `javaScript: "disabled"` turns scripts off through Firefox's own per-tab switch. Without it, Firefox still refuses `javaScript: "disabled"`, now with a hint naming the option.

On Firefox and stock WebKit, `Page.setContent` now waits for the written document's readiness through a listener registered from Strider's own script context, so it settles with scripts off too.
