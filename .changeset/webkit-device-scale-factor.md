---
"@usestrider/browser": minor
---

Launched stock WebKit applies a whole-number `deviceScaleFactor` given to `newContext`, `newPage`, or the launch's `defaultContext` in `emulation.viewport`: the context's MiniBrowser starts at that scale, set in its `GDK_SCALE` over any environment, so pages report it as `devicePixelRatio` and screenshots come out in device pixels. A later viewport at another scale, or a fractional scale, including one a new context would take from a viewport declared for every context, is refused, before a new context's process starts, with `Unsupported` under the new capability `emulation.viewport.deviceScaleFactor`, which every backend's capability table now lists, and which a scale other than 1 is declared under in place of `emulation.viewport`. Stock WebKit used to refuse every scale other than 1 under `emulation.viewport.mobile`; code that matches that name for a scale refusal now sees `emulation.viewport.deviceScaleFactor`.

Firefox and launched stock WebKit now give the reason they refuse a mobile viewport (`emulation.viewport.mobile`) and touch (`emulation.touch`): Firefox 158 answers `unknown command` to `emulation.setViewportMetaOverride` and `emulation.setTouchOverride`, and stock WebKit has no setting for either.
