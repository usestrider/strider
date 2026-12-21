---
"@usestrider/browser": patch
---

Omit text and pseudo-elements skipped by `content-visibility: hidden` from accessible names and snapshots. Buttons and closed-select options remain in the accessibility tree with any name they get from rendered or explicitly labelled content. Table cells and captions keep the text and pseudo-elements their browser renders. Role queries with `includeHidden` and names that follow hidden label references can still read skipped content.
