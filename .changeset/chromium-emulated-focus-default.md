---
"@usestrider/browser": minor
---

A context Strider creates on Chromium now emulates focus by default, opening the pages you create as tabs, so a popup's opener and every other page behind another keep rendering and acting without `activate`. Firefox and WebKit keep the system's focus by default. Pass `focus: "system"` for a Chromium context that keeps real focus and visibility, with a window per page, as before. Contexts Strider takes over, such as a launch's default context or a reclaimed one, are unchanged. The `strider` command's sessions and exported tests already emulated focus on Chromium; an exported test no longer states it.
