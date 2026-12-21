# Vendored: Chrome DevTools' emulated devices

Chrome DevTools' list of emulated devices, `front_end/models/emulation/EmulatedDevices.ts` from
`ChromeDevTools/devtools-frontend`, unchanged, under its BSD license (`LICENSE` here, the repository's `LICENSE`).
Puppeteer's `KnownDevices` is generated from the same list.

- **Commit:** `d4b8b247c71d560bd4c229c9c9efca67cb8d9cc3` (2026-10-30), the last to change the file when it was
  fetched.
- **Fetched:** 2026-11-30, from `https://raw.githubusercontent.com/ChromeDevTools/devtools-frontend/<commit>/`.
- **SHA-256:**
  - `EmulatedDevices.ts`: `af10087e485ecd7d6328891c3c13c4be7b3aece5664a62deb743c7e9d2e53e8e`
  - `LICENSE`: `ff11d445fb41a1087c7630e120ab15f1a2cb67c1b707173cb494141805fca35e`

`strider-codegen devices` reads the `emulatedDevices` array with the TypeScript compiler API and writes
`packages/browser/src/internal/deviceDescriptors.ts`: for each device and each of its orientations, the viewport,
device scale factor, mobile flag, user agent, and touch. Its Chrome user agents' `%s` becomes the reduced version
(`155.0.0.0`) of the Chromium pinned in `packages/browser/test/integration/browsers.json`, so a Chromium roll
regenerates it. Spanned modes, user-agent client hints (`user-agent-metadata`), screen outlines, safe-area insets,
and cutouts aren't read.

To update: fetch both files at a newer commit, update the commit here and in `packages/tools/codegen/src/Devices.ts`,
and run `pnpm codegen:devices`.
