---
"@usestrider/browser": patch
---

A `JSHandle` nested inside an evaluation's argument, in an array, a plain object, a `Map`, or a `Set` at any depth,
now crosses as the value it refers to, as a handle passed as a whole argument does, on every browser. Before, it was
read as a plain object and failed with `NotSerializable` at a path into Strider's own fields. A nested handle follows
the rules of a top-level one, at its own path: one from another realm fails with `NotSerializable` naming that path
(`args[0].foo`), and one that holds a value with no by-value form is refused the same way. This applies to
`evaluate` and `evaluateHandle` on pages, frames, handles, locators, and workers.
The same holds for `Locator.dispatchEvent`'s `init`: a handle from the realm the event is constructed in, such as
`{ detail: handle }`, arrives as the object it refers to.
