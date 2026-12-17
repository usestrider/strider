---
"@usestrider/browser": minor
---

A built-in browser object in an evaluation's result, such as a `URL`, `performance`, or a `PerformanceEntry`, now fails with `NotSerializable` at its path, with a hint that names it, on every backend. Before, Chromium and Firefox reported it as nested deeper than the browser serializes, and stock WebKit returned it as an empty object. `JSHandle.Serialized` now types `Window`, `Performance`, `URL`, `URLSearchParams`, `Blob`, `Headers`, `Request`, `Response`, and `FormData` as `NotSerializable`, so a function that returns one no longer compiles as returning its fields. Smaller built-in objects whose shape a plain object could have, such as a `PerformanceEntry`, `DOMRect`, or `ImageBitmap`, still type as their fields and are refused at run time. To migrate, return the fields you need, such as `url.href`, or use `evaluateHandle`.
