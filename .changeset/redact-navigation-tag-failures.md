---
"@usestrider/browser": patch
---

Navigation, script tag, and style tag failures now apply `Diagnostics.CurrentPreset` to the URL in the reason field
and error message. Under the default `"strict"` preset, credentials and fragments are removed, query values are
redacted, and `data:` URLs become `data:REDACTED`. A withheld URL such as a `javascript:` URL becomes `None` on a
navigation reason or `REDACTED` on a tag reason. CSP keywords such as `inline` stay visible. The same schemas encode
and decode these values, and successful navigations still return their full URLs.

Use `Diagnostics.withPreset("local")` to see the full URL while debugging. Exported trace step error messages use the
preset active at export, including when the failure was recorded under `"local"`.
