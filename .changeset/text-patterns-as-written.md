---
"@usestrider/browser": minor
---

A regular expression in `getByText`, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, a filter's `hasText` and `hasNotText`, `toHaveText`, and `toContainText` (with or without `useInnerText`) is now tested against the text as written, line breaks and repeated spaces included, as Playwright's is; a string still compares with whitespace collapsed on both sides. A pattern written against the collapsed text, such as `/a b/` for `a\n  b`, can stop matching: write it as `/a\s+b/`.
