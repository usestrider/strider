---
"@usestrider/browser": patch
---

Locators now find and act on elements adopted from another document, such as an iframe's, on Firefox and stock
WebKit, where queries reported `NoMatch` for them. The page-side checks behind `boundingBox` (for a `display: contents`
element), file drops, and drags tell such elements apart the same way. On launched stock WebKit, a page that replaces
`Element`, `HTMLInputElement`, or another DOM interface before Strider's first query no longer stops locators from
working, and one that removes `NodeFilter` or replaces `NodeList` iteration no longer breaks screenshots with
animations disabled or queries through shadow roots. On launched stock WebKit, files given by path to an input
that keeps another window's prototypes, such as one created in an iframe's document and adopted, fail `setInputFiles`
with `Unsupported` (`upload.otherWindowInput`) in place of an adapter error, since its Automation can't take such an
element; through a file chooser, the refusal is logged, the chooser is canceled, and the next chooser is reported as
usual. Bytes (`FileInput.bytes`) work, and so does an input adopted from a document of the same window. A frame
locator through such an iframe fails with `Unsupported` (`frames.contentFrame`), and once a page replaces or removes its
global `Node`, files by path fail with `Unsupported` (`upload.replacedNode`) and frame locators under
`frames.contentFrame` for an element that isn't an `instanceof` the page's current `Node`. Locators also no longer break when a page replaces the iteration of
`HTMLCollection`s such as `children` or a select's `options`.
