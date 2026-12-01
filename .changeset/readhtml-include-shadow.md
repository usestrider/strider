---
"@usestrider/browser": minor
---

`Page.readHtml` takes options now: `readHtml({ includeShadow: true })` serializes each open shadow root inside its
host as declarative shadow DOM, a `<template shadowrootmode="open">` before the host's children. Closed shadow roots
stay out of the HTML. The default output is unchanged.

This breaks existing calls: `yield* page.readHtml` becomes `yield* page.readHtml()`. `Locator.readHtml` is unchanged.
