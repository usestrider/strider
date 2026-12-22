---
"@usestrider/browser": patch
---

Find a recording's or HAR's directory by the host's path rules. On Linux and macOS, where a backslash is an ordinary character of a file name, a trace or HAR written to a path such as `/tmp/out\trace.zip` was written in a directory `/tmp/out` rather than `/tmp`, `exportHar` refused a `resourcesDir` beside such a HAR as outside its directory, and `Route.fromHar` couldn't read one. A backslash now separates a path only on Windows.
