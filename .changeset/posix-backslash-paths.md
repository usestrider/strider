---
"@usestrider/browser": patch
---

Read trace and HAR output paths by the host's path rules. On Linux and macOS a backslash is an ordinary character of a file name, but it was read as a separator. Writing a trace or HAR to a path such as `/tmp/out\trace.zip` first created a stray directory, `/tmp/out`, or failed when that couldn't be created, though the file itself was written in the right place. `exportHar` also refused a `resourcesDir` beside such a HAR as outside its directory, and `Route.fromHar` couldn't read the HAR. An output path such as `C:\trace.zip`, which is relative on Linux and macOS, is now resolved against the working directory like any other relative path. A backslash now separates a path only on Windows.
