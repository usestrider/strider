---
"@usestrider/browser": patch
---

Two connections to one browser, such as two `Chromium.layerConnect` clients, no longer share the isolated world
`page.evaluate` runs in, or Strider's own worlds: a global one sets with `page.evaluate` is no longer visible to the
other's. Each connection now gives the worlds it creates names of its own, and ignores the other's.
