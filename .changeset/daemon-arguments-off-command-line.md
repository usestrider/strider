---
"@usestrider/browser": patch
---

`strider start` and `strider mcp --start` no longer put their arguments on the command line of the session's daemon. An `--attach` endpoint's username, password, or token used to show there, in `ps` and `/proc`, to other users of the machine for as long as the session ran. The daemon now reads the arguments from its standard input, and its command line holds only the path of the socket it answers on. A session that is already running keeps its command line until it is stopped and started again.

The command you run still has the endpoint in its own command line: `strider start` until the session is up, and `strider mcp --start` for as long as it serves. `--attach-env` keeps it out of both.
