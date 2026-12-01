---
"@usestrider/browser": patch
---

Launched stock WebKit applies a whole-number `deviceScaleFactor` given to `newContext` or `newPage` in `emulation.viewport`: the context's MiniBrowser starts at that scale, so pages report it as `devicePixelRatio` and screenshots come out in device pixels. A later viewport at another scale, or a fractional scale, is refused with `Unsupported` under the new capability `emulation.viewport.deviceScaleFactor`, which every backend's capability table now lists, and which a scale other than 1 is declared under in place of `emulation.viewport`.
