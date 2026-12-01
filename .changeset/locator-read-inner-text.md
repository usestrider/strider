---
"@usestrider/browser": patch
---

Add `Locator.readInnerText`, the one match's `innerText` as the browser lays it out, neither trimmed nor collapsed.
Like the other reads, it is strict and doesn't wait. An element that isn't an HTML element, such as an SVG or MathML
one, has no `innerText`, so the read fails with `WrongElement`.
