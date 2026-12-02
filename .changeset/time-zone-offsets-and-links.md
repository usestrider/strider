---
"@usestrider/browser": minor
---

`emulate({ timezone })` and `Emulation.TimeZoneId` accept a UTC offset written `GMT+10:00` as well as `+10:00`,
`+1000`, or `+10`, and every IANA link name, such as `Asia/Calcutta` or `US/Pacific`, on Chromium and Firefox. A zone
is checked against the IANA time zone database, release 2026c, rather than the host's `Intl`, so Node and Bun
accept the same zones. Chromium is sent an offset as `GMT±HH:MM`; Firefox is sent an offset as `±HH:MM` and a link as
the primary name of its own country, as ECMAScript resolves it (`Iceland` as `Atlantic/Reykjavik`), since its
WebDriver BiDi refuses non-primary names. A zone the browser refuses as invalid is
`InvalidInput` naming `timezone` rather than a protocol failure.

Breaking: names only ICU knew, such as `IST`, `AET`, or `SystemV/AST4`, are refused as `InvalidInput`.
