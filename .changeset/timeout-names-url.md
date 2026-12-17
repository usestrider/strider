---
"@usestrider/browser": patch
---

`Deadline.Timeout` names the URL its operation was asked to load. A timed-out `Page.goto` carries it as the new `url`
field and in its message, as in `Page.goto timed out while dispatchedUnconfirmed, navigating to
"https://shop.example.com/cart?session=REDACTED"`. The URL is shown as `Diagnostics.CurrentPreset` shows it when the
operation starts, so under the default, `"strict"`, credentials and fragment are dropped and each query value is
`REDACTED`; under `"local"`, it's whole. Any operation whose span attributes name a `url.full`, including one of your
own through `Operation.fn` or `Operation.named`, gets the same. Before, the `Timeout` didn't say which URL was loading.
An operation that loads no URL has `url` as `None` and the same message as before.

Existing code and data keep working: a `Timeout` constructed without `url`, or decoded from one an earlier release
serialized, has `url` as `None`.
