---
"@usestrider/browser": minor
---

Storage state carries origin-private files. `exportStorageState` reads each origin's private file system into the
new optional `StorageState.OriginState` field `opfs`: a flat list sorted by path of `StorageState.OpfsEntry`, each a
`Directory` or a `File` with its `Redacted` bytes, which `StorageState.Json` writes as base64. A new context's
`storageState` and `setStorageState` write them back. A file the page can't read fails the export, naming its path,
rather than being left out. Stock WebKit has no origin-private file system (the new `storageState.opfs` capability
is `unsupported`), so a state with files refuses there with `Unsupported` before a context is created or replaced,
as does a state with files for an origin that can't be a secure context (neither HTTPS nor a loopback host). States
saved without `opfs` still load.

Two calls that worked before can now fail: an export from an origin with a private file the page can't read,
and loading, on stock WebKit, a state exported elsewhere that carries files.
