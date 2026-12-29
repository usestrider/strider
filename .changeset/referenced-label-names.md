---
"@usestrider/browser": minor
---

Name an element from a hidden label that comes before the element pointing at it. `<button><span id="l" hidden>Close</span><svg aria-labelledby="l"></svg></button>` had no name and is now `Close`, and names change in these cases too:

- Each `aria-labelledby` pointing at a hidden element reads it: two icons that share a hidden `Close` are named `Close Close`, not `Close`.
- An element that gave nothing where it was passed, such as a `role="dialog"` inside a button, can now be read through an `aria-labelledby`.
- An element's own `aria-labelledby`, and `aria-describedby`, read each element they list afresh: `aria-labelledby="q q"` gives `x x`, not `x`, and a list of an element and its child gives the child's text twice.
- A description reads a native `<label>` once across the elements `aria-describedby` lists, so a label and its button give `Load x`, not `Load Load x`.

Inside content or a native label, `aria-labelledby` still doesn't repeat shown text the name already has.
