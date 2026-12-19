---
"@usestrider/browser": minor
---

Report CSS media emulation support per field. Use `capabilities.has("emulation.media.colorScheme")` to guard color-scheme emulation, or check `emulation.media.type`, `emulation.media.reducedMotion`, `emulation.media.forcedColors`, or `emulation.media.contrast` for the field you use. Launched stock WebKit reports `emulation.media` as partial, so `capabilities.has("emulation.media")` now returns false there.

On launched stock WebKit, omit `forcedColors` and use only `"more"` or `"noPreference"` for `contrast`, or use Chromium for the full range. Unsupported values now fail at declaration time under `emulation.media.forcedColors` or `emulation.media.contrast` before any overrides are applied. Unsupported launch defaults fail before the browser starts.
