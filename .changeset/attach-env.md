---
"@usestrider/browser": patch
---

Add `--attach-env VARIABLE` to `strider start` and `strider mcp --start`. It attaches to the browser at the endpoint that environment variable holds, so the endpoint's username, password, or token stays off the command line. `--attach` takes the endpoint itself, which other users of the machine can read in `ps` and `/proc` while the command runs: for `strider mcp --start`, as long as it serves. Use `--attach-env` for an endpoint with credentials:

```sh
strider mcp --start --attach-env REMOTE_BROWSER
```

A variable that is unset or empty fails with `InvalidInput`, and so does `--attach-env` with another browser flag, `--attach`, `--browser-arg`, or `--headed`. `strider export test` never writes an endpoint that came from a variable into the test, which reads it from `BROWSER_WS_ENDPOINT`, or from `BROWSER_WS_ENDPOINT_2` and so on when one of the session's secrets is read from that variable.

What the session prints shows no part of that endpoint, its path included: the ready line and a failed connection name the variable, as `the endpoint in REMOTE_BROWSER`, with an error's code or a response's status where there is one.
