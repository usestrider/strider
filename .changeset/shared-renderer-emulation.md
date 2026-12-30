---
"@usestrider/browser": patch
---

Fix Chromium emulation that frames lost, or never got. A second page's cross-site frame could run scripts with JavaScript disabled, and removing a frame, closing a page, ending a response body subscription, or claiming a page could reset scripts, touch, media, locale, time zone, CPU slowdown, network state, or geolocation elsewhere. Declaring a locale on a page with two cross-site frames of one site no longer fails.
