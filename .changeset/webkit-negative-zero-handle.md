---
"@usestrider/browser": patch
---

On stock WebKit, a `JSHandle` to `-0`, a thrown `-0`, and a `-0` console argument now keep their sign instead of
reading as `0`. WebKit's inspector sends `-0` as `value: 0` with `description: "-0"`, and Strider now reads `"-0"`
from the description.
