---
"@usestrider/browser": patch
---

Add `Device.descriptors`, a table of named devices to emulate: phones, tablets, and laptops from Chrome DevTools' device list, each with its viewport, device scale, mobile flag, user agent, and touch, and a `" landscape"` entry for its other orientation. A descriptor is an `Emulation` value, so `Browser.newPage({ emulation: Device.descriptors["Pixel 7"] })` applies it. Names follow DevTools (`"iPhone SE"`, `"Pixel 7"`), and a name outside the table fails to compile.
