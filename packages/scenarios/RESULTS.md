# Fresh performance comparison: Chromium and Firefox

Generated from preserved measurements with `pnpm scenarios:report`. No browsers are launched by report generation. Positive gaps mean Strider is slower.

## Provenance and timing boundaries

- chromium: Chrome/155.0.8059.79 155.0.8059.79; measured 2026-12-27 at source `275e0664558a07bdc93c0d3efef2bab0cc61c56c`; Playwright 1.64.1; Node v24.21.0; 20 scheduled repetitions after one initial verification/warmup.
  Same pinned stock executable; each library retains its default launch arguments.
  Launch boundary: Fresh browser through verified first page and shutdown, one warmup then alternating pairs; no filesystem cache reset.
- firefox: firefox 158.0; measured 2026-12-27 at source `275e0664558a07bdc93c0d3efef2bab0cc61c56c`; Playwright 1.64.1; Node v24.21.0; 20 scheduled repetitions after one initial verification/warmup.
  Stock Firefox over BiDi versus Playwright-patched Firefox over Juggler: different versions and patches, not an isolated library comparison.
  Launch boundary: Fresh browser through verified first page and shutdown, one warmup then alternating pairs; no filesystem cache reset.

Launch includes shutdown in these preserved runs; its figures cannot be directly compared with the older narrower launch boundary. Default launch flags, waits, scheduling and interception remain in force. This report establishes no performance cause or production fix.

## Outcomes and limitations

- chromium: 880/880 timed attempts passed; 44/44 initial checks passed.
- firefox: 840/840 timed attempts passed; 42/42 initial checks passed.

A required-page recording preflight checks GET page coverage, not complete interaction replay. A failed comparison does not establish that a browser feature is generally unsupported. Failures in one scenario do not invalidate other complete pairs.

Times are milliseconds; each cell is **p50 / p90**. Gaps use `(Strider / Playwright - 1) × 100`. For each library and workflow, n is the number of successful timed samples, which can be smaller than the scheduled repetition count after failures. The estimator selects zero-based sorted index `min(n - 1, floor(q × n))`. The table below gives one-based positions for the successful sample counts present in these workflow rows; n = 0 has no statistic. When p90 selects the maximum, a p90-only gap depends on one tail sample and requires confirmation before calling it a sustained regression. Larger sample counts can select a value below the maximum. Whatever else the machine runs, and browser build differences, limit attribution. Failed durations are excluded from statistics; gaps are withheld if either library failed any initial or timed attempt.

| Successful samples (n) | p50 position | p90 position |
|---:|---:|---:|
| 20 | 11 | 19 |

## Retained correctness observations

- All inputs ran on GitHub-hosted runners through the benchmarks workflow, 20 repetitions, one job per browser and order. With 21e345cf's harness first: Chromium https://github.com/usestrider/strider/actions/runs/52027562148 (Intel Xeon 6975P-C), Firefox https://github.com/usestrider/strider/actions/runs/52027592426 (AMD EPYC 9V74). With 275e0664's first: Chromium https://github.com/usestrider/strider/actions/runs/52031640287 (AMD EPYC 9V45), Firefox https://github.com/usestrider/strider/actions/runs/52037711498 (Intel Xeon 6975P-C). The workflow keeps their artifacts for 30 days. Gaps in the tables are from the runs with 21e345cf first. Earlier versions of this report compared with fca7e7c1; this one compares with 21e345cf.
- Firefox launch is shown with and without Strider's startup cache. The option, startupCacheDirectory, is off by default, so the row "Launch, first page, and shutdown" is what a launch costs without it. With 21e345cf first, the gap on 275e0664 was +28.8% [+18.1%, +40.6%] without the cache and +2.4% [-2.9%, +8.1%] with it; with 275e0664 first, +40.6% [+36.6%, +44.6%] and +5.2% [+2.9%, +7.5%]. A launch of its own fills the cache directory before the row's first attempt, so these figures don't show what a first launch with an empty directory costs. 21e345cf has no row with the cache on, so there is no change to report for it. Without the cache, the gap was lower on 275e0664 than on 21e345cf in both orders: a change of -13.1% [-22.3%, -2.7%] from +48.2% with 21e345cf first, and -20.2% [-23.8%, -16.3%] from +76.0% with 275e0664 first. The two jobs ran on different processors, and Playwright's median launch on 275e0664 was 1656 ms in one and 1131 ms in the other.
- Chromium's launch did not change measurably: +0.4% [-2.9%, +3.9%] with 21e345cf first and +0.1% [-6.7%, +7.4%] with 275e0664 first, where the gap on 275e0664 was +12.0% [+4.7%, +19.9%] (+10.4% [+7.8%, +13.2%] in the other order). With 275e0664 first, repetition 1 of 275e0664's half took 2752 ms for Strider and 1464 ms for Playwright, against medians of 578 ms and 528 ms. That pair raises the gap and widens its interval: the other 19 pairs alone give +9.0%. No sample is dropped.
- One scenario is confirmed as regressed: Chromium's 20 pages in one context, by +2.6% [+1.0%, +4.3%] with 21e345cf first and +4.6% [+2.4%, +6.8%] with 275e0664 first. Strider remains faster than Playwright in it: the gap went from -9.6% to -7.2% in the first order and from -7.2% to -3.0% in the second. The variant that emulates focus changed by +1.6% [-0.7%, +4.0%] and +1.2% [-0.5%, +3.0%], which is not a confirmed regression. The measurements don't establish a cause.
- Two scenarios were higher in one order only, so neither is confirmed as a regression. Chromium's 4 parallel tests changed by +0.4% [-1.7%, +2.5%] with 21e345cf first and +2.9% [+0.6%, +5.2%] with 275e0664 first. Firefox's 300 actions in one session changed by +5.3% [+3.0%, +7.6%] and -0.1% [-0.8%, +0.7%].
- The status column judges 275e0664's gap from the runs with 21e345cf first. With 275e0664 first, these rows of 275e0664 are behind: Firefox's launch without the startup cache (+40.6%), The Internet's login (+42.5%), Books to Scrape (+45.8%), and the TinyMCE iframe editor (+23.5%). These are inconclusive: Chromium's launch (+12.0%), and Firefox's storage-state login (+15.6%), popup (+10.4%), route that blocks analytics (+20.3%), response body (+14.6%), HAR (+19.3%), SauceDemo checkout (+13.2%), and infinite scroll (+10.8%). Chromium's HAR, inconclusive in the other order, was +6.0% [+3.7%, +8.3%].
- The HAR scenario's program differs between the two commits: at 275e0664, the recording waits for the requests in flight before it is saved (#939). It passed at both commits in all four runs.
- In run 52027592426, 275e0664 logged six errors in Firefox's SauceDemo scenario: a route's decision for a product image couldn't be applied, because network.provideResponse found no blocked request with that id, and the message says the request continues. 275e0664 logged no warnings or errors in its other three halves, and 21e345cf logged none in any of the four runs.

## Before and after

Baseline `21e345cf` against main `275e0664`, each running its own harness. For each browser both ran on one hosted runner, the baseline first. A gap is the geometric mean of the paired Strider / Playwright ratios, minus one, with its two-sided 95% Student t interval. Change is main's Strider / Playwright ratio over the baseline's, minus one, with Welch's 95% interval on the logs of the paired ratios. Drift is Playwright's own time on main over its time at the baseline, p50 / p90.

**behind**: the interval on main lies wholly above +10%. **inconclusive**: only its middle does, so it isn't a pass. **regressed**: the change's interval lies wholly above zero, also with the two commits run in the opposite order; **higher in one order only** and **higher, not run swapped** mark a rise that is not confirmed as a regression.

Run a second time in the opposite order: chromium, firefox.

† The scenario's program differs between the two commits, so its change includes the program's.

| Browser | Scenario | Baseline gap | Main gap | Change | Playwright drift | Status |
|---|---|---:|---:|---:|---:|---|
| chromium | Launch, first page, and shutdown | +10.0% [+7.2%, +12.8%] | +10.4% [+7.8%, +13.2%] | +0.4% [-2.9%, +3.9%] | +5.8% / +3.9% | inconclusive |
| chromium | 20 pages in one context | -9.6% [-10.6%, -8.6%] | -7.2% [-8.4%, -6.0%] | +2.6% [+1.0%, +4.3%] | +2.2% / +3.6% | regressed |
| chromium | 20 pages in one context, emulating focus | -8.9% [-10.5%, -7.4%] | -7.5% [-9.1%, -5.9%] | +1.6% [-0.7%, +4.0%] | +1.2% / +1.8% | – |
| chromium | 300 actions in one session | -0.1% [-0.4%, +0.2%] | -0.0% [-0.3%, +0.3%] | +0.1% [-0.3%, +0.5%] | -0.0% / -0.3% | – |
| chromium | 4 parallel tests sharing one browser | -6.9% [-8.1%, -5.7%] | -6.5% [-8.2%, -4.9%] | +0.4% [-1.7%, +2.5%] | -0.5% / -0.4% | higher in one order only |
| chromium | The README's program | +2.4% [-1.9%, +7.0%] | +0.4% [-3.2%, +4.2%] | -1.9% [-7.2%, +3.6%] | -0.1% / +0.3% | – |
| chromium | A login reused through storage state | +3.6% [+1.5%, +5.6%] | +4.1% [+2.4%, +5.8%] | +0.5% [-1.9%, +3.0%] | -3.1% / -1.8% | – |
| chromium | A popup with a dialog inside it | +2.0% [-1.5%, +5.6%] | +2.6% [-0.8%, +6.1%] | +0.6% [-4.0%, +5.4%] | -2.1% / +1.8% | – |
| chromium | A route that blocks analytics | +0.9% [-2.5%, +4.4%] | +2.4% [-0.2%, +5.2%] | +1.6% [-2.6%, +5.9%] | -4.0% / -4.9% | – |
| chromium | A file upload, from bytes | +5.0% [+2.1%, +8.0%] | +5.2% [+3.1%, +7.3%] | +0.2% [-3.1%, +3.5%] | -2.8% / -5.8% | – |
| chromium | A response's body, from a click | +9.4% [+2.5%, +16.8%] | +8.3% [+3.3%, +13.5%] | -1.0% [-8.4%, +6.9%] | -6.4% / -0.4% | – |
| chromium | Waiting for the navigation a click causes | +1.6% [-1.4%, +4.7%] | +3.3% [-0.1%, +6.8%] | +1.7% [-2.6%, +6.2%] | -3.7% / -6.4% | – |
| chromium | A HAR recorded, then replayed † | +9.1% [+6.2%, +12.1%] | +10.5% [+7.1%, +14.1%] | +1.3% [-2.7%, +5.4%] | -3.1% / -5.2% | inconclusive |
| chromium | The Internet's login | -5.5% [-12.1%, +1.6%] | -1.5% [-7.4%, +4.8%] | +4.3% [-4.8%, +14.3%] | -2.7% / -13.6% | – |
| chromium | The Internet's dynamic controls | -6.6% [-7.7%, -5.6%] | -7.1% [-7.9%, -6.3%] | -0.5% [-1.9%, +0.9%] | +0.0% / -0.3% | – |
| chromium | SauceDemo checkout workflow | -5.8% [-7.9%, -3.7%] | -6.1% [-7.6%, -4.6%] | -0.3% [-2.9%, +2.3%] | -4.2% / -4.0% | – |
| chromium | Books to Scrape paginated catalog | +1.3% [-2.0%, +4.6%] | +1.1% [-2.4%, +4.8%] | -0.1% [-4.7%, +4.6%] | +0.3% / -0.8% | – |
| chromium | TodoMVC React session | -2.3% [-2.9%, -1.7%] | -1.6% [-2.2%, -1.0%] | +0.7% [-0.1%, +1.6%] | -0.2% / -2.5% | – |
| chromium | The Internet's TinyMCE iframe editor | +9.8% [+4.6%, +15.4%] | +8.0% [+2.9%, +13.5%] | -1.6% [-7.9%, +5.1%] | -2.8% / -2.7% | – |
| chromium | The Internet's HTML drag and drop | -6.8% [-11.9%, -1.3%] | -5.2% [-10.4%, +0.3%] | +1.7% [-5.8%, +9.8%] | -5.0% / -2.7% | – |
| chromium | The Internet's infinite scroll | +6.5% [+0.1%, +13.4%] | +9.5% [+2.4%, +17.1%] | +2.8% [-5.9%, +12.2%] | -3.3% / -3.6% | – |
| chromium | The Internet's sortable data tables | -7.5% [-13.5%, -1.0%] | -5.6% [-11.8%, +1.1%] | +2.1% [-6.9%, +11.9%] | -4.1% / -3.8% | – |
| firefox | Launch, first page, and shutdown | +48.2% [+37.0%, +60.4%] | +28.8% [+18.1%, +40.6%] | -13.1% [-22.3%, -2.7%] | -3.6% / -15.6% | behind |
| firefox | 20 pages in one context | -2.7% [-7.6%, +2.4%] | -1.9% [-6.3%, +2.6%] | +0.8% [-5.6%, +7.6%] | +3.1% / +4.7% | – |
| firefox | 300 actions in one session | -29.3% [-30.0%, -28.6%] | -25.6% [-27.1%, -24.1%] | +5.3% [+3.0%, +7.6%] | +0.8% / +1.9% | higher in one order only |
| firefox | 4 parallel tests sharing one browser | -16.7% [-22.2%, -10.8%] | -18.5% [-23.8%, -12.9%] | -2.2% [-10.8%, +7.2%] | +5.1% / +8.8% | – |
| firefox | The README's program | -10.5% [-26.7%, +9.2%] | -8.3% [-25.7%, +13.1%] | +2.5% [-22.3%, +35.3%] | +3.9% / +17.1% | – |
| firefox | A login reused through storage state | -2.3% [-16.9%, +14.8%] | -8.2% [-21.2%, +7.1%] | -6.0% [-24.1%, +16.4%] | +5.2% / +10.8% | – |
| firefox | A popup with a dialog inside it | +9.8% [-10.9%, +35.5%] | +7.7% [-12.8%, +33.0%] | -2.0% [-26.3%, +30.4%] | +2.5% / +10.0% | – |
| firefox | A route that blocks analytics | -5.4% [-26.4%, +21.6%] | -10.3% [-29.3%, +13.8%] | -5.2% [-31.9%, +32.1%] | +3.8% / +1.0% | – |
| firefox | A file upload, from bytes | -18.8% [-37.3%, +5.1%] | -18.9% [-37.0%, +4.5%] | -0.1% [-29.3%, +41.3%] | -0.8% / +0.5% | – |
| firefox | A response's body, from a click | -8.1% [-26.2%, +14.5%] | -1.5% [-20.6%, +22.3%] | +7.2% [-20.2%, +44.0%] | -2.0% / +1.7% | – |
| firefox | Waiting for the navigation a click causes | -9.0% [-24.0%, +8.9%] | -6.1% [-22.5%, +13.8%] | +3.3% [-19.8%, +32.9%] | -2.1% / +9.3% | – |
| firefox | A HAR recorded, then replayed † | -4.1% [-22.1%, +18.0%] | +1.8% [-17.0%, +25.0%] | +6.2% [-19.7%, +40.4%] | -2.1% / -1.7% | – |
| firefox | The Internet's login | +25.7% [+12.0%, +41.1%] | +26.5% [+12.3%, +42.5%] | +0.6% [-14.2%, +18.0%] | -3.4% / -4.1% | behind |
| firefox | The Internet's dynamic controls | -7.7% [-10.0%, -5.3%] | -7.8% [-10.0%, -5.6%] | -0.1% [-3.4%, +3.2%] | +1.0% / -0.7% | – |
| firefox | SauceDemo checkout workflow | +5.4% [-3.0%, +14.5%] | +3.4% [-4.3%, +11.6%] | -1.9% [-12.0%, +9.3%] | +2.9% / +4.2% | – |
| firefox | Books to Scrape paginated catalog | +29.0% [+21.7%, +36.7%] | +24.2% [+16.9%, +32.0%] | -3.7% [-11.1%, +4.3%] | +11.1% / +9.1% | behind |
| firefox | TodoMVC React session | -0.6% [-5.5%, +4.5%] | +2.1% [-2.5%, +6.8%] | +2.7% [-3.8%, +9.6%] | +1.7% / +2.3% | – |
| firefox | The Internet's TinyMCE iframe editor | +10.9% [-1.5%, +25.0%] | +5.7% [-5.4%, +18.1%] | -4.7% [-18.5%, +11.4%] | +2.1% / +3.4% | – |
| firefox | The Internet's infinite scroll | +5.0% [-6.8%, +18.4%] | +6.0% [-7.2%, +21.1%] | +0.9% [-15.0%, +19.8%] | +1.5% / -6.1% | – |
| firefox | The Internet's sortable data tables | +0.8% [-14.0%, +18.2%] | -2.1% [-15.6%, +13.5%] | -3.0% [-21.2%, +19.5%] | +2.4% / -13.8% | – |
| firefox | Launch, first page, and shutdown, with Strider's startup cache on | – | +2.4% [-2.9%, +8.1%] | – | – | main only |

### Failures at either commit

None.

## Paired workflow results

| Browser | Scenario | Strider p50 / p90 | Playwright p50 / p90 | p50 gap | p90 gap |
|---|---|---:|---:|---:|---:|
| chromium | Launch, first page, and shutdown | 428.288 / 458.307 | 389.776 / 399.287 | +9.9% | +14.8% |
| chromium | 20 pages in one context | 2095.248 / 2192.205 | 2251.842 / 2304.735 | -7.0% | -4.9% |
| chromium | 20 pages in one context, emulating focus | 2089.313 / 2186.509 | 2239.153 / 2304.220 | -6.7% | -5.1% |
| chromium | 300 actions in one session | 5183.382 / 5233.367 | 5198.507 / 5199.475 | -0.3% | +0.7% |
| chromium | 4 parallel tests sharing one browser | 1633.711 / 1733.052 | 1759.326 / 1787.339 | -7.1% | -3.0% |
| chromium | The README's program | 188.571 / 203.847 | 185.433 / 200.072 | +1.7% | +1.9% |
| chromium | A login reused through storage state | 558.710 / 574.017 | 539.530 / 557.691 | +3.6% | +2.9% |
| chromium | A popup with a dialog inside it | 276.097 / 301.764 | 272.856 / 295.173 | +1.2% | +2.2% |
| chromium | A route that blocks analytics | 163.799 / 173.639 | 159.692 / 165.828 | +2.6% | +4.7% |
| chromium | A file upload, from bytes | 169.846 / 176.348 | 161.426 / 168.092 | +5.2% | +4.9% |
| chromium | A response's body, from a click | 200.572 / 218.919 | 182.267 / 199.443 | +10.0% | +9.8% |
| chromium | Waiting for the navigation a click causes | 278.937 / 292.966 | 266.129 / 278.323 | +4.8% | +5.3% |
| chromium | A HAR recorded, then replayed | 336.510 / 355.773 | 307.190 / 319.893 | +9.5% | +11.2% |
| chromium | The Internet's login | 434.493 / 535.803 | 454.201 / 508.815 | -4.3% | +5.3% |
| chromium | The Internet's dynamic controls | 3334.029 / 3431.767 | 3582.709 / 3697.854 | -6.9% | -7.2% |
| chromium | SauceDemo checkout workflow | 716.395 / 733.817 | 765.030 / 790.422 | -6.4% | -7.2% |
| chromium | Books to Scrape paginated catalog | 815.467 / 970.046 | 848.359 / 860.600 | -3.9% | +12.7% |
| chromium | TodoMVC React session | 1186.889 / 1202.247 | 1214.452 / 1216.453 | -2.3% | -1.2% |
| chromium | The Internet's TinyMCE iframe editor | 666.236 / 817.253 | 666.329 / 682.388 | -0.0% | +19.8% |
| chromium | The Internet's HTML drag and drop | 519.578 / 649.067 | 582.127 / 600.144 | -10.7% | +8.2% |
| chromium | The Internet's infinite scroll | 452.387 / 599.971 | 449.995 / 466.394 | +0.5% | +28.6% |
| chromium | The Internet's sortable data tables | 483.815 / 650.002 | 557.812 / 569.306 | -13.3% | +14.2% |
| firefox | Launch, first page, and shutdown | 2100.422 / 2856.649 | 1662.268 / 2108.030 | +26.4% | +35.5% |
| firefox | Launch, first page, and shutdown, with Strider's startup cache on | 1614.918 / 2036.515 | 1599.678 / 1793.316 | +1.0% | +13.6% |
| firefox | 20 pages in one context | 7369.237 / 8144.063 | 7396.796 / 9568.549 | -0.4% | -14.9% |
| firefox | 300 actions in one session | 5961.645 / 6251.075 | 7968.082 / 8388.238 | -25.2% | -25.5% |
| firefox | 4 parallel tests sharing one browser | 2815.047 / 3168.937 | 3373.852 / 4335.811 | -16.6% | -26.9% |
| firefox | The README's program | 394.653 / 602.501 | 393.518 / 1307.384 | +0.3% | -53.9% |
| firefox | A login reused through storage state | 1241.826 / 1358.023 | 1170.748 / 2492.661 | +6.1% | -45.5% |
| firefox | A popup with a dialog inside it | 674.958 / 771.728 | 548.814 / 1881.670 | +23.0% | -59.0% |
| firefox | A route that blocks analytics | 328.323 / 359.858 | 328.737 / 1410.866 | -0.1% | -74.5% |
| firefox | A file upload, from bytes | 289.007 / 424.031 | 314.389 / 1375.661 | -8.1% | -69.2% |
| firefox | A response's body, from a click | 407.927 / 485.626 | 366.725 / 1443.134 | +11.2% | -66.3% |
| firefox | Waiting for the navigation a click causes | 467.090 / 533.283 | 457.827 / 1336.391 | +2.0% | -60.1% |
| firefox | A HAR recorded, then replayed | 695.445 / 855.037 | 598.422 / 1527.750 | +16.2% | -44.0% |
| firefox | The Internet's login | 850.758 / 946.664 | 598.613 / 1178.699 | +42.1% | -19.7% |
| firefox | The Internet's dynamic controls | 3507.564 / 3559.583 | 3760.148 / 4293.598 | -6.7% | -17.1% |
| firefox | SauceDemo checkout workflow | 1172.901 / 1288.800 | 1087.977 / 1717.364 | +7.8% | -25.0% |
| firefox | Books to Scrape paginated catalog | 2043.092 / 2176.312 | 1615.125 / 2272.856 | +26.5% | -4.2% |
| firefox | TodoMVC React session | 2059.566 / 2169.460 | 1967.766 / 2533.590 | +4.7% | -14.4% |
| firefox | The Internet's TinyMCE iframe editor | 1036.053 / 1125.775 | 890.062 / 1701.894 | +16.4% | -33.9% |
| firefox | The Internet's infinite scroll | 755.630 / 892.152 | 683.967 / 1300.119 | +10.5% | -31.4% |
| firefox | The Internet's sortable data tables | 748.997 / 825.948 | 703.003 / 1460.668 | +6.5% | -43.5% |

Scenarios without Playwright twins have no comparison gap. Unsupported comparisons and Chromium-only diagnostics are labeled in each run's detailed report.

## Reproduction and evidence

See [the scenario instructions](README.md) for the executable regeneration command, workload sizes and pinned browser provisioning. Inputs are the preserved measurements.json files; an optional source-bound context file retains reviewed correctness observations. Raw ordered attempts, recording validation, source snapshots/hashes, exact browser versions, executable hashes and launch settings remain in the external evidence directories. Detailed reports below are generated from those same measurements, including their original metadata and source.

## chromium detailed report

*Written by `pnpm scenarios` on 2026-12-27: Chrome/155.0.8059.79 155.0.8059.79, the integration environment's, driven headless by Strider at `275e066` and by Playwright 1.64.1 through `playwright-core`; Node v24.21.0; Intel(R) Xeon(R) 6975P-C, 4 threads, 15 GiB, Linux 7.0.0-1018-aws, load 4.6 3.9 3.6 at the end. Timings are each scenario's wall time over 20 scheduled runs after one that warms it up, which libraries take turns going first in; so they move with whatever else the machine runs. Regenerate from saved measurements with `pnpm scenarios:report`.*

```json
{
  "diagnosticFailures": [],
  "engine": "chromium",
  "stockExecutable": "/nix/store/ini1ifgvcsvw48x4mxawrv9jvbdwn70p-chromium-155.0.8059.79/bin/chromium",
  "playwrightOptions": {
    "executablePath": "/nix/store/ini1ifgvcsvw48x4mxawrv9jvbdwn70p-chromium-155.0.8059.79/bin/chromium",
    "headless": true
  },
  "launchArguments": {
    "strider": [
      "/nix/store/xaaviz84rjj4pm3k6rq1rvz5pja1a77q-chromium-unwrapped-155.0.8059.79/libexec/chromium/chromium",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-service-autorun",
      "--disable-infobars",
      "--disable-sync",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-default-apps",
      "--disable-client-side-phishing-detection",
      "--disable-domain-reliability",
      "--disable-breakpad",
      "--disable-hang-monitor",
      "--disable-prompt-on-repost",
      "--disable-component-extensions-with-background-pages",
      "--disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,AvoidCorsURLLoaderRestartOnRedirect,HttpsUpgrades,HttpsFirstBalancedMode,EventTimingIgnorePresentationTimeFromUnexpectedFrameSource",
      "--metrics-recording-only",
      "--password-store=basic",
      "--use-mock-keychain",
      "--headless",
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      "--remote-debugging-pipe",
      "--user-data-dir=/tmp/nix-shell.n1CvLx/strider-chromium-UevXYZ",
      "--no-startup-window"
    ],
    "playwright": [
      "/nix/store/xaaviz84rjj4pm3k6rq1rvz5pja1a77q-chromium-unwrapped-155.0.8059.79/libexec/chromium/chromium",
      "--disable-field-trial-config",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-back-forward-cache",
      "--disable-breakpad",
      "--disable-client-side-phishing-detection",
      "--disable-component-extensions-with-background-pages",
      "--disable-component-update",
      "--no-default-browser-check",
      "--disable-default-apps",
      "--disable-dev-shm-usage",
      "--disable-edgeupdater",
      "--disable-extensions",
      "--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,BlockOriginHeaderModificationOnRedirect,AvoidCorsURLLoaderRestartOnRedirect,Translate,AutoDeElevate,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion",
      "--enable-features=CDPScreenshotNewSurface",
      "--allow-pre-commit-input",
      "--disable-hang-monitor",
      "--disable-ipc-flooding-protection",
      "--disable-popup-blocking",
      "--disable-prompt-on-repost",
      "--disable-renderer-backgrounding",
      "--disable-updater-scheduler",
      "--force-color-profile=srgb",
      "--metrics-recording-only",
      "--no-first-run",
      "--password-store=basic",
      "--use-mock-keychain",
      "--no-service-autorun",
      "--export-tagged-pdf",
      "--disable-search-engine-choice-screen",
      "--unsafely-disable-devtools-self-xss-warnings",
      "--edge-skip-compat-layer-relaunch",
      "--disable-infobars",
      "--disable-search-engine-choice-screen",
      "--disable-sync",
      "--enable-unsafe-swiftshader",
      "--headless",
      "--hide-scrollbars",
      "--mute-audio",
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      "--no-sandbox",
      "--user-data-dir=/tmp/nix-shell.n1CvLx/playwright_chromiumdev_profile-sMlLRA",
      "--remote-debugging-pipe",
      "--no-startup-window"
    ]
  },
  "stockInfo": {
    "product": "Chrome/155.0.8059.79",
    "version": "155.0.8059.79",
    "protocol": "cdp",
    "revision": "1.3"
  },
  "executableHashes": {
    "strider": "c821d8cccbf653b255a6950911846cc17b9b1eae7bb143e49143cd5e0d693653",
    "playwright": "c821d8cccbf653b255a6950911846cc17b9b1eae7bb143e49143cd5e0d693653"
  },
  "stockVersion": "155.0.8059.79",
  "playwrightVersion": "155.0.8059.79",
  "sourceCommit": "275e0664558a07bdc93c0d3efef2bab0cc61c56c",
  "sourceHashes": {
    "bin.ts": "076572804ffa9dbb331d26a9f0e2fd77b91ca266d1f2e7cff87653963516189b",
    "options.ts": "3f5475b492bd74e7963c6dbdf0520cb6c302f53f9731ee66709e36457540e0a2",
    "metadata.ts": "68119e973970f84dca76b9bf92ae0e2d4de94855030ce7527537e1a173fb1f11",
    "runner.ts": "49ef8208d6ef51032dcb5fb238d245c250d3fce14b6044c9155583918675ec30",
    "failures.ts": "f6f90214af9b2ba8d69e15de332261f25c9bc4c402483f202611d2d6c9318111",
    "report.ts": "d0074bdca0540df95415a166b3cfd149b9a4d5a13573ed29057b1b7909cd718d",
    "scenarios.ts": "2c9e95cffa02063ba449a7fb4cd3eb846a05851b0539c4c0a96eacbca26cee4b",
    "site.ts": "41a23341cb0981932e9b1f402adb26f0828a20e82a203abcafb2a08c4eb4993f",
    "recordings.ts": "dcfb5586b111d34c95f96056cf20d723bc2cca77f79a126a4210f8c09653d994",
    "measure.ts": "0ac16c63a87122ce933a799cb03e3245ecc2ac57fc749285776cbb9777253523"
  },
  "lockHash": "047f2b37cf1c3d376c737b222b746748701e3bd0ea36be7c5f479c57df1b3547",
  "flakeHash": "2b95afcf390cc6c96d5f58385cdea6b2c4c2c381d11505332964c4ad72efbcad",
  "recordings": {
    "the-internet": "9f24d5f732b7fba32fce126a35635454d55cdee87af9c7f3bd885f1deca4bdbf",
    "saucedemo": "427b90d25106b721f34395d8161f67f5152e3b19b8e6c929efb77f9a900f95bc",
    "books-toscrape": "0d35a68ec5e4a7a30c01461ac0205326989c1fb77fedf9c111f26b2be5407abd",
    "todomvc": "676b60f63e669def2116237dedf53ffafe96a821c3b9be928b25bcc46af1f623",
    "the-internet-workflows": "441c9cf8295eaeb003a67391d05e0a3b55aba0a660d6514bee209b8a9c1485ac"
  },
  "environment": {
    "STRIDER_ENVIRONMENT": "nix-integration",
    "FONTCONFIG_FILE": "/nix/store/bz56ni47jdlh7wn0s5q3xg5vh01g3gn6-fonts.conf",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
    "TZ": "UTC",
    "ALSA_CONFIG_PATH": "/nix/store/hyf72vxzfaj8z6r227a5373nkk3vazhr-strider-no-sound-card.conf"
  },
  "fairness": "Same pinned stock executable; each library retains its default launch arguments.",
  "launchBoundary": "Fresh browser through verified first page and shutdown, one warmup then alternating pairs; no filesystem cache reset."
}
```


### Scenarios

Each scenario is written once with each library, doing the same work, against the local site (`src/site.ts`), or a public demo site replayed from a recording, so a run sends nothing to anyone. A run is the whole scenario: its contexts and pages made and closed.

| Scenario | Strider | Playwright | Strider read | Playwright read | Lines, Strider / Playwright | p50 gap | p90 gap |
|---|---|---|---|---|---|---|---|
| Launch, first page, and shutdown | p50 428 ms (p90 458 ms); 20/20 successful | p50 390 ms (p90 399 ms); 20/20 successful | ✓ `0` | ✓ `0` | 0 / – | +9.9% | +14.8% |
| 20 pages in one context | p50 2095 ms (p90 2192 ms); 20/20 successful | p50 2252 ms (p90 2305 ms); 20/20 successful | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | 13 / 17 | -7.0% | -4.9% |
| 20 pages in one context, emulating focus | p50 2089 ms (p90 2187 ms); 20/20 successful | p50 2239 ms (p90 2304 ms); 20/20 successful | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | 13 / 17 | -6.7% | -5.1% |
| 300 actions in one session | p50 5183 ms (p90 5233 ms); 20/20 successful | p50 5199 ms (p90 5199 ms); 20/20 successful | ✓ `150:value-149` | ✓ `150:value-149` | 9 / 14 | -0.3% | +0.7% |
| 4 parallel tests sharing one browser | p50 1634 ms (p90 1733 ms); 20/20 successful | p50 1759 ms (p90 1787 ms); 20/20 successful | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | 16 / 15 | -7.1% | -3.0% |
| The README's program | p50 189 ms (p90 204 ms); 20/20 successful | p50 185 ms (p90 200 ms); 20/20 successful | ✓ `Added to cart` | ✓ `Added to cart` | 7 / 11 | +1.7% | +1.9% |
| A login reused through storage state | p50 559 ms (p90 574 ms); 20/20 successful | p50 540 ms (p90 558 ms); 20/20 successful | ✓ `Signed in` | ✓ `Signed in` | 15 / 24 | +3.6% | +2.9% |
| A popup with a dialog inside it | p50 276 ms (p90 302 ms); 20/20 successful | p50 273 ms (p90 295 ms); 20/20 successful | ✓ `Allowed` | ✓ `Allowed` | 11 / 15 | +1.2% | +2.2% |
| A route that blocks analytics | p50 164 ms (p90 174 ms); 20/20 successful | p50 160 ms (p90 166 ms); 20/20 successful | ✓ `analytics blocked` | ✓ `analytics blocked` | 7 / 11 | +2.6% | +4.7% |
| A file upload, from bytes | p50 170 ms (p90 176 ms); 20/20 successful | p50 161 ms (p90 168 ms); 20/20 successful | ✓ `receipt.txt:4` | ✓ `receipt.txt:4` | 9 / 15 | +5.2% | +4.9% |
| A response's body, from a click | p50 201 ms (p90 219 ms); 20/20 successful | p50 182 ms (p90 199 ms); 20/20 successful | ✓ `tea × 1` | ✓ `tea × 1` | 15 / 15 | +10.0% | +9.8% |
| Waiting for the navigation a click causes | p50 279 ms (p90 293 ms); 20/20 successful | p50 266 ms (p90 278 ms); 20/20 successful | ✓ `Orders` | ✓ `Orders` | 8 / 11 | +4.8% | +5.3% |
| A HAR recorded, then replayed | p50 337 ms (p90 356 ms); 20/20 successful | p50 307 ms (p90 320 ms); 20/20 successful | ✓ `42 sold` | ✓ `42 sold` | 16 / 21 | +9.5% | +11.2% |
| The Internet's login | p50 434 ms (p90 536 ms); 20/20 successful | p50 454 ms (p90 509 ms); 20/20 successful | ✓ `Secure Area` | ✓ `Secure Area` | 12 / 15 | -4.3% | +5.3% |
| The Internet's dynamic controls | p50 3334 ms (p90 3432 ms); 20/20 successful | p50 3583 ms (p90 3698 ms); 20/20 successful | ✓ `Strider` | ✓ `Strider` | 13 / 15 | -6.9% | -7.2% |
| SauceDemo checkout workflow | p50 716 ms (p90 734 ms); 20/20 successful | p50 765 ms (p90 790 ms); 20/20 successful | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | 29 / 33 | -6.4% | -7.2% |
| Books to Scrape paginated catalog | p50 815 ms (p90 970 ms); 20/20 successful | p50 848 ms (p90 861 ms); 20/20 successful | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | 27 / 29 | -3.9% | +12.7% |
| TodoMVC React session | p50 1187 ms (p90 1202 ms); 20/20 successful | p50 1214 ms (p90 1216 ms); 20/20 successful | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | 35 / 39 | -2.3% | -1.2% |
| The Internet's TinyMCE iframe editor | p50 666 ms (p90 817 ms); 20/20 successful | p50 666 ms (p90 682 ms); 20/20 successful | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | 20 / 24 | -0.0% | +19.8% |
| The Internet's HTML drag and drop | p50 520 ms (p90 649 ms); 20/20 successful | p50 582 ms (p90 600 ms); 20/20 successful | ✓ `B-A,A-B,B-A` | ✓ `B-A,A-B,B-A` | 14 / 22 | -10.7% | +8.2% |
| The Internet's infinite scroll | p50 452 ms (p90 600 ms); 20/20 successful | p50 450 ms (p90 466 ms); 20/20 successful | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | 20 / 24 | +0.5% | +28.6% |
| The Internet's sortable data tables | p50 484 ms (p90 650 ms); 20/20 successful | p50 558 ms (p90 569 ms); 20/20 successful | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | 25 / 29 | -13.3% | +14.2% |

Gaps are (Strider / Playwright − 1) × 100, positive means Strider is slower. p50 uses the existing upper-median estimator and p90 the sorted sample at floor(0.9 × n). Gaps are withheld if either library failed. Timing counts are successful/attempted repetitions; failed attempts are excluded from statistics. Initial outcomes above are retained separately.


Chromium diagnostics below are grouped sequential controls, not paired Firefox comparisons or performance gates.

### Chromium only: what a waiting expectation costs the page (Q82)

Strider evaluates a waiting expectation at every animation frame (QUIRKS.md, Q82). A page animating 200 of its 3000 elements each frame shows `#ready` after 3000 ms; the renderers' CPU time per second is read from `/proc` while each library waits for it, and while each leaves the page alone for as long.

| | Renderer CPU per second |
|---|---|
| Strider, idle | p50 389 ms (p90 393 ms) |
| Strider, `Expect.toBeVisible` waiting | p50 458 ms (p90 471 ms) |
| Playwright, idle | p50 393 ms (p90 407 ms) |
| Playwright, `locator.waitFor()` waiting | p50 371 ms (p90 384 ms) |

### Chromium only: what an interceptor installed costs a load (Q103)

Strider keeps Chromium's `Fetch` interceptor enabled. The public page layer also handles authentication challenges, which pauses document requests at their request stage even without a user route; subresources are not all paused. The no-route row therefore includes that retained scheduling and interception cost. Q103's historical no-match-only description does not describe this full page workload. A page with 300 images, each a request, loaded to its `load` event:

| | Load |
|---|---|
| Strider, no user route (document challenge interception retained) | p50 330 ms (p90 384 ms) |
| Strider, a route matching nothing on the page | p50 375 ms (p90 386 ms) |
| Playwright, no route | p50 285 ms (p90 303 ms) |
| Playwright, a route matching nothing on the page | p50 374 ms (p90 380 ms) |

### What each leaves for a page to see

What a page's own script reads about the browser driving it (`/tells` in `src/site.ts`), headless, as each launches by default:

| | Strider | Playwright |
|---|---|---|
| navigator.webdriver | true | true |
| userAgent says HeadlessChrome | true | true |
| Runtime.enable observed | false | false |
| window.chrome | object | object |
| window.chrome.runtime | undefined | undefined |
| navigator.plugins.length | 5 | 5 |
| navigator.languages | en-US,en | en-US,en |
| outer size | 780×580 | 1280×720 |
| inner size | 780×493 | 1280×720 |
| screen size | 800×600 | 1280×720 |
| Notification.permission / query | default / prompt | default / prompt |
| WebGL renderer | ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver) | ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver) |
| globals added | 0 | 0 |

The arguments each launched Chromium with:

```
Strider:    --no-first-run --no-default-browser-check --no-service-autorun --disable-infobars --disable-sync --disable-component-update --disable-background-networking --disable-default-apps --disable-client-side-phishing-detection --disable-domain-reliability --disable-breakpad --disable-hang-monitor --disable-prompt-on-repost --disable-component-extensions-with-background-pages --disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,AvoidCorsURLLoaderRestartOnRedirect,HttpsUpgrades,HttpsFirstBalancedMode,EventTimingIgnorePresentationTimeFromUnexpectedFrameSource --metrics-recording-only --password-store=basic --use-mock-keychain --headless --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4 --remote-debugging-pipe --user-data-dir=/tmp/nix-shell.n1CvLx/strider-chromium-UevXYZ --no-startup-window
Playwright: --disable-field-trial-config --disable-background-networking --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-back-forward-cache --disable-breakpad --disable-client-side-phishing-detection --disable-component-extensions-with-background-pages --disable-component-update --no-default-browser-check --disable-default-apps --disable-dev-shm-usage --disable-edgeupdater --disable-extensions --disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,BlockOriginHeaderModificationOnRedirect,AvoidCorsURLLoaderRestartOnRedirect,Translate,AutoDeElevate,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion --enable-features=CDPScreenshotNewSurface --allow-pre-commit-input --disable-hang-monitor --disable-ipc-flooding-protection --disable-popup-blocking --disable-prompt-on-repost --disable-renderer-backgrounding --disable-updater-scheduler --force-color-profile=srgb --metrics-recording-only --no-first-run --password-store=basic --use-mock-keychain --no-service-autorun --export-tagged-pdf --disable-search-engine-choice-screen --unsafely-disable-devtools-self-xss-warnings --edge-skip-compat-layer-relaunch --disable-infobars --disable-search-engine-choice-screen --disable-sync --enable-unsafe-swiftshader --headless --hide-scrollbars --mute-audio --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4 --no-sandbox --user-data-dir=/tmp/nix-shell.n1CvLx/playwright_chromiumdev_profile-sMlLRA --remote-debugging-pipe --no-startup-window
```

### The code

#### Launch, first page, and shutdown

Launches a fresh browser, creates one page, loads and reads the local fixture, then closes the page/context and browser. Includes shutdown equally on both sides.

```ts
// Launch implementation: bin.ts in the retained source artifacts.
```

#### 20 pages in one context

Keeps 20 pages open, navigating and clicking once on each, then checks every counter before closing the context.

```ts
const manyPagesStrider = Effect.fn("many pages")(function*(origin: string) {
  const context = yield* Browser.newContext()
  const pages = []
  for (let i = 0; i < 20; i++) {
    const page = yield* context.newPage
    yield* page.goto(`${origin}/benchmark`)
    yield* page.getByRole("button", { name: "Increment" }).click()
    pages.push(page)
  }
  const values = []
  for (const page of pages) values.push(yield* page.locator("#count").readText)
  return values.join(",")
})
```

```ts
const manyPagesPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const context = await browser.newContext()
  try {
    const pages = []
    for (let i = 0; i < 20; i++) {
      const page = await context.newPage()
      await page.goto(`${origin}/benchmark`)
      await page.getByRole("button", { name: "Increment" }).click()
      pages.push(page)
    }
    const values = []
    for (const page of pages) values.push(await page.locator("#count").textContent())
    return values.join(",")
  } finally {
    await context.close()
  }
}
```

#### 20 pages in one context, emulating focus

As 20 pages in one context, with Strider's context emulating focus, where Chromium opens its pages as tabs; Playwright is unchanged, as it always emulates focus.

```ts
const manyPagesEmulatedStrider = Effect.fn("many pages emulated")(function*(origin: string) {
  const context = yield* Browser.newContext({ focus: "emulated" })
  const pages = []
  for (let i = 0; i < 20; i++) {
    const page = yield* context.newPage
    yield* page.goto(`${origin}/benchmark`)
    yield* page.getByRole("button", { name: "Increment" }).click()
    pages.push(page)
  }
  const values = []
  for (const page of pages) values.push(yield* page.locator("#count").readText)
  return values.join(",")
})
```

```ts
const manyPagesEmulatedPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const context = await browser.newContext()
  try {
    const pages = []
    for (let i = 0; i < 20; i++) {
      const page = await context.newPage()
      await page.goto(`${origin}/benchmark`)
      await page.getByRole("button", { name: "Increment" }).click()
      pages.push(page)
    }
    const values = []
    for (const page of pages) values.push(await page.locator("#count").textContent())
    return values.join(",")
  } finally {
    await context.close()
  }
}
```

#### 300 actions in one session

Runs 150 fill/click pairs in one page and context, then verifies the counter and final input value.

```ts
const longSessionStrider = Effect.fn("long session")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/benchmark`)
  for (let i = 0; i < 150; i++) {
    yield* page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
    yield* page.getByRole("button", { name: "Increment" }).click()
  }
  return `${yield* page.locator("#count").readText}:${yield* page.getByRole("textbox", { name: "Name" }).readValue}`
})
```

```ts
const longSessionPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/benchmark`)
    for (let i = 0; i < 150; i++) {
      await page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
      await page.getByRole("button", { name: "Increment" }).click()
    }
    return `${await page.locator("#count").textContent()}:${await page.getByRole("textbox", { name: "Name" })
      .inputValue()}`
  } finally {
    await page.close()
  }
}
```

#### 4 parallel tests sharing one browser

Runs four isolated contexts concurrently, with 25 fill/click pairs in each, then verifies all four counters and input values.

```ts
const parallelTestsStrider = (origin: string) =>
  Effect.forEach(
    Array.from({ length: 4 }),
    () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/benchmark`)
        for (let i = 0; i < 25; i++) {
          yield* page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
          yield* page.getByRole("button", { name: "Increment" }).click()
        }
        return `${yield* page.locator("#count").readText}:${yield* page.getByRole("textbox", { name: "Name" })
          .readValue}`
      })),
    { concurrency: 4 }
  ).pipe(Effect.map((values) => values.join(",")))
```

```ts
const parallelTestsPlaywright = async (browser: Playwright.Browser, origin: string) =>
  (await Promise.all(Array.from({ length: 4 }, async () => {
    const page = await browser.newPage()
    try {
      await page.goto(`${origin}/benchmark`)
      for (let i = 0; i < 25; i++) {
        await page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
        await page.getByRole("button", { name: "Increment" }).click()
      }
      return `${await page.locator("#count").textContent()}:${await page.getByRole("textbox", { name: "Name" })
        .inputValue()}`
    } finally {
      await page.close()
    }
  }))).join(",")
```

#### The README's program

Opens a page, clicks a button, waits for what it shows, and reads it: the README's first program.

```ts
const readmeStrider = Effect.fn("readme")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/`)
  yield* page.getByRole("button", { name: "Add to cart" }).click()
  yield* page.getByText("Added to cart").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const readmePlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/`)
    await page.getByRole("button", { name: "Add to cart" }).click()
    await page.getByText("Added to cart").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A login reused through storage state

Signs in once, keeps the context's storage state, and opens a later page in a new context already signed in.

```ts
const loginStrider = Effect.fn("login")(function*(origin: string) {
  const state = yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    yield* page.goto(`${origin}/login`)
    yield* page.getByLabel("Email").fill("me@example.com")
    yield* page.getByLabel("Password").fill("hunter2")
    yield* page.getByRole("button", { name: "Sign in" }).click()
    yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
    return yield* page.context.exportStorageState
  }))
  const page = yield* Browser.newPage({ storageState: state })
  yield* page.goto(`${origin}/account`)
  yield* page.getByText("theme: dark").pipe(Expect.toBeVisible)
  return yield* page.getByRole("heading").readText
})
```

```ts
const loginPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const first = await browser.newContext()
  let state: Awaited<ReturnType<Playwright.BrowserContext["storageState"]>>
  try {
    const page = await first.newPage()
    await page.goto(`${origin}/login`)
    await page.getByLabel("Email").fill("me@example.com")
    await page.getByLabel("Password").fill("hunter2")
    await page.getByRole("button", { name: "Sign in" }).click()
    await page.getByText("Welcome").waitFor()
    state = await first.storageState()
  } finally {
    await first.close()
  }
  const context = await browser.newContext({ storageState: state })
  try {
    const page = await context.newPage()
    await page.goto(`${origin}/account`)
    await page.getByText("theme: dark").waitFor()
    return (await page.getByRole("heading").textContent()) ?? ""
  } finally {
    await context.close()
  }
}
```

#### A popup with a dialog inside it

Waits for the popup a click opens, accepts every dialog in it, and acts in it.

```ts
const popupStrider = Effect.fn("popup")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/connect`)
  const popups = yield* Popup.next(page)
  yield* page.getByText("Connect account").click()
  const popup = yield* popups
  yield* Dialog.handle(popup, Dialog.acceptAll)
  yield* popup.getByRole("button", { name: "Allow" }).click()
  yield* popup.getByText("Allowed").pipe(Expect.toBeVisible)
  return yield* popup.locator("#out").readText
})
```

```ts
const popupPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/connect`)
    const popupOpened = page.waitForEvent("popup")
    await page.getByText("Connect account").click()
    const popup = await popupOpened
    popup.on("dialog", (dialog) => dialog.accept())
    await popup.getByRole("button", { name: "Allow" }).click()
    await popup.getByText("Allowed").waitFor()
    return (await popup.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A route that blocks analytics

Aborts every request to the page's analytics with a route, declared before the page loads.

```ts
const blockStrider = Effect.fn("block")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.route(`${origin}/analytics/**`, () => Route.abort())
  yield* page.goto(`${origin}/tracked`)
  yield* page.getByText("analytics blocked").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const blockPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.route(`${origin}/analytics/**`, (route) => route.abort())
    await page.goto(`${origin}/tracked`)
    await page.getByText("analytics blocked").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A file upload, from bytes

Sets a file input from bytes the program makes, with no file on disk.

```ts
const uploadStrider = Effect.fn("upload")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/upload`)
  yield* page.getByLabel("Receipt").setInputFiles([
    FileInput.bytes("receipt.txt", "text/plain", new TextEncoder().encode("paid"))
  ])
  yield* page.getByText("receipt.txt:4").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const uploadPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/upload`)
    await page.getByLabel("Receipt").setInputFiles({
      name: "receipt.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("paid")
    })
    await page.getByText("receipt.txt:4").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A response's body, from a click

Subscribes to the response a click causes, before the click, and decodes its JSON body with a schema.

```ts
const Cart = Schema.Struct({
  items: Schema.Array(Schema.Struct({ sku: Schema.String, quantity: Schema.Number }))
})

const responseStrider = Effect.fn("response")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/cart`)
  const added = yield* NetworkResponse.next(page, {
    url: `${origin}/api/cart`,
    method: "POST",
    body: HttpIncomingMessage.schemaBodyJson(Cart)
  })
  yield* page.getByRole("button", { name: "Add to cart" }).click()
  const { body } = yield* added
  return body.items.map((item) => `${item.sku} × ${item.quantity}`).join(", ")
})
```

```ts
const responsePlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/cart`)
    const added = page.waitForResponse((response) =>
      response.url() === `${origin}/api/cart` && response.request().method() === "POST"
    )
    await page.getByRole("button", { name: "Add to cart" }).click()
    const response = await added
    const cart = (await response.json()) as { items: ReadonlyArray<{ sku: string; quantity: number }> }
    return cart.items.map((item) => `${item.sku} × ${item.quantity}`).join(", ")
  } finally {
    await page.close()
  }
}
```

#### Waiting for the navigation a click causes

Subscribes to the navigation a click causes, before the click, then waits for it.

```ts
const navigationStrider = Effect.fn("navigation")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/home`)
  const orders = yield* PageNavigation.next(page, { url: `${origin}/orders` })
  yield* page.getByRole("link", { name: "Orders" }).click()
  yield* orders
  return yield* page.getByRole("heading").readText
})
```

```ts
const navigationPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/home`)
    await page.getByRole("link", { name: "Orders" }).click()
    await page.waitForURL(`${origin}/orders`)
    return (await page.getByRole("heading").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A HAR recorded, then replayed

Records a page's traffic to a HAR, then serves a new page entirely from the recording.

```ts
const harStrider = Effect.fn("har")(function*(origin: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* fs.makeTempFileScoped({ suffix: ".har" })
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed", inFlightAtStop: "wait" })
    yield* page.goto(`${origin}/report`)
    yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
    yield* har.exportHar(path)
  }))
  const page = yield* Browser.newPage()
  yield* page.route("**/*", yield* Route.fromHar(path))
  yield* page.goto(`${origin}/report`)
  yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const harPlaywright = async (browser: Playwright.Browser, origin: string, files: Files) => {
  const path = files.temporary("report-playwright.har")
  const recording = await browser.newContext({ recordHar: { path, content: "embed" } })
  try {
    const page = await recording.newPage()
    await page.goto(`${origin}/report`)
    await page.getByText("42 sold").waitFor()
  } finally {
    await recording.close()
  }
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(path, { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(`${origin}/report`)
    await page.getByText("42 sold").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await context.close()
  }
}
```

#### The Internet's login

Logs in on The Internet's demo login page.

```ts
const theInternet = "https://the-internet.herokuapp.com"

const theInternetStrider = Effect.fn("the-internet")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
  const page = yield* context.newPage
  yield* page.goto(`${theInternet}/login`)
  yield* page.getByLabel("Username").fill("tomsmith")
  yield* page.getByLabel("Password").fill("SuperSecretPassword!")
  yield* page.getByRole("button", { name: "Login" }).click()
  yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
  return yield* page.getByRole("heading", { level: 2 }).readText
})
```

```ts
const theInternetPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(`${theInternet}/login`)
    await page.getByLabel("Username").fill("tomsmith")
    await page.getByLabel("Password").fill("SuperSecretPassword!")
    await page.getByRole("button", { name: "Login" }).click()
    await page.getByText("You logged into a secure area!").waitFor()
    return (await page.getByRole("heading", { level: 2 }).textContent()) ?? ""
  } finally {
    await context.close()
  }
}
```

#### The Internet's dynamic controls

Enables a text box that a script enables three seconds later, and fills it as soon as it can.

```ts
const controls = "https://the-internet.herokuapp.com/dynamic_controls"

const controlsStrider = Effect.fn("controls")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
  const page = yield* context.newPage
  yield* page.goto(controls)
  yield* page.getByRole("button", { name: "Enable" }).click()
  // A script enables the box three seconds later: fill waits for it
  const input = page.getByRole("textbox")
  yield* input.fill("Strider")
  yield* page.getByText("It's enabled!").pipe(Expect.toBeVisible)
  return yield* input.readValue
})
```

```ts
const controlsPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(controls)
    await page.getByRole("button", { name: "Enable" }).click()
    const input = page.getByRole("textbox")
    await input.fill("Strider")
    await page.getByText("It's enabled!").waitFor()
    return await input.inputValue()
  } finally {
    await context.close()
  }
}
```

#### SauceDemo checkout workflow

Logs in to SauceDemo, sorts by price low to high, adds three items, removes one in the cart, completes checkout, and checks the total and confirmation.

```ts
const saucedemoStrider = Effect.fn("saucedemo")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("saucedemo")))
  const page = yield* context.newPage
  yield* page.goto(saucedemo)
  yield* page.getByPlaceholder("Username").fill("standard_user")
  yield* page.getByPlaceholder("Password").fill("secret_sauce")
  yield* page.getByRole("button", { name: "Login" }).click()
  yield* page.locator(".inventory_item").first.pipe(Expect.toBeVisible)
  yield* page.locator("[data-test='product-sort-container']").selectOption({ value: "lohi" })
  for (let i = 0; i < 3; i++) {
    yield* page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
  }
  yield* page.locator(".shopping_cart_link").click()
  yield* page.locator(".cart_item").first.pipe(Expect.toBeVisible)
  yield* page.locator(".cart_item").first.getByRole("button", { name: "Remove" }).click()
  yield* page.getByRole("button", { name: "Checkout" }).click()
  yield* page.getByPlaceholder("First Name").fill("Ada")
  yield* page.getByPlaceholder("Last Name").fill("Lovelace")
  yield* page.getByPlaceholder("Zip/Postal Code").fill("90210")
  yield* page.getByRole("button", { name: "Continue" }).click()
  yield* page.locator(".summary_total_label").pipe(Expect.toBeVisible)
  const itemCount = yield* page.locator(".cart_item").count
  const total = yield* page.locator(".summary_total_label").readText
  yield* page.getByRole("button", { name: "Finish" }).click()
  yield* page.locator(".complete-header").pipe(Expect.toBeVisible)
  const heading = yield* page.locator(".complete-header").readText
  return `${itemCount} | ${total} | ${heading}`
})
```

```ts
const saucedemoPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("saucedemo"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(saucedemo)
    await page.getByPlaceholder("Username").fill("standard_user")
    await page.getByPlaceholder("Password").fill("secret_sauce")
    await page.getByRole("button", { name: "Login" }).click()
    await page.locator(".inventory_item").first().waitFor()
    await page.locator("[data-test='product-sort-container']").selectOption("lohi")
    for (let i = 0; i < 3; i++) {
      await page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
    }
    await page.locator(".shopping_cart_link").click()
    await page.locator(".cart_item").first().waitFor()
    await page.locator(".cart_item").first().getByRole("button", { name: "Remove" }).click()
    await page.getByRole("button", { name: "Checkout" }).click()
    await page.getByPlaceholder("First Name").fill("Ada")
    await page.getByPlaceholder("Last Name").fill("Lovelace")
    await page.getByPlaceholder("Zip/Postal Code").fill("90210")
    await page.getByRole("button", { name: "Continue" }).click()
    await page.locator(".summary_total_label").waitFor()
    const itemCount = await page.locator(".cart_item").count()
    const total = (await page.locator(".summary_total_label").textContent()) ?? ""
    await page.getByRole("button", { name: "Finish" }).click()
    await page.locator(".complete-header").waitFor()
    const heading = (await page.locator(".complete-header").textContent()) ?? ""
    return `${itemCount} | ${total} | ${heading}`
  } finally {
    await context.close()
  }
}
```

#### Books to Scrape paginated catalog

Navigates through two paginated categories on Books to Scrape, reading every book's title attribute and price across four pages.

```ts
const booksToscrapeStrider = Effect.fn("books-toscrape")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("books-toscrape")))
  const page = yield* context.newPage
  yield* page.goto(booksHome)
  const titles: Array<string> = []
  let totalPence = 0
  const collectPage = Effect.gen(function*() {
    for (const card of yield* page.locator("article.product_pod").all) {
      titles.push(Option.getOrElse(yield* card.locator("h3 a").readAttribute("title"), () => ""))
      totalPence += parsePence(yield* card.locator(".price_color").readText)
    }
  })
  for (const category of booksCategories) {
    const nav1 = yield* PageNavigation.next(page, { url: category.page1 })
    yield* page.getByRole("link", { name: category.name }).click()
    yield* nav1
    yield* page.getByText("Page 1 of 2").pipe(Expect.toBeVisible)
    yield* collectPage
    const nav2 = yield* PageNavigation.next(page, { url: category.page2 })
    yield* page.getByRole("link", { name: "next" }).click()
    yield* nav2
    yield* page.getByText("Page 2 of 2").pipe(Expect.toBeVisible)
    yield* collectPage
  }
  return `${titles.length} books | £${(totalPence / 100).toFixed(2)} | ${titles[0]} .. ${titles.at(-1)}`
})
```

```ts
const booksToscrapePlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("books-toscrape"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(booksHome)
    const titles: Array<string> = []
    let totalPence = 0
    const collectPage = async () => {
      for (const card of await page.locator("article.product_pod").all()) {
        titles.push((await card.locator("h3 a").getAttribute("title")) ?? "")
        totalPence += parsePence((await card.locator(".price_color").textContent()) ?? "")
      }
    }
    for (const category of booksCategories) {
      await page.getByRole("link", { name: category.name }).click()
      await page.waitForURL(category.page1, { waitUntil: "commit" })
      await page.getByText("Page 1 of 2").waitFor()
      await collectPage()
      await page.getByRole("link", { name: "next" }).click()
      await page.waitForURL(category.page2, { waitUntil: "commit" })
      await page.getByText("Page 2 of 2").waitFor()
      await collectPage()
    }
    return `${titles.length} books | £${(totalPence / 100).toFixed(2)} | ${titles[0]} .. ${titles.at(-1)}`
  } finally {
    await context.close()
  }
}
```

#### TodoMVC React session

Adds 25 todos, double-clicks and edits 5, marks 12 completed, checks the Active and Completed filters, clears completed items, and reads back the remaining state.

```ts
const todomvcStrider = Effect.fn("todomvc")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("todomvc")))
  const page = yield* context.newPage
  yield* page.goto(todomvc)
  const input = page.getByPlaceholder("What needs to be done?")
  for (let i = 1; i <= 25; i++) {
    yield* input.fill(`Item ${i}`)
    yield* input.press("Enter")
  }
  const items = page.locator(".todo-list li")
  for (const index of [0, 5, 10, 15, 20]) {
    const item = items.nth(index)
    yield* item.locator("label").dblclick()
    const edit = item.locator("input.edit")
    yield* edit.fill(`Edited ${index + 1}`)
    yield* edit.press("Enter")
  }
  for (let i = 0; i < 12; i++) {
    yield* items.nth(i).locator("input.toggle").check()
  }
  yield* page.getByRole("link", { name: "Active" }).click()
  yield* page.locator(".filters a.selected").getByText("Active").pipe(Expect.toBeVisible)
  const activeCount = yield* items.count
  yield* page.getByRole("link", { name: "Completed" }).click()
  yield* page.locator(".filters a.selected").getByText("Completed").pipe(Expect.toBeVisible)
  const completedCount = yield* items.count
  yield* page.getByRole("button", { name: "Clear completed" }).click()
  yield* page.getByRole("link", { name: "All" }).click()
  yield* page.locator(".filters a.selected").getByText("All").pipe(Expect.toBeVisible)
  const remainingCount = yield* items.count
  const counter = (yield* page.locator(".todo-count").readText).trim()
  const edited = yield* items.nth(3).locator("label").readText
  return `active=${activeCount} completed=${completedCount} remaining=${remainingCount} counter=${counter} sample=${edited}`
})
```

```ts
const todomvcPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("todomvc"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(todomvc)
    const input = page.getByPlaceholder("What needs to be done?")
    for (let i = 1; i <= 25; i++) {
      await input.fill(`Item ${i}`)
      await input.press("Enter")
    }
    const items = page.locator(".todo-list li")
    for (const index of [0, 5, 10, 15, 20]) {
      const item = items.nth(index)
      await item.locator("label").dblclick()
      const edit = item.locator("input.edit")
      await edit.fill(`Edited ${index + 1}`)
      await edit.press("Enter")
    }
    for (let i = 0; i < 12; i++) {
      await items.nth(i).locator("input.toggle").check()
    }
    await page.getByRole("link", { name: "Active" }).click()
    await page.locator(".filters a.selected").getByText("Active").waitFor()
    const activeCount = await items.count()
    await page.getByRole("link", { name: "Completed" }).click()
    await page.locator(".filters a.selected").getByText("Completed").waitFor()
    const completedCount = await items.count()
    await page.getByRole("button", { name: "Clear completed" }).click()
    await page.getByRole("link", { name: "All" }).click()
    await page.locator(".filters a.selected").getByText("All").waitFor()
    const remainingCount = await items.count()
    const counter = ((await page.locator(".todo-count").textContent()) ?? "").trim()
    const edited = (await items.nth(3).locator("label").textContent()) ?? ""
    return `active=${activeCount} completed=${completedCount} remaining=${remainingCount} counter=${counter} sample=${edited}`
  } finally {
    await context.close()
  }
}
```

#### The Internet's TinyMCE iframe editor

Replaces the text inside TinyMCE's iframe editor, selects it, toggles Bold from the outer toolbar, and reads back the formatted content.

```ts
const theInternetIframeStrider = Effect.fn("the-internet-iframe")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetIframe)
  const frame = page.frame(page.locator("iframe#mce_0_ifr"))
  const editor = frame.locator("#tinymce")
  yield* editor.pipe(Expect.toBeVisible)
  yield* editor.click()
  yield* editor.fill("Strider inside TinyMCE")
  yield* editor.selectText()
  const bold = page.getByRole("button", { name: "Bold", exact: true })
  yield* bold.click()
  const strong = frame.locator("#tinymce strong")
  yield* strong.pipe(Expect.toBeVisible)
  const text = (yield* editor.readText).trim()
  const strongText = (yield* strong.readText).trim()
  const pressed = Option.getOrElse(yield* bold.readAttribute("aria-pressed"), () => "")
  return `${text} | strong:${strongText} | bold:${pressed}`
})
```

```ts
const theInternetIframePlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetIframe)
    const frame = page.frameLocator("iframe#mce_0_ifr")
    const editor = frame.locator("#tinymce")
    await editor.waitFor()
    await editor.click()
    await editor.fill("Strider inside TinyMCE")
    await editor.selectText()
    const bold = page.getByRole("button", { name: "Bold", exact: true })
    await bold.click()
    const strong = frame.locator("#tinymce strong")
    await strong.waitFor()
    const text = ((await editor.textContent()) ?? "").trim()
    const strongText = ((await strong.textContent()) ?? "").trim()
    const pressed = (await bold.getAttribute("aria-pressed")) ?? ""
    return `${text} | strong:${strongText} | bold:${pressed}`
  } finally {
    await context.close()
  }
}
```

#### The Internet's HTML drag and drop

Swaps the two draggable columns three times with default dragTo and verifies the headers each time.

```ts
const theInternetDragStrider = Effect.fn("the-internet-drag")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetDrag)
  const columnA = page.locator("#column-a")
  const columnB = page.locator("#column-b")
  const states: Array<string> = []
  for (let i = 0; i < 3; i++) {
    yield* columnA.dragTo(columnB)
    states.push(`${yield* columnA.locator("header").readText}-${yield* columnB.locator("header").readText}`)
  }
  return states.join(",")
})
```

```ts
const theInternetDragPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetDrag)
    const columnA = page.locator("#column-a")
    const columnB = page.locator("#column-b")
    const states: Array<string> = []
    for (let i = 0; i < 3; i++) {
      await columnA.dragTo(columnB)
      states.push(
        `${(await columnA.locator("header").textContent()) ?? ""}-${
          (await columnB.locator("header").textContent()) ?? ""
        }`
      )
    }
    return states.join(",")
  } finally {
    await context.close()
  }
}
```

#### The Internet's infinite scroll

Scrolls with the mouse wheel in a fixed 1280×720 viewport until five chunks are loaded and checks the count and opening words of chunks 1 and 5.

```ts
const theInternetScrollStrider = Effect.fn("the-internet-scroll")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext({ emulation: { viewport: scrollViewport } })
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetScroll)
  const chunks = page.locator(".jscroll-added")
  const loading = page.locator(".jscroll-loading")
  yield* chunks.nth(0).pipe(Expect.toBeVisible)
  yield* loading.pipe(Expect.toBeDetached)
  for (let target = 2; target <= 5; target++) {
    if ((yield* chunks.count) >= target) continue
    yield* page.mouse.wheel({ x: 0, y: 2500 })
    yield* chunks.nth(target - 1).pipe(Expect.toBeVisible)
    yield* loading.pipe(Expect.toBeDetached)
  }
  const count = yield* chunks.count
  const first = openingWords(yield* chunks.nth(0).readText)
  const fifth = openingWords(yield* chunks.nth(4).readText)
  return `${count} | ${first} | ${fifth}`
})
```

```ts
const theInternetScrollPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext({ viewport: scrollViewport })
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetScroll)
    const chunks = page.locator(".jscroll-added")
    const loading = page.locator(".jscroll-loading")
    await chunks.nth(0).waitFor()
    await loading.waitFor({ state: "detached" })
    for (let target = 2; target <= 5; target++) {
      if ((await chunks.count()) >= target) continue
      await page.mouse.wheel(0, 2500)
      await chunks.nth(target - 1).waitFor()
      await loading.waitFor({ state: "detached" })
    }
    const count = await chunks.count()
    const first = openingWords((await chunks.nth(0).textContent()) ?? "")
    const fifth = openingWords((await chunks.nth(4).textContent()) ?? "")
    return `${count} | ${first} | ${fifth}`
  } finally {
    await context.close()
  }
}
```

#### The Internet's sortable data tables

Sorts Example 1 by Last Name ascending, descending, and Due ascending, then Example 2 by First Name ascending, verifying the sorted cells.

```ts
const theInternetTablesStrider = Effect.fn("the-internet-tables")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetTables)
  const readAll = Effect.fnUntraced(function*(selector: string) {
    const values: Array<string> = []
    for (const cell of yield* page.locator(selector).all) values.push((yield* cell.readText).trim())
    return values.join(",")
  })
  const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
  yield* lastName.click()
  yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
  const lastAsc = yield* readAll("#table1 tbody tr td:nth-child(1)")
  yield* lastName.click()
  yield* page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
  const lastDesc = yield* readAll("#table1 tbody tr td:nth-child(1)")
  yield* page.locator("#table1 th").filter({ hasText: "Due" }).click()
  yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).pipe(Expect.toBeVisible)
  const dueAsc = yield* readAll("#table1 tbody tr td:nth-child(4)")
  yield* page.locator("#table2 th").filter({ hasText: "First Name" }).click()
  yield* page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).pipe(Expect.toBeVisible)
  const firstAsc = yield* readAll("#table2 tbody td.first-name")
  return `asc=${lastAsc} | desc=${lastDesc} | due=${dueAsc} | t2=${firstAsc}`
})
```

```ts
const theInternetTablesPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetTables)
    const readAll = async (selector: string) => {
      const values: Array<string> = []
      for (const cell of await page.locator(selector).all()) values.push(((await cell.textContent()) ?? "").trim())
      return values.join(",")
    }
    const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
    await lastName.click()
    await page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).waitFor()
    const lastAsc = await readAll("#table1 tbody tr td:nth-child(1)")
    await lastName.click()
    await page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).waitFor()
    const lastDesc = await readAll("#table1 tbody tr td:nth-child(1)")
    await page.locator("#table1 th").filter({ hasText: "Due" }).click()
    await page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).waitFor()
    const dueAsc = await readAll("#table1 tbody tr td:nth-child(4)")
    await page.locator("#table2 th").filter({ hasText: "First Name" }).click()
    await page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).waitFor()
    const firstAsc = await readAll("#table2 tbody td.first-name")
    return `asc=${lastAsc} | desc=${lastDesc} | due=${dueAsc} | t2=${firstAsc}`
  } finally {
    await context.close()
  }
}
```


## firefox detailed report

*Written by `pnpm scenarios` on 2026-12-27: headless, Strider at `275e066` driving firefox 158.0, the integration environment's, and Playwright 1.64.1 through `playwright-core` driving its patched build, 157.0; Node v24.21.0; AMD EPYC 9V74 80-Core Processor, 4 threads, 16 GiB, Linux 7.0.0-1020-azure, load 4.4 3.4 3.2 at the end. Timings are each scenario's wall time over 20 scheduled runs after one that warms it up, which libraries take turns going first in; so they move with whatever else the machine runs. Regenerate from saved measurements with `pnpm scenarios:report`.*

```json
{
  "diagnosticFailures": [],
  "engine": "firefox",
  "stockExecutable": "/nix/store/i9djwg6kjq72sjf44j75gmn1p6740gwz-firefox-158.0/bin/firefox",
  "playwrightOptions": {
    "executablePath": "/nix/store/5hczwfnqbc2wb9n2j4na1d4jb01cqr0m-scenario-playwright-firefox-157.0-1555/firefox/firefox",
    "headless": true
  },
  "launchArguments": {
    "strider": [
      "/nix/store/i9djwg6kjq72sjf44j75gmn1p6740gwz-firefox-158.0/bin/firefox",
      "--headless",
      "--remote-debugging-port=0",
      "--no-remote",
      "--profile",
      "/tmp/nix-shell.GBIZoC/strider-firefox-jD1hJO"
    ],
    "playwright": [
      "/nix/store/5hczwfnqbc2wb9n2j4na1d4jb01cqr0m-scenario-playwright-firefox-157.0-1555/firefox/firefox",
      "-no-remote",
      "-headless",
      "-profile",
      "/tmp/nix-shell.GBIZoC/playwright_firefoxdev_profile-g8NXU9",
      "-juggler-pipe",
      "-silent"
    ]
  },
  "stockInfo": {
    "product": "firefox",
    "version": "158.0",
    "protocol": "bidi",
    "revision": "158.0"
  },
  "executableHashes": {
    "strider": "2724ac5c63ee57ab6ea15e8cf96a4b78d144caeab5b25803b10cfa86005f0bc7",
    "playwright": "43239fac06f6896197e26e76fb34199b550c867389f599107ca0bcc290c32856"
  },
  "patchedFirefoxBuild": "; This file is not used. If you modify it and want the application to use\n; your modifications, move it under the browser/ subdirectory and start with\n; the \"-app /path/to/browser/application.ini\" argument.\n[App]\nVendor=Mozilla\nName=Firefox\nRemotingName=firefox-default\nCodeName=Nightly\nVersion=157.0\nBuildID=20261002045257\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n\n[Gecko]\nMinVersion=157.0\nMaxVersion=157.0\n\n[XRE]\nEnableProfileMigrator=1\n\n\n",
  "stockVersion": "158.0",
  "playwrightVersion": "157.0",
  "playwrightBrowserPin": {
    "name": "firefox",
    "revision": "1555",
    "installByDefault": true,
    "browserVersion": "157.0",
    "title": "Firefox"
  },
  "sourceCommit": "275e0664558a07bdc93c0d3efef2bab0cc61c56c",
  "sourceHashes": {
    "bin.ts": "076572804ffa9dbb331d26a9f0e2fd77b91ca266d1f2e7cff87653963516189b",
    "options.ts": "3f5475b492bd74e7963c6dbdf0520cb6c302f53f9731ee66709e36457540e0a2",
    "metadata.ts": "68119e973970f84dca76b9bf92ae0e2d4de94855030ce7527537e1a173fb1f11",
    "runner.ts": "49ef8208d6ef51032dcb5fb238d245c250d3fce14b6044c9155583918675ec30",
    "failures.ts": "f6f90214af9b2ba8d69e15de332261f25c9bc4c402483f202611d2d6c9318111",
    "report.ts": "d0074bdca0540df95415a166b3cfd149b9a4d5a13573ed29057b1b7909cd718d",
    "scenarios.ts": "2c9e95cffa02063ba449a7fb4cd3eb846a05851b0539c4c0a96eacbca26cee4b",
    "site.ts": "41a23341cb0981932e9b1f402adb26f0828a20e82a203abcafb2a08c4eb4993f",
    "recordings.ts": "dcfb5586b111d34c95f96056cf20d723bc2cca77f79a126a4210f8c09653d994",
    "measure.ts": "0ac16c63a87122ce933a799cb03e3245ecc2ac57fc749285776cbb9777253523"
  },
  "lockHash": "047f2b37cf1c3d376c737b222b746748701e3bd0ea36be7c5f479c57df1b3547",
  "flakeHash": "2b95afcf390cc6c96d5f58385cdea6b2c4c2c381d11505332964c4ad72efbcad",
  "recordings": {
    "the-internet": "9f24d5f732b7fba32fce126a35635454d55cdee87af9c7f3bd885f1deca4bdbf",
    "saucedemo": "427b90d25106b721f34395d8161f67f5152e3b19b8e6c929efb77f9a900f95bc",
    "books-toscrape": "0d35a68ec5e4a7a30c01461ac0205326989c1fb77fedf9c111f26b2be5407abd",
    "todomvc": "676b60f63e669def2116237dedf53ffafe96a821c3b9be928b25bcc46af1f623",
    "the-internet-workflows": "441c9cf8295eaeb003a67391d05e0a3b55aba0a660d6514bee209b8a9c1485ac"
  },
  "environment": {
    "STRIDER_ENVIRONMENT": "nix-integration",
    "FONTCONFIG_FILE": "/nix/store/bz56ni47jdlh7wn0s5q3xg5vh01g3gn6-fonts.conf",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
    "TZ": "UTC",
    "ALSA_CONFIG_PATH": "/nix/store/hyf72vxzfaj8z6r227a5373nkk3vazhr-strider-no-sound-card.conf"
  },
  "fairness": "Stock Firefox over BiDi versus Playwright-patched Firefox over Juggler: different versions and patches, not an isolated library comparison.",
  "launchBoundary": "Fresh browser through verified first page and shutdown, one warmup then alternating pairs; no filesystem cache reset."
}
```

- Unsupported comparison: Q82 renderer CPU, Q103 Fetch interception, and automation tells: Chromium-only diagnostics
- Unsupported comparison: many-pages-emulated: excluded from Firefox, focus emulation is unsupported on Firefox
- Unsupported comparison: the-internet-drag: excluded from Firefox, Strider's Firefox backend does not support native HTML drag and drop (input.dragAndDrop)

### Scenarios

Each scenario is written once with each library, doing the same work, against the local site (`src/site.ts`), or a public demo site replayed from a recording, so a run sends nothing to anyone. A run is the whole scenario: its contexts and pages made and closed.

| Scenario | Strider | Playwright | Strider read | Playwright read | Lines, Strider / Playwright | p50 gap | p90 gap |
|---|---|---|---|---|---|---|---|
| Launch, first page, and shutdown | p50 2100 ms (p90 2857 ms); 20/20 successful | p50 1662 ms (p90 2108 ms); 20/20 successful | ✓ `0` | ✓ `0` | 0 / – | +26.4% | +35.5% |
| Launch, first page, and shutdown, with Strider's startup cache on | p50 1615 ms (p90 2037 ms); 20/20 successful | p50 1600 ms (p90 1793 ms); 20/20 successful | ✓ `0` | ✓ `0` | 0 / – | +1.0% | +13.6% |
| 20 pages in one context | p50 7369 ms (p90 8144 ms); 20/20 successful | p50 7397 ms (p90 9569 ms); 20/20 successful | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | 13 / 17 | -0.4% | -14.9% |
| 300 actions in one session | p50 5962 ms (p90 6251 ms); 20/20 successful | p50 7968 ms (p90 8388 ms); 20/20 successful | ✓ `150:value-149` | ✓ `150:value-149` | 9 / 14 | -25.2% | -25.5% |
| 4 parallel tests sharing one browser | p50 2815 ms (p90 3169 ms); 20/20 successful | p50 3374 ms (p90 4336 ms); 20/20 successful | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | 16 / 15 | -16.6% | -26.9% |
| The README's program | p50 395 ms (p90 603 ms); 20/20 successful | p50 394 ms (p90 1307 ms); 20/20 successful | ✓ `Added to cart` | ✓ `Added to cart` | 7 / 11 | +0.3% | -53.9% |
| A login reused through storage state | p50 1242 ms (p90 1358 ms); 20/20 successful | p50 1171 ms (p90 2493 ms); 20/20 successful | ✓ `Signed in` | ✓ `Signed in` | 15 / 24 | +6.1% | -45.5% |
| A popup with a dialog inside it | p50 675 ms (p90 772 ms); 20/20 successful | p50 549 ms (p90 1882 ms); 20/20 successful | ✓ `Allowed` | ✓ `Allowed` | 11 / 15 | +23.0% | -59.0% |
| A route that blocks analytics | p50 328 ms (p90 360 ms); 20/20 successful | p50 329 ms (p90 1411 ms); 20/20 successful | ✓ `analytics blocked` | ✓ `analytics blocked` | 7 / 11 | -0.1% | -74.5% |
| A file upload, from bytes | p50 289 ms (p90 424 ms); 20/20 successful | p50 314 ms (p90 1376 ms); 20/20 successful | ✓ `receipt.txt:4` | ✓ `receipt.txt:4` | 9 / 15 | -8.1% | -69.2% |
| A response's body, from a click | p50 408 ms (p90 486 ms); 20/20 successful | p50 367 ms (p90 1443 ms); 20/20 successful | ✓ `tea × 1` | ✓ `tea × 1` | 15 / 15 | +11.2% | -66.3% |
| Waiting for the navigation a click causes | p50 467 ms (p90 533 ms); 20/20 successful | p50 458 ms (p90 1336 ms); 20/20 successful | ✓ `Orders` | ✓ `Orders` | 8 / 11 | +2.0% | -60.1% |
| A HAR recorded, then replayed | p50 695 ms (p90 855 ms); 20/20 successful | p50 598 ms (p90 1528 ms); 20/20 successful | ✓ `42 sold` | ✓ `42 sold` | 16 / 21 | +16.2% | -44.0% |
| The Internet's login | p50 851 ms (p90 947 ms); 20/20 successful | p50 599 ms (p90 1179 ms); 20/20 successful | ✓ `Secure Area` | ✓ `Secure Area` | 12 / 15 | +42.1% | -19.7% |
| The Internet's dynamic controls | p50 3508 ms (p90 3560 ms); 20/20 successful | p50 3760 ms (p90 4294 ms); 20/20 successful | ✓ `Strider` | ✓ `Strider` | 13 / 15 | -6.7% | -17.1% |
| SauceDemo checkout workflow | p50 1173 ms (p90 1289 ms); 20/20 successful | p50 1088 ms (p90 1717 ms); 20/20 successful | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | 29 / 33 | +7.8% | -25.0% |
| Books to Scrape paginated catalog | p50 2043 ms (p90 2176 ms); 20/20 successful | p50 1615 ms (p90 2273 ms); 20/20 successful | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | 27 / 29 | +26.5% | -4.2% |
| TodoMVC React session | p50 2060 ms (p90 2169 ms); 20/20 successful | p50 1968 ms (p90 2534 ms); 20/20 successful | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | 35 / 39 | +4.7% | -14.4% |
| The Internet's TinyMCE iframe editor | p50 1036 ms (p90 1126 ms); 20/20 successful | p50 890 ms (p90 1702 ms); 20/20 successful | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | 20 / 24 | +16.4% | -33.9% |
| The Internet's infinite scroll | p50 756 ms (p90 892 ms); 20/20 successful | p50 684 ms (p90 1300 ms); 20/20 successful | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | 20 / 24 | +10.5% | -31.4% |
| The Internet's sortable data tables | p50 749 ms (p90 826 ms); 20/20 successful | p50 703 ms (p90 1461 ms); 20/20 successful | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | 25 / 29 | +6.5% | -43.5% |

Gaps are (Strider / Playwright − 1) × 100, positive means Strider is slower. p50 uses the existing upper-median estimator and p90 the sorted sample at floor(0.9 × n). Gaps are withheld if either library failed. Timing counts are successful/attempted repetitions; failed attempts are excluded from statistics. Initial outcomes above are retained separately.


### The code

#### Launch, first page, and shutdown

Launches a fresh browser, creates one page, loads and reads the local fixture, then closes the page/context and browser. Includes shutdown equally on both sides.

```ts
// Launch implementation: bin.ts in the retained source artifacts.
```

#### Launch, first page, and shutdown, with Strider's startup cache on

The launch program with `startupCacheDirectory` on for Strider, its directory filled by a launch of its own before the row's first attempt. The "Launch, first page, and shutdown" row is without it, which is the default. Playwright's side is the same in both.

```ts
// Launch implementation: bin.ts in the retained source artifacts.
```

#### 20 pages in one context

Keeps 20 pages open, navigating and clicking once on each, then checks every counter before closing the context.

```ts
const manyPagesStrider = Effect.fn("many pages")(function*(origin: string) {
  const context = yield* Browser.newContext()
  const pages = []
  for (let i = 0; i < 20; i++) {
    const page = yield* context.newPage
    yield* page.goto(`${origin}/benchmark`)
    yield* page.getByRole("button", { name: "Increment" }).click()
    pages.push(page)
  }
  const values = []
  for (const page of pages) values.push(yield* page.locator("#count").readText)
  return values.join(",")
})
```

```ts
const manyPagesPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const context = await browser.newContext()
  try {
    const pages = []
    for (let i = 0; i < 20; i++) {
      const page = await context.newPage()
      await page.goto(`${origin}/benchmark`)
      await page.getByRole("button", { name: "Increment" }).click()
      pages.push(page)
    }
    const values = []
    for (const page of pages) values.push(await page.locator("#count").textContent())
    return values.join(",")
  } finally {
    await context.close()
  }
}
```

#### 300 actions in one session

Runs 150 fill/click pairs in one page and context, then verifies the counter and final input value.

```ts
const longSessionStrider = Effect.fn("long session")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/benchmark`)
  for (let i = 0; i < 150; i++) {
    yield* page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
    yield* page.getByRole("button", { name: "Increment" }).click()
  }
  return `${yield* page.locator("#count").readText}:${yield* page.getByRole("textbox", { name: "Name" }).readValue}`
})
```

```ts
const longSessionPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/benchmark`)
    for (let i = 0; i < 150; i++) {
      await page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
      await page.getByRole("button", { name: "Increment" }).click()
    }
    return `${await page.locator("#count").textContent()}:${await page.getByRole("textbox", { name: "Name" })
      .inputValue()}`
  } finally {
    await page.close()
  }
}
```

#### 4 parallel tests sharing one browser

Runs four isolated contexts concurrently, with 25 fill/click pairs in each, then verifies all four counters and input values.

```ts
const parallelTestsStrider = (origin: string) =>
  Effect.forEach(
    Array.from({ length: 4 }),
    () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/benchmark`)
        for (let i = 0; i < 25; i++) {
          yield* page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
          yield* page.getByRole("button", { name: "Increment" }).click()
        }
        return `${yield* page.locator("#count").readText}:${yield* page.getByRole("textbox", { name: "Name" })
          .readValue}`
      })),
    { concurrency: 4 }
  ).pipe(Effect.map((values) => values.join(",")))
```

```ts
const parallelTestsPlaywright = async (browser: Playwright.Browser, origin: string) =>
  (await Promise.all(Array.from({ length: 4 }, async () => {
    const page = await browser.newPage()
    try {
      await page.goto(`${origin}/benchmark`)
      for (let i = 0; i < 25; i++) {
        await page.getByRole("textbox", { name: "Name" }).fill(`value-${i}`)
        await page.getByRole("button", { name: "Increment" }).click()
      }
      return `${await page.locator("#count").textContent()}:${await page.getByRole("textbox", { name: "Name" })
        .inputValue()}`
    } finally {
      await page.close()
    }
  }))).join(",")
```

#### The README's program

Opens a page, clicks a button, waits for what it shows, and reads it: the README's first program.

```ts
const readmeStrider = Effect.fn("readme")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/`)
  yield* page.getByRole("button", { name: "Add to cart" }).click()
  yield* page.getByText("Added to cart").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const readmePlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/`)
    await page.getByRole("button", { name: "Add to cart" }).click()
    await page.getByText("Added to cart").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A login reused through storage state

Signs in once, keeps the context's storage state, and opens a later page in a new context already signed in.

```ts
const loginStrider = Effect.fn("login")(function*(origin: string) {
  const state = yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    yield* page.goto(`${origin}/login`)
    yield* page.getByLabel("Email").fill("me@example.com")
    yield* page.getByLabel("Password").fill("hunter2")
    yield* page.getByRole("button", { name: "Sign in" }).click()
    yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
    return yield* page.context.exportStorageState
  }))
  const page = yield* Browser.newPage({ storageState: state })
  yield* page.goto(`${origin}/account`)
  yield* page.getByText("theme: dark").pipe(Expect.toBeVisible)
  return yield* page.getByRole("heading").readText
})
```

```ts
const loginPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const first = await browser.newContext()
  let state: Awaited<ReturnType<Playwright.BrowserContext["storageState"]>>
  try {
    const page = await first.newPage()
    await page.goto(`${origin}/login`)
    await page.getByLabel("Email").fill("me@example.com")
    await page.getByLabel("Password").fill("hunter2")
    await page.getByRole("button", { name: "Sign in" }).click()
    await page.getByText("Welcome").waitFor()
    state = await first.storageState()
  } finally {
    await first.close()
  }
  const context = await browser.newContext({ storageState: state })
  try {
    const page = await context.newPage()
    await page.goto(`${origin}/account`)
    await page.getByText("theme: dark").waitFor()
    return (await page.getByRole("heading").textContent()) ?? ""
  } finally {
    await context.close()
  }
}
```

#### A popup with a dialog inside it

Waits for the popup a click opens, accepts every dialog in it, and acts in it.

```ts
const popupStrider = Effect.fn("popup")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/connect`)
  const popups = yield* Popup.next(page)
  yield* page.getByText("Connect account").click()
  const popup = yield* popups
  yield* Dialog.handle(popup, Dialog.acceptAll)
  yield* popup.getByRole("button", { name: "Allow" }).click()
  yield* popup.getByText("Allowed").pipe(Expect.toBeVisible)
  return yield* popup.locator("#out").readText
})
```

```ts
const popupPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/connect`)
    const popupOpened = page.waitForEvent("popup")
    await page.getByText("Connect account").click()
    const popup = await popupOpened
    popup.on("dialog", (dialog) => dialog.accept())
    await popup.getByRole("button", { name: "Allow" }).click()
    await popup.getByText("Allowed").waitFor()
    return (await popup.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A route that blocks analytics

Aborts every request to the page's analytics with a route, declared before the page loads.

```ts
const blockStrider = Effect.fn("block")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.route(`${origin}/analytics/**`, () => Route.abort())
  yield* page.goto(`${origin}/tracked`)
  yield* page.getByText("analytics blocked").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const blockPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.route(`${origin}/analytics/**`, (route) => route.abort())
    await page.goto(`${origin}/tracked`)
    await page.getByText("analytics blocked").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A file upload, from bytes

Sets a file input from bytes the program makes, with no file on disk.

```ts
const uploadStrider = Effect.fn("upload")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/upload`)
  yield* page.getByLabel("Receipt").setInputFiles([
    FileInput.bytes("receipt.txt", "text/plain", new TextEncoder().encode("paid"))
  ])
  yield* page.getByText("receipt.txt:4").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const uploadPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/upload`)
    await page.getByLabel("Receipt").setInputFiles({
      name: "receipt.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("paid")
    })
    await page.getByText("receipt.txt:4").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A response's body, from a click

Subscribes to the response a click causes, before the click, and decodes its JSON body with a schema.

```ts
const Cart = Schema.Struct({
  items: Schema.Array(Schema.Struct({ sku: Schema.String, quantity: Schema.Number }))
})

const responseStrider = Effect.fn("response")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/cart`)
  const added = yield* NetworkResponse.next(page, {
    url: `${origin}/api/cart`,
    method: "POST",
    body: HttpIncomingMessage.schemaBodyJson(Cart)
  })
  yield* page.getByRole("button", { name: "Add to cart" }).click()
  const { body } = yield* added
  return body.items.map((item) => `${item.sku} × ${item.quantity}`).join(", ")
})
```

```ts
const responsePlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/cart`)
    const added = page.waitForResponse((response) =>
      response.url() === `${origin}/api/cart` && response.request().method() === "POST"
    )
    await page.getByRole("button", { name: "Add to cart" }).click()
    const response = await added
    const cart = (await response.json()) as { items: ReadonlyArray<{ sku: string; quantity: number }> }
    return cart.items.map((item) => `${item.sku} × ${item.quantity}`).join(", ")
  } finally {
    await page.close()
  }
}
```

#### Waiting for the navigation a click causes

Subscribes to the navigation a click causes, before the click, then waits for it.

```ts
const navigationStrider = Effect.fn("navigation")(function*(origin: string) {
  const page = yield* Browser.newPage()
  yield* page.goto(`${origin}/home`)
  const orders = yield* PageNavigation.next(page, { url: `${origin}/orders` })
  yield* page.getByRole("link", { name: "Orders" }).click()
  yield* orders
  return yield* page.getByRole("heading").readText
})
```

```ts
const navigationPlaywright = async (browser: Playwright.Browser, origin: string) => {
  const page = await browser.newPage()
  try {
    await page.goto(`${origin}/home`)
    await page.getByRole("link", { name: "Orders" }).click()
    await page.waitForURL(`${origin}/orders`)
    return (await page.getByRole("heading").textContent()) ?? ""
  } finally {
    await page.close()
  }
}
```

#### A HAR recorded, then replayed

Records a page's traffic to a HAR, then serves a new page entirely from the recording.

```ts
const harStrider = Effect.fn("har")(function*(origin: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* fs.makeTempFileScoped({ suffix: ".har" })
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const har = yield* Har.record(page, { content: "embed", inFlightAtStop: "wait" })
    yield* page.goto(`${origin}/report`)
    yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
    yield* har.exportHar(path)
  }))
  const page = yield* Browser.newPage()
  yield* page.route("**/*", yield* Route.fromHar(path))
  yield* page.goto(`${origin}/report`)
  yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
  return yield* page.locator("#out").readText
})
```

```ts
const harPlaywright = async (browser: Playwright.Browser, origin: string, files: Files) => {
  const path = files.temporary("report-playwright.har")
  const recording = await browser.newContext({ recordHar: { path, content: "embed" } })
  try {
    const page = await recording.newPage()
    await page.goto(`${origin}/report`)
    await page.getByText("42 sold").waitFor()
  } finally {
    await recording.close()
  }
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(path, { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(`${origin}/report`)
    await page.getByText("42 sold").waitFor()
    return (await page.locator("#out").textContent()) ?? ""
  } finally {
    await context.close()
  }
}
```

#### The Internet's login

Logs in on The Internet's demo login page.

```ts
const theInternet = "https://the-internet.herokuapp.com"

const theInternetStrider = Effect.fn("the-internet")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
  const page = yield* context.newPage
  yield* page.goto(`${theInternet}/login`)
  yield* page.getByLabel("Username").fill("tomsmith")
  yield* page.getByLabel("Password").fill("SuperSecretPassword!")
  yield* page.getByRole("button", { name: "Login" }).click()
  yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
  return yield* page.getByRole("heading", { level: 2 }).readText
})
```

```ts
const theInternetPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(`${theInternet}/login`)
    await page.getByLabel("Username").fill("tomsmith")
    await page.getByLabel("Password").fill("SuperSecretPassword!")
    await page.getByRole("button", { name: "Login" }).click()
    await page.getByText("You logged into a secure area!").waitFor()
    return (await page.getByRole("heading", { level: 2 }).textContent()) ?? ""
  } finally {
    await context.close()
  }
}
```

#### The Internet's dynamic controls

Enables a text box that a script enables three seconds later, and fills it as soon as it can.

```ts
const controls = "https://the-internet.herokuapp.com/dynamic_controls"

const controlsStrider = Effect.fn("controls")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
  const page = yield* context.newPage
  yield* page.goto(controls)
  yield* page.getByRole("button", { name: "Enable" }).click()
  // A script enables the box three seconds later: fill waits for it
  const input = page.getByRole("textbox")
  yield* input.fill("Strider")
  yield* page.getByText("It's enabled!").pipe(Expect.toBeVisible)
  return yield* input.readValue
})
```

```ts
const controlsPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(controls)
    await page.getByRole("button", { name: "Enable" }).click()
    const input = page.getByRole("textbox")
    await input.fill("Strider")
    await page.getByText("It's enabled!").waitFor()
    return await input.inputValue()
  } finally {
    await context.close()
  }
}
```

#### SauceDemo checkout workflow

Logs in to SauceDemo, sorts by price low to high, adds three items, removes one in the cart, completes checkout, and checks the total and confirmation.

```ts
const saucedemoStrider = Effect.fn("saucedemo")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("saucedemo")))
  const page = yield* context.newPage
  yield* page.goto(saucedemo)
  yield* page.getByPlaceholder("Username").fill("standard_user")
  yield* page.getByPlaceholder("Password").fill("secret_sauce")
  yield* page.getByRole("button", { name: "Login" }).click()
  yield* page.locator(".inventory_item").first.pipe(Expect.toBeVisible)
  yield* page.locator("[data-test='product-sort-container']").selectOption({ value: "lohi" })
  for (let i = 0; i < 3; i++) {
    yield* page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
  }
  yield* page.locator(".shopping_cart_link").click()
  yield* page.locator(".cart_item").first.pipe(Expect.toBeVisible)
  yield* page.locator(".cart_item").first.getByRole("button", { name: "Remove" }).click()
  yield* page.getByRole("button", { name: "Checkout" }).click()
  yield* page.getByPlaceholder("First Name").fill("Ada")
  yield* page.getByPlaceholder("Last Name").fill("Lovelace")
  yield* page.getByPlaceholder("Zip/Postal Code").fill("90210")
  yield* page.getByRole("button", { name: "Continue" }).click()
  yield* page.locator(".summary_total_label").pipe(Expect.toBeVisible)
  const itemCount = yield* page.locator(".cart_item").count
  const total = yield* page.locator(".summary_total_label").readText
  yield* page.getByRole("button", { name: "Finish" }).click()
  yield* page.locator(".complete-header").pipe(Expect.toBeVisible)
  const heading = yield* page.locator(".complete-header").readText
  return `${itemCount} | ${total} | ${heading}`
})
```

```ts
const saucedemoPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("saucedemo"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(saucedemo)
    await page.getByPlaceholder("Username").fill("standard_user")
    await page.getByPlaceholder("Password").fill("secret_sauce")
    await page.getByRole("button", { name: "Login" }).click()
    await page.locator(".inventory_item").first().waitFor()
    await page.locator("[data-test='product-sort-container']").selectOption("lohi")
    for (let i = 0; i < 3; i++) {
      await page.locator(".inventory_item").nth(i).getByRole("button", { name: "Add to cart" }).click()
    }
    await page.locator(".shopping_cart_link").click()
    await page.locator(".cart_item").first().waitFor()
    await page.locator(".cart_item").first().getByRole("button", { name: "Remove" }).click()
    await page.getByRole("button", { name: "Checkout" }).click()
    await page.getByPlaceholder("First Name").fill("Ada")
    await page.getByPlaceholder("Last Name").fill("Lovelace")
    await page.getByPlaceholder("Zip/Postal Code").fill("90210")
    await page.getByRole("button", { name: "Continue" }).click()
    await page.locator(".summary_total_label").waitFor()
    const itemCount = await page.locator(".cart_item").count()
    const total = (await page.locator(".summary_total_label").textContent()) ?? ""
    await page.getByRole("button", { name: "Finish" }).click()
    await page.locator(".complete-header").waitFor()
    const heading = (await page.locator(".complete-header").textContent()) ?? ""
    return `${itemCount} | ${total} | ${heading}`
  } finally {
    await context.close()
  }
}
```

#### Books to Scrape paginated catalog

Navigates through two paginated categories on Books to Scrape, reading every book's title attribute and price across four pages.

```ts
const booksToscrapeStrider = Effect.fn("books-toscrape")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("books-toscrape")))
  const page = yield* context.newPage
  yield* page.goto(booksHome)
  const titles: Array<string> = []
  let totalPence = 0
  const collectPage = Effect.gen(function*() {
    for (const card of yield* page.locator("article.product_pod").all) {
      titles.push(Option.getOrElse(yield* card.locator("h3 a").readAttribute("title"), () => ""))
      totalPence += parsePence(yield* card.locator(".price_color").readText)
    }
  })
  for (const category of booksCategories) {
    const nav1 = yield* PageNavigation.next(page, { url: category.page1 })
    yield* page.getByRole("link", { name: category.name }).click()
    yield* nav1
    yield* page.getByText("Page 1 of 2").pipe(Expect.toBeVisible)
    yield* collectPage
    const nav2 = yield* PageNavigation.next(page, { url: category.page2 })
    yield* page.getByRole("link", { name: "next" }).click()
    yield* nav2
    yield* page.getByText("Page 2 of 2").pipe(Expect.toBeVisible)
    yield* collectPage
  }
  return `${titles.length} books | £${(totalPence / 100).toFixed(2)} | ${titles[0]} .. ${titles.at(-1)}`
})
```

```ts
const booksToscrapePlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("books-toscrape"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(booksHome)
    const titles: Array<string> = []
    let totalPence = 0
    const collectPage = async () => {
      for (const card of await page.locator("article.product_pod").all()) {
        titles.push((await card.locator("h3 a").getAttribute("title")) ?? "")
        totalPence += parsePence((await card.locator(".price_color").textContent()) ?? "")
      }
    }
    for (const category of booksCategories) {
      await page.getByRole("link", { name: category.name }).click()
      await page.waitForURL(category.page1, { waitUntil: "commit" })
      await page.getByText("Page 1 of 2").waitFor()
      await collectPage()
      await page.getByRole("link", { name: "next" }).click()
      await page.waitForURL(category.page2, { waitUntil: "commit" })
      await page.getByText("Page 2 of 2").waitFor()
      await collectPage()
    }
    return `${titles.length} books | £${(totalPence / 100).toFixed(2)} | ${titles[0]} .. ${titles.at(-1)}`
  } finally {
    await context.close()
  }
}
```

#### TodoMVC React session

Adds 25 todos, double-clicks and edits 5, marks 12 completed, checks the Active and Completed filters, clears completed items, and reads back the remaining state.

```ts
const todomvcStrider = Effect.fn("todomvc")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("todomvc")))
  const page = yield* context.newPage
  yield* page.goto(todomvc)
  const input = page.getByPlaceholder("What needs to be done?")
  for (let i = 1; i <= 25; i++) {
    yield* input.fill(`Item ${i}`)
    yield* input.press("Enter")
  }
  const items = page.locator(".todo-list li")
  for (const index of [0, 5, 10, 15, 20]) {
    const item = items.nth(index)
    yield* item.locator("label").dblclick()
    const edit = item.locator("input.edit")
    yield* edit.fill(`Edited ${index + 1}`)
    yield* edit.press("Enter")
  }
  for (let i = 0; i < 12; i++) {
    yield* items.nth(i).locator("input.toggle").check()
  }
  yield* page.getByRole("link", { name: "Active" }).click()
  yield* page.locator(".filters a.selected").getByText("Active").pipe(Expect.toBeVisible)
  const activeCount = yield* items.count
  yield* page.getByRole("link", { name: "Completed" }).click()
  yield* page.locator(".filters a.selected").getByText("Completed").pipe(Expect.toBeVisible)
  const completedCount = yield* items.count
  yield* page.getByRole("button", { name: "Clear completed" }).click()
  yield* page.getByRole("link", { name: "All" }).click()
  yield* page.locator(".filters a.selected").getByText("All").pipe(Expect.toBeVisible)
  const remainingCount = yield* items.count
  const counter = (yield* page.locator(".todo-count").readText).trim()
  const edited = yield* items.nth(3).locator("label").readText
  return `active=${activeCount} completed=${completedCount} remaining=${remainingCount} counter=${counter} sample=${edited}`
})
```

```ts
const todomvcPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("todomvc"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(todomvc)
    const input = page.getByPlaceholder("What needs to be done?")
    for (let i = 1; i <= 25; i++) {
      await input.fill(`Item ${i}`)
      await input.press("Enter")
    }
    const items = page.locator(".todo-list li")
    for (const index of [0, 5, 10, 15, 20]) {
      const item = items.nth(index)
      await item.locator("label").dblclick()
      const edit = item.locator("input.edit")
      await edit.fill(`Edited ${index + 1}`)
      await edit.press("Enter")
    }
    for (let i = 0; i < 12; i++) {
      await items.nth(i).locator("input.toggle").check()
    }
    await page.getByRole("link", { name: "Active" }).click()
    await page.locator(".filters a.selected").getByText("Active").waitFor()
    const activeCount = await items.count()
    await page.getByRole("link", { name: "Completed" }).click()
    await page.locator(".filters a.selected").getByText("Completed").waitFor()
    const completedCount = await items.count()
    await page.getByRole("button", { name: "Clear completed" }).click()
    await page.getByRole("link", { name: "All" }).click()
    await page.locator(".filters a.selected").getByText("All").waitFor()
    const remainingCount = await items.count()
    const counter = ((await page.locator(".todo-count").textContent()) ?? "").trim()
    const edited = (await items.nth(3).locator("label").textContent()) ?? ""
    return `active=${activeCount} completed=${completedCount} remaining=${remainingCount} counter=${counter} sample=${edited}`
  } finally {
    await context.close()
  }
}
```

#### The Internet's TinyMCE iframe editor

Replaces the text inside TinyMCE's iframe editor, selects it, toggles Bold from the outer toolbar, and reads back the formatted content.

```ts
const theInternetIframeStrider = Effect.fn("the-internet-iframe")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetIframe)
  const frame = page.frame(page.locator("iframe#mce_0_ifr"))
  const editor = frame.locator("#tinymce")
  yield* editor.pipe(Expect.toBeVisible)
  yield* editor.click()
  yield* editor.fill("Strider inside TinyMCE")
  yield* editor.selectText()
  const bold = page.getByRole("button", { name: "Bold", exact: true })
  yield* bold.click()
  const strong = frame.locator("#tinymce strong")
  yield* strong.pipe(Expect.toBeVisible)
  const text = (yield* editor.readText).trim()
  const strongText = (yield* strong.readText).trim()
  const pressed = Option.getOrElse(yield* bold.readAttribute("aria-pressed"), () => "")
  return `${text} | strong:${strongText} | bold:${pressed}`
})
```

```ts
const theInternetIframePlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetIframe)
    const frame = page.frameLocator("iframe#mce_0_ifr")
    const editor = frame.locator("#tinymce")
    await editor.waitFor()
    await editor.click()
    await editor.fill("Strider inside TinyMCE")
    await editor.selectText()
    const bold = page.getByRole("button", { name: "Bold", exact: true })
    await bold.click()
    const strong = frame.locator("#tinymce strong")
    await strong.waitFor()
    const text = ((await editor.textContent()) ?? "").trim()
    const strongText = ((await strong.textContent()) ?? "").trim()
    const pressed = (await bold.getAttribute("aria-pressed")) ?? ""
    return `${text} | strong:${strongText} | bold:${pressed}`
  } finally {
    await context.close()
  }
}
```

#### The Internet's infinite scroll

Scrolls with the mouse wheel in a fixed 1280×720 viewport until five chunks are loaded and checks the count and opening words of chunks 1 and 5.

```ts
const theInternetScrollStrider = Effect.fn("the-internet-scroll")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext({ emulation: { viewport: scrollViewport } })
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetScroll)
  const chunks = page.locator(".jscroll-added")
  const loading = page.locator(".jscroll-loading")
  yield* chunks.nth(0).pipe(Expect.toBeVisible)
  yield* loading.pipe(Expect.toBeDetached)
  for (let target = 2; target <= 5; target++) {
    if ((yield* chunks.count) >= target) continue
    yield* page.mouse.wheel({ x: 0, y: 2500 })
    yield* chunks.nth(target - 1).pipe(Expect.toBeVisible)
    yield* loading.pipe(Expect.toBeDetached)
  }
  const count = yield* chunks.count
  const first = openingWords(yield* chunks.nth(0).readText)
  const fifth = openingWords(yield* chunks.nth(4).readText)
  return `${count} | ${first} | ${fifth}`
})
```

```ts
const theInternetScrollPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext({ viewport: scrollViewport })
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetScroll)
    const chunks = page.locator(".jscroll-added")
    const loading = page.locator(".jscroll-loading")
    await chunks.nth(0).waitFor()
    await loading.waitFor({ state: "detached" })
    for (let target = 2; target <= 5; target++) {
      if ((await chunks.count()) >= target) continue
      await page.mouse.wheel(0, 2500)
      await chunks.nth(target - 1).waitFor()
      await loading.waitFor({ state: "detached" })
    }
    const count = await chunks.count()
    const first = openingWords((await chunks.nth(0).textContent()) ?? "")
    const fifth = openingWords((await chunks.nth(4).textContent()) ?? "")
    return `${count} | ${first} | ${fifth}`
  } finally {
    await context.close()
  }
}
```

#### The Internet's sortable data tables

Sorts Example 1 by Last Name ascending, descending, and Due ascending, then Example 2 by First Name ascending, verifying the sorted cells.

```ts
const theInternetTablesStrider = Effect.fn("the-internet-tables")(function*(_: string, files: Files) {
  const context = yield* Browser.newContext()
  yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet-workflows")))
  const page = yield* context.newPage
  yield* page.goto(theInternetTables)
  const readAll = Effect.fnUntraced(function*(selector: string) {
    const values: Array<string> = []
    for (const cell of yield* page.locator(selector).all) values.push((yield* cell.readText).trim())
    return values.join(",")
  })
  const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
  yield* lastName.click()
  yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
  const lastAsc = yield* readAll("#table1 tbody tr td:nth-child(1)")
  yield* lastName.click()
  yield* page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).pipe(Expect.toBeVisible)
  const lastDesc = yield* readAll("#table1 tbody tr td:nth-child(1)")
  yield* page.locator("#table1 th").filter({ hasText: "Due" }).click()
  yield* page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).pipe(Expect.toBeVisible)
  const dueAsc = yield* readAll("#table1 tbody tr td:nth-child(4)")
  yield* page.locator("#table2 th").filter({ hasText: "First Name" }).click()
  yield* page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).pipe(Expect.toBeVisible)
  const firstAsc = yield* readAll("#table2 tbody td.first-name")
  return `asc=${lastAsc} | desc=${lastDesc} | due=${dueAsc} | t2=${firstAsc}`
})
```

```ts
const theInternetTablesPlaywright = async (browser: Playwright.Browser, _: string, files: Files) => {
  const context = await browser.newContext()
  try {
    await context.routeFromHAR(files.recording("the-internet-workflows"), { notFound: "abort" })
    const page = await context.newPage()
    await page.goto(theInternetTables)
    const readAll = async (selector: string) => {
      const values: Array<string> = []
      for (const cell of await page.locator(selector).all()) values.push(((await cell.textContent()) ?? "").trim())
      return values.join(",")
    }
    const lastName = page.locator("#table1 th").filter({ hasText: "Last Name" })
    await lastName.click()
    await page.locator("#table1 th.headerSortDown").filter({ hasText: "Last Name" }).waitFor()
    const lastAsc = await readAll("#table1 tbody tr td:nth-child(1)")
    await lastName.click()
    await page.locator("#table1 th.headerSortUp").filter({ hasText: "Last Name" }).waitFor()
    const lastDesc = await readAll("#table1 tbody tr td:nth-child(1)")
    await page.locator("#table1 th").filter({ hasText: "Due" }).click()
    await page.locator("#table1 th.headerSortDown").filter({ hasText: "Due" }).waitFor()
    const dueAsc = await readAll("#table1 tbody tr td:nth-child(4)")
    await page.locator("#table2 th").filter({ hasText: "First Name" }).click()
    await page.locator("#table2 th.headerSortDown").filter({ hasText: "First Name" }).waitFor()
    const firstAsc = await readAll("#table2 tbody td.first-name")
    return `asc=${lastAsc} | desc=${lastDesc} | due=${dueAsc} | t2=${firstAsc}`
  } finally {
    await context.close()
  }
}
```
