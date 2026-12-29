---
"@usestrider/browser": minor
---

Name an element from a hidden label that comes before the element pointing at it. `<button><span id="l" hidden>Close</span><svg aria-labelledby="l"></svg></button>` had no name and is now `Close`, and names change in these cases too:

- Each `aria-labelledby` pointing at a hidden element reads it: two icons that share a hidden `Close` are named `Close Close`, not `Close`.
- An element that gave nothing where it was passed, such as a `role="dialog"` inside a button, can now be read through an `aria-labelledby`.
- An element's own `aria-labelledby`, and `aria-describedby`, read each element they list afresh: `aria-labelledby="q q"` gives `x x`, not `x`, and a list of an element and its child gives the child's text twice.
- A shown element that only passed on another element's label can give its own text where it's referenced later: `<button><i id="a" hidden>deep</i><i id="b" aria-labelledby="a">c</i><span aria-labelledby="b">x</span></button>` is named `deep c`, not `cx`.
- An element named by another and also owned through `aria-owns` no longer gives its own content again: `<button aria-owns="a">x <span id="a" aria-labelledby="b">y</span></button><i id="b">z</i>` is named `x z`, not `x z y`.
- A description reads a native `<label>` once across the elements `aria-describedby` lists, so a label and its button give `Load x`, not `Load Load`.

- What references read again is limited: each element met again counts one, and so does each character of the text it gives, up to 10,000 for one name, and past that a repeated reference gives nothing.

Inside content or a native label, `aria-labelledby` still doesn't repeat shown text the name already has.
