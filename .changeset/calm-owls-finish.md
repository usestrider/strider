---
"@usestrider/browser": patch
---

Fix Firefox launches in a `userDataDir` whose `user.js` ends without a semicolon, or inside a comment or string, which
lost some or all of the launch's preferences. A line Firefox ignores also no longer keeps Strider from writing its own
startup page and PDF tagging preferences.
