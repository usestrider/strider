---
"@usestrider/browser": patch
---

`strider export test` no longer writes an attached browser's credentials into the test file. For a session started with `--attach`, it wrote the endpoint whole, so a hosted browser's token, username, or password ended up in a file meant to be committed. An endpoint with a username, a password, a query, or a fragment, or one that doesn't parse, is now read from `Config.Redacted("BROWSER_WS_ENDPOINT")`, and the file and the command's output name the variable to set. An endpoint that is only an origin and a path is still written as given.

A test exported from such a session by an earlier version holds the credential: replace it, and revoke it if the file was shared.
