---
"@usestrider/browser": patch
---

On Firefox, an evaluation argument or a binding handler's answer holding an object with a key that `Object.prototype`
has, such as `constructor` or `toString`, is no longer refused, and an own `__proto__` key is no longer lost.
