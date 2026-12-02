---
"@usestrider/browser": patch
---

Add `prefs` to `Firefox.layer` and `Firefox.layerConfig` (`Firefox.LaunchOptions`): Firefox preferences written to the profile's `user.js` at launch, after the launch profile's preferences and Strider's own, so the value given wins. It sets a preference without building a whole `LaunchProfile`, in a temporary profile and in a `userDataDir` alike.
