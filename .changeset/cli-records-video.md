---
"@usestrider/browser": patch
---

Record a CLI session's page to a WebM file. `video start` records a page while other commands act on it, and `video stop` finishes the file and prints its path:

```sh
strider start --name demo --chromium /usr/bin/chromium --ffmpeg /usr/bin/ffmpeg
strider -s demo page new --name main https://shop.example.com
strider -s demo -p main video start --path checkout.webm
strider -s demo -p main video stop
```

Chromium and WebKit need `start --ffmpeg`, with the absolute path of an ffmpeg; a launched Firefox writes its own files, and an attached one can't record. Without `--path`, the file goes in the session's artifacts directory. With it, a file already there is replaced. `release`, closing the page, or stopping the session also finishes the file, except on Firefox, where a popup that closes first leaves no video and `video stop` fails. `--capture strict` refuses `video start` unless the session was started with `--allow-video`. `strider mcp --start` takes both flags.

`Reason.BackendFailure` has an optional `file`: the path where a finished video stays when it can't be moved to the `path` it was recorded to. Before, only the failure's text named it.

`screenshot` no longer fails on a page whose name has a `/`: in the names of files in the artifacts directory, it becomes `-`.
