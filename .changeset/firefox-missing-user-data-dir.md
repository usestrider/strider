---
"@usestrider/browser": patch
---

A launch whose `userDataDir` isn't there creates it, with its parents, before the browser starts, and takes a relative path from the working directory. Firefox launched with a missing `userDataDir` failed with `ConnectionFailed` ("Couldn't write the profile"), since the directory wasn't created before its `user.js` was written.
