---
"@usestrider/browser": patch
---

Locators now find and act on elements adopted from another document, such as an iframe's, on Firefox and stock
WebKit, where queries reported `NoMatch` for them. The page-side checks behind `boundingBox` (for a `display: contents`
element), file drops, and drags tell such elements apart the same way. On launched stock WebKit, a page that replaces
`Element`, `HTMLInputElement`, or another DOM interface before Strider's first query no longer stops locators from
working, and one that removes `NodeFilter` or replaces `NodeList` iteration no longer breaks screenshots with
animations disabled or queries through shadow roots. Launched stock WebKit refuses files given by path, through
`setInputFiles` or a file chooser, for an input adopted from another document with `Unsupported`
(`upload.adoptedInput`), in place of an adapter error, since its Automation can't take such an element; bytes
work.
