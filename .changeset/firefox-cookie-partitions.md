---
"@usestrider/browser": minor
---

Firefox sets and removes a cookie in a partition. `CookieJar.set` with a `Partitioned` key sets the cookie in its
top-level site's partition, `remove` with one removes from that partition, and a storage state's partitioned cookies
are restored, by `newContext({ storageState })` and `newPage({ storageState })` as by `setStorageState`. Firefox's cookie list still doesn't say which partition a cookie is in, so `list` and
`exportStorageState` give every cookie there as `Unpartitioned`. Two capabilities split from `cookies.partitioned`,
which now means setting and removing in a partition: `cookies.partitioned.reported`, a listed cookie's partition
(Chromium only), and `cookies.partitioned.crossSiteAncestor`, a partition with a cross-site ancestor (Chromium only).

Breaking, on Firefox:

- `CookieJar.set` with a `Partitioned` key succeeds instead of failing with `Unsupported` (`cookies.partitioned`);
  with a `crossSiteAncestor` of `true`, it fails with `Unsupported` (`cookies.partitioned.crossSiteAncestor`).
- `newContext({ storageState })` and `newPage({ storageState })` with a partitioned cookie create the context instead
  of failing with `Incompatible`; with a `crossSiteAncestor` of `true`, they still fail with `Incompatible`, whose
  hint names `cookies.partitioned.crossSiteAncestor`.
- `UserContext.setStorageState` with a partitioned cookie replaces the context's storage instead of failing with
  `Incompatible`; with a `crossSiteAncestor` of `true`, it still fails with `Incompatible` before changing anything.
- `CookieJar.remove` with `Unpartitioned` fails with `Unsupported` under the capability
  `cookies.partitioned.reported` instead of `cookies.partitioned`. With a `Partitioned` key it removes the partition's
  matching cookies, or fails with `Unsupported` (`cookies.partitioned.reported`) when a matching cookie may be the
  top-level site's own, and with `cookies.partitioned.crossSiteAncestor` for a `crossSiteAncestor` of `true`.
- `CookieJar.remove` with no `partitionKey` also removes a matching cookie in a partition, which it left before.
- `Browser.capabilities` lists `cookies.partitioned` as supported, and the two new capabilities as unsupported.
