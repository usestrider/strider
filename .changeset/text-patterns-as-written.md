---
"@usestrider/browser": minor
---

A regular expression in `getByText`, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, a filter's `hasText` and `hasNotText`, `toHaveText`, and `toContainText` (with or without `useInnerText`) is now tested against the text as written, line breaks and repeated spaces included, as Playwright's is; a string still compares with whitespace collapsed on both sides. A pattern written against the collapsed text, such as `/a b/` for `a\n  b`, can stop matching: write it as `/a\s+b/`. When any expected entry of `toHaveText` or `toContainText` is a regular expression, a failure now reports the observed text as written, in its message and in `ExpectationFailed`'s `last` and `history`, for every match of a mixed list too; with only strings it is still collapsed.
