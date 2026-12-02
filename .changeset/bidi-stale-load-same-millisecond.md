---
"@usestrider/browser": patch
---

On Firefox, a navigation to a page that answers 204 or 205 no longer fails as `NavigationSuperseded` when the old
page's delayed `load` is stamped in the same millisecond as the new navigation's start. Firefox's timestamps are whole
milliseconds, so such a load now counts as the old page's, as one stamped earlier already did, and the identity
Firefox issues after it continues the same navigation.
