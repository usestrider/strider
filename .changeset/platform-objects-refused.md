---
"@usestrider/browser": minor
---

A built-in browser object in an evaluation's result, such as a `URL`, `performance`, or a `PerformanceEntry`, now fails with `NotSerializable` at its path, with a hint that names it, on every backend. Before, Chromium and Firefox reported it as nested deeper than the browser serializes, and stock WebKit returned it as an empty object. `JSHandle.Serialized` now types the common ones (`EventTarget`, which includes `Window` and `Performance`, `URL`, `URLSearchParams`, `PerformanceEntry`, `Blob`, `ImageBitmap`, `Headers`, `Request`, `Response`, `FormData`, and `DOMRectReadOnly`) as `NotSerializable`, so a function that returns one no longer compiles as returning its fields. To migrate, return the fields you need, such as `url.href`, or use `evaluateHandle`.
