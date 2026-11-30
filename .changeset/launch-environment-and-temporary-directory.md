---
"@usestrider/browser": patch
---

Add `env` and `temporaryDirectory` to `Browser.LaunchOptions`, on Chromium, Firefox, and stock WebKit. `env` is the
launched browser's whole environment, in place of the launching process's, so a variable is left out by passing the
environment without it. Off Windows, unless `coreDumps` is true, the browser also gets the variables `/bin/sh` sets for itself, such as
`PWD` and `SHLVL`, since it starts through the shell that turns core dumps off; stock WebKit still sets the variables
its launch needs over it. `temporaryDirectory` is the
absolute path the temporary profile is made in, still deleted after the browser exits; a relative path, or one given
with `userDataDir`, fails with `InvalidInput` before the browser starts.
