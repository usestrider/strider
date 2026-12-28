---
"@usestrider/browser": minor
---

Name an `optgroup` by its label, as Chromium does: its `label` attribute when that isn't only white space, counting U+00A0, U+2029, U+202F, and U+FEFF as text, else the text as written of its first `legend` child when that has any text, white space included, even when its role is `none` or `presentation`. Before, the group had no name of its own, or took its `title`, and an element that named it through `aria-labelledby` took its options' text instead. A role query or name assertion that matched the old name no longer does: `<optgroup label="Fruit" title="Pick one">` is now named `Fruit`. A snapshot shows each group's name, and where something else names the group, such as an `aria-label`, lists its label as text where the browser draws it.
