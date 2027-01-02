---
"@usestrider/browser": minor
---

On Firefox, a screenshot clip or element that reaches past the document's edge now gives an image of the size asked
for, as on Chromium and WebKit, instead of one cut at the edge. The part past the document is transparent, or black in a
JPEG, and a clip wholly outside it no longer fails with `BackendFailure`. A clip with a side under one device pixel no
longer gives an empty image. While the `privacy.resistFingerprinting` preference, or canvas randomization under
`privacy.fingerprintingProtection`, alters what a canvas reads, such a capture past the edge fails with
`InvalidInput`.

To migrate, re-record the Firefox baselines of clips and elements that cross the document's edge.
