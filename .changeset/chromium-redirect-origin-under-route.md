---
"@usestrider/browser": patch
---

On Chromium, a page with a route now sends its `Origin` header on a cross-origin redirect's hop, as Firefox and
WebKit do: a same-origin `fetch` redirected to another site no longer reaches it without `Origin`. Chromium 155 and
156 drop the header there while request interception is on, so `LaunchProfile.automation` and
`LaunchProfile.concurrent` now launch Chromium with `AvoidCorsURLLoaderRestartOnRedirect` in `--disable-features`.
`LaunchProfile.stock` leaves the feature on. A `--disable-features` in your `args` replaces the profile's list, so
add `AvoidCorsURLLoaderRestartOnRedirect` to it to keep the header.
