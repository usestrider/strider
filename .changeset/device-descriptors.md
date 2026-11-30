---
"@usestrider/browser": patch
---

Add `Device.descriptors`, a table of named devices to emulate: phones, tablets, and laptops from Chrome DevTools' device list, each with its viewport, device scale, mobile flag, user agent, and touch, and a `" landscape"` entry for its other orientation, except the laptops and `"Nest Hub Max"`, which have one entry under their plain name. A descriptor is an `Emulation` value, so `Browser.newPage({ emulation: Device.descriptors["Pixel 7"] })` applies it. Names follow DevTools (`"iPhone SE"`, `"Pixel 7"`), and a name outside the table fails to compile. Phones and tablets apply on Chromium only; `"Laptop with MDPI screen"` is the one entry every backend applies.
