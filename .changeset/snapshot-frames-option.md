---
"@usestrider/browser": patch
---

`Snapshot.Options` has a `frames` setting. By default, as before, a snapshot places each visible iframe's content
under the iframe. With `frames: false` it reads no frame: each iframe is a node with its own ref and no children, so a
snapshot of the page doesn't change when an embedded page does.
