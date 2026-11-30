---
"@usestrider/browser": patch
---

Add `normalize` to locators, which turns the one element a locator matches now, a snapshot's ref included, into an
ordinary locator that can find it again after the page renders it anew, unless it falls back to a position. It is generated in the element's document
and checked there to match that element alone, using the first that does of `getByTestId`, `getByRole` with the
accessible name, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle` and `getByText` (for text of up to 80 characters), each exact, then
CSS from the element's id or `name`, then its tag and `nth`. An element in a frame, a frameset's or a cross-origin
one included, gets each iframe's locator from the document that holds it. It never waits: no match fails with
`NoMatch`, several with `StrictViolation`, and a ref the page no longer holds with `StaleRef`. `anyFrame.locator`
now takes another locator too, as a frame locator's does.
