---
"@usestrider/browser": patch
---

`focus: "emulated"` works on a WebKit Strider launches: each page of the context, and each popup it opens, gets the system's focus, so every page reports `document.hasFocus()`, runs its focus handlers, and matches `:focus`. Every page keeps focus only on a display with no window manager, such as Xvfb; where a window manager takes focus from the browser's other emulated pages, in that context or another, creating the page fails with `Unsupported` (`emulation.focus`), and for a popup, every operation on it but closing it and answering its dialogs does. Firefox, and a WebKit Strider attaches to, still refuse it.
