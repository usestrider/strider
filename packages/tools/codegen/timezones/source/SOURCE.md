# Vendored: IANA time zone database

The data files of the IANA time zone database (tzdata), unchanged, in the public domain (`LICENSE` here, tzdata's
own).

- **Release:** `2026c` (`version`). Its names are the ones Firefox 158.0's `Intl.supportedValuesOf("timeZone")`
  lists as primary, name for name. Release 2026d made `EST5EDT`, `CST6CDT`, `MST7MDT`, and `PST8PDT` zones again,
  where 2026c has them as links and the browsers' ICU still resolves them to `America/New_York` and its neighbors,
  so a roll checks the names against the pinned Firefox's list first
  (`packages/browser/test/fixtures/firefoxTimeZones.ts`, `packages/browser/test/TimeZone.test.ts`).
- **Fetched:** 2026-11-30, from `https://data.iana.org/time-zones/releases/tzdata2026c.tar.gz`
  (SHA-256 `e4a178a4477f3d0ea77cc31828ff72aa38feff8d61aa13e7e99e142e9d902be4`).
- **Files:** the region files `africa`, `antarctica`, `asia`, `australasia`, `europe`, `northamerica`, and
  `southamerica`; `etcetera`; `backward`, the links kept for old names; `zone.tab`, a zone for each country; and
  `version`.
- **SHA-256:**
  - `africa`: `f2851d4be4a4925cbdc9d56e10d780bccadb89d6ffb9aed78c3e35f97c200aed`
  - `antarctica`: `e410ad71c9450828c592d21419301d41ac79ce50159fd0ac2d6c5031cb6bdfe6`
  - `asia`: `cd12fe2bd64a02d808fd34abb92f08f19e5da20133a1c6c347d11171c00d9e1c`
  - `australasia`: `846ba455578e3e0f9eb850f05be3cc06d02ff51bbe4b726f755be9dc765f16c9`
  - `backward`: `d2f4c8953f204982ddf4dc0c2debf41b2464de376dad7d546d0fc70f889fa706`
  - `etcetera`: `7281f095b42c13c4ae36b8bcba884e81dbb38127221fc1d9805c4dbf852487db`
  - `europe`: `0fef17177d871af93188f2985e6034029bfd83e43d2a1c3838e4320712dba7c1`
  - `LICENSE`: `0613408568889f5739e5ae252b722a2659c02002839ad970a63dc5e9174b27cf`
  - `northamerica`: `4046b382ee56e287a5ea0cfddae67297badcf9c8fb6b6e2ee8086898c847e147`
  - `southamerica`: `c6e17ee367c6d7c1ab613444641538bca6d11818d46feb96e565e98c45238a2b`
  - `version`: `b8b066b540bc2870e6f1f3cd76f1b0e6c3629b2e3a12f14ba9e47085a1abb781`
  - `zone.tab`: `7cc78ea166261b3dedf951cdd721051460851e6fcd96c12b8e3194cf25677f21`

`strider-codegen timezones` reads the `Zone` and `Link` lines and `zone.tab`, and writes
`packages/browser/src/internal/timeZones.ts`: the primary names and each other name's primary, as ECMAScript's
`Intl` resolves them. A zone's name is primary, and so is a link's that `zone.tab` lists for a country of its own,
such as `Europe/Copenhagen`; `Etc/UTC`, `Etc/GMT`, and their links resolve to `UTC`; and any other link resolves to
the primary name of its own country: the name its `#=` comment in `backward` gives, where tzdata links it to
another country's zone only because a link may not point at a link (`Link Africa/Abidjan Iceland
#= Atlantic/Reykjavik`), and otherwise its target. Five links have no such comment, since only `backzone`, which
isn't vendored, places them; `TimeZones.ts` names their countries' zones (`elsewhere`). The fixture of what the
pinned Firefox resolves each link to checks every one. The rules, offsets, and abbreviations aren't read.
