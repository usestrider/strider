---
"@usestrider/browser": patch
---

`strider export test` no longer writes an attached browser's endpoint into the test file when it has a username, a password, a `?`, or a `#`, doesn't parse, or has no `//` right after its scheme. For a session started with `--attach`, it wrote the endpoint whole, so a hosted browser's token or password ended up in a file meant to be committed. The test now reads such an endpoint with `Config.Redacted` from `BROWSER_WS_ENDPOINT`, or from `BROWSER_WS_ENDPOINT_2` and so on when one of the session's secrets is read from that variable, and the file and the command's output name the variable to set.

An endpoint that is only an origin and a path is still written, so a token in its path is too.

A test exported by an earlier version from a session whose endpoint held a credential still holds it: export it again, and revoke the credential if the file was shared.
