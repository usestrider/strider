---
"@usestrider/browser": patch
---

`Chromium.layerConnect` lists the service and shared workers the browser already has as soon as it connects. A
connection used to be returned while each worker's setup was still in flight, so `defaultContext.workers` read at
once was empty, and the worker turned up a few milliseconds later. Connecting now waits until each of those workers
has answered its setup or has ended.
