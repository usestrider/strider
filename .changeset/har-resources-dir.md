---
"@usestrider/browser": patch
---

Add `Har.Options.resourcesDir`: with `content: "attach"`, `exportHar` writes a plain HAR and each body as a file in that directory, named by `_file` relative to the HAR's directory, instead of one zip. `resourcesDir` with any other `content` is refused with `InvalidInput`, and one outside the HAR's directory with `WriteFailed`. That is checked as the files are when `exportHar` starts, not guarded against a change to the directory while it writes. With `content: "attach"`, a WebSocket's frames are now a `.jsonl` file, one message a line, named by the handshake's `response.content._file`, rather than its `_webSocketMessages`. `Route.fromHar` reads a plain HAR's `_file` bodies relative to its directory, refusing one outside it as the handler is made, not guarding against a change to the directory while they are read, and among entries matching method, URL, and body picks the one sharing the most request headers with the request, the latest on a tie.
