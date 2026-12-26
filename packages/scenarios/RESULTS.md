# Fresh performance comparison: Chromium and Firefox

Generated from preserved measurements with `pnpm scenarios:report`. No browsers are launched by report generation. Positive gaps mean Strider is slower.

## Provenance and timing boundaries

- chromium: Chrome/155.0.8059.79 155.0.8059.79; measured 2026-12-26 at source `b391255657767320e22b93a11928217edd07a8e0`; Playwright 1.64.1; Node v24.21.0; 20 scheduled repetitions after one initial verification/warmup.
  Same pinned stock executable; each library retains its default launch arguments.
  Launch boundary: Fresh browser through verified first page and shutdown, one warmup then alternating pairs; no filesystem cache reset.
- firefox: firefox 158.0; measured 2026-12-26 at source `b391255657767320e22b93a11928217edd07a8e0`; Playwright 1.64.1; Node v24.21.0; 20 scheduled repetitions after one initial verification/warmup.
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

- All inputs ran on GitHub-hosted runners through the benchmarks workflow, 20 repetitions, one job per browser and order. With fca7e7c1's harness first: Chromium https://github.com/usestrider/strider/actions/runs/51905088947, Firefox https://github.com/usestrider/strider/actions/runs/51905113095. With b3912556's first: Chromium https://github.com/usestrider/strider/actions/runs/51932903466, Firefox https://github.com/usestrider/strider/actions/runs/51932928822. The workflow keeps their artifacts for 30 days. Gaps in the tables are from the runs with fca7e7c1 first.
- Firefox launch is shown with and without Strider's startup cache. The option, startupCacheDirectory, is off by default, so the row "Launch, first page, and shutdown" is what a launch costs without it. With fca7e7c1 first, the gap on b3912556 was +39.8% [+34.8%, +45.0%] without the cache and +5.9% [+3.7%, +8.2%] with it; with b3912556 first, +35.4% [+31.8%, +39.1%] and +1.8% [-0.6%, +4.2%]. The cache directory had already been filled by an earlier launch, so these figures don't show what a first launch with an empty directory costs. fca7e7c1 has no row with the cache on, so there is no change to report for it. Without the cache, the gap was lower on b3912556 than on fca7e7c1 in both orders: a change of -8.0% [-11.9%, -3.9%] with fca7e7c1 first and -6.3% [-9.7%, -2.8%] with b3912556 first.
- No scenario is confirmed as regressed. Chromium's navigation scenario changed by +4.6% [+0.1%, +9.3%] with fca7e7c1 first and +2.8% [-2.8%, +8.8%] with b3912556 first: higher in one order only, so not confirmed as a regression.
- With fca7e7c1 first, Strider's timed repetition 1 of fca7e7c1's HAR scenario on Chromium timed out waiting for "42 sold" to be visible. The scenario makes that check both while recording and while replaying, and the saved output doesn't say which one failed. That run therefore has no baseline gap for the scenario, and its change cannot be judged in both orders. With b3912556 first, in one order only, it was +2.6% [-1.0%, +6.3%].
- With fca7e7c1 first, one of Playwright's 20 Chromium launches in fca7e7c1's half took 1302 ms (repetition 2, against Strider's 577 ms in the same pair), where Playwright's median was 392 ms. That pair lowers fca7e7c1's mean launch gap and widens its interval: the table has +33.9% [+17.4%, +52.6%], and the other 19 pairs alone give +41.9%. It also raises Playwright's p90 there to 818 ms, about twice b3912556's half of the same job (drift -50.9%). No sample is dropped.
- With b3912556 first, the Chromium launch gap was +42.3% [+39.9%, +44.8%] on fca7e7c1 and +13.8% [+1.8%, +27.3%] on b3912556, a change of -20.0% [-28.6%, -10.4%]. Strider's first timed launch on b3912556 took 1804 ms, against Playwright's 591 ms in the same pair and Strider's own median of 638 ms. That pair raises b3912556's gap and widens its interval: the other 19 pairs alone give +8.1% [+6.3%, +9.9%]. No sample is dropped.
- On Chromium, fca7e7c1 logged warnings in the parallel-tests scenario for rejected Browser.setDownloadBehavior releases, because the context no longer existed: 17 in run 51905088947 and 16 in run 51932903466. In The Internet's scenario it also logged route decisions on fontawesome-webfont files that could not be applied because the session had detached: one in run 51905088947 and three in run 51932903466. b3912556 logged no warnings or errors in any of the four runs.

## Before and after

Baseline `fca7e7c1` against main `b3912556`, each running its own harness. For each browser both ran on one hosted runner, the baseline first. A gap is the geometric mean of the paired Strider / Playwright ratios, minus one, with its two-sided 95% Student t interval. Change is main's Strider / Playwright ratio over the baseline's, minus one, with Welch's 95% interval on the logs of the paired ratios. Drift is Playwright's own time on main over its time at the baseline, p50 / p90.

**behind**: the interval on main lies wholly above +10%. **inconclusive**: only its middle does, so it isn't a pass. **regressed**: the change's interval lies wholly above zero, also with the two commits run in the opposite order; **higher in one order only** and **higher, not run swapped** mark a rise that is not confirmed as a regression.

Run a second time in the opposite order: chromium, firefox.

† The scenario's program differs between the two commits, so its change includes the program's.

| Browser | Scenario | Baseline gap | Main gap | Change | Playwright drift | Status |
|---|---|---:|---:|---:|---:|---|
| chromium | Launch, first page, and shutdown | +33.9% [+17.4%, +52.6%] | +10.4% [+7.5%, +13.3%] | -17.5% [-27.7%, -6.0%] | -4.2% / -50.9% | inconclusive |
| chromium | 20 pages in one context | +58.2% [+56.4%, +60.0%] | -2.9% [-4.1%, -1.6%] | -38.6% [-39.6%, -37.6%] | -2.5% / -9.2% | – |
| chromium | 300 actions in one session | +95.0% [+94.7%, +95.4%] | -0.2% [-0.4%, +0.1%] | -48.8% [-49.0%, -48.7%] | -0.3% / -0.3% | – |
| chromium | 4 parallel tests sharing one browser | +35.6% [+34.0%, +37.2%] | -4.2% [-5.5%, -2.8%] | -29.3% [-30.5%, -28.1%] | +1.7% / +1.8% | – |
| chromium | The README's program | +5.1% [+1.1%, +9.2%] | +4.4% [-2.2%, +11.5%] | -0.6% [-7.6%, +6.8%] | +1.3% / -1.7% | – |
| chromium | A login reused through storage state | +6.9% [+5.5%, +8.4%] | +3.1% [+1.5%, +4.8%] | -3.6% [-5.5%, -1.6%] | +1.4% / +3.2% | – |
| chromium | A popup with a dialog inside it | +6.4% [+4.4%, +8.6%] | +1.5% [-1.0%, +4.1%] | -4.6% [-7.5%, -1.6%] | +10.4% / +5.4% | – |
| chromium | A route that blocks analytics | +2.0% [-0.8%, +4.9%] | +4.0% [+1.8%, +6.4%] | +2.0% [-1.5%, +5.5%] | +7.2% / +7.7% | – |
| chromium | A file upload, from bytes | +21.0% [+18.1%, +24.0%] | +8.7% [+5.2%, +12.4%] | -10.2% [-13.6%, -6.6%] | +5.5% / +3.6% | – |
| chromium | A response's body, from a click | +6.5% [+2.4%, +10.7%] | +4.9% [+1.0%, +8.9%] | -1.5% [-6.5%, +3.7%] | +2.3% / +5.6% | – |
| chromium | Waiting for the navigation a click causes | +1.1% [-1.2%, +3.4%] | +5.7% [+1.6%, +10.0%] | +4.6% [+0.1%, +9.3%] | -0.1% / +0.6% | higher in one order only |
| chromium | A HAR recorded, then replayed | incomplete | +10.3% [+8.6%, +12.0%] | – | -6.4% / -10.6% | inconclusive |
| chromium | The Internet's login † | +7.3% [+2.5%, +12.3%] | -1.3% [-8.1%, +6.0%] | -8.0% [-15.2%, -0.2%] | -5.1% / +9.2% | – |
| chromium | The Internet's dynamic controls † | -5.5% [-6.2%, -4.9%] | -5.6% [-6.5%, -4.8%] | -0.1% [-1.2%, +0.9%] | -0.0% / +0.2% | – |
| chromium | A video of a run | – | – | – | – | baseline only |
| chromium | A video of a run, on Firefox | – | – | – | – | baseline only |
| chromium | 20 pages in one context, emulating focus | – | -3.5% [-5.5%, -1.6%] | – | – | main only |
| chromium | SauceDemo checkout workflow | – | -5.2% [-6.6%, -3.6%] | – | – | main only |
| chromium | Books to Scrape paginated catalog | – | +1.9% [-1.6%, +5.5%] | – | – | main only |
| chromium | TodoMVC React session | – | -1.8% [-2.5%, -1.1%] | – | – | main only |
| chromium | The Internet's TinyMCE iframe editor | – | +8.8% [+3.1%, +14.9%] | – | – | main only |
| chromium | The Internet's HTML drag and drop | – | -2.2% [-8.1%, +4.1%] | – | – | main only |
| chromium | The Internet's infinite scroll | – | +9.9% [+2.3%, +18.0%] | – | – | main only |
| chromium | The Internet's sortable data tables | – | -8.3% [-14.6%, -1.6%] | – | – | main only |
| firefox | Launch, first page, and shutdown | +51.9% [+47.8%, +56.2%] | +39.8% [+34.8%, +45.0%] | -8.0% [-11.9%, -3.9%] | +10.0% / +5.3% | behind |
| firefox | 20 pages in one context | +12.1% [+7.9%, +16.5%] | +6.6% [+1.8%, +11.5%] | -5.0% [-10.3%, +0.6%] | +1.4% / +0.6% | – |
| firefox | 300 actions in one session | +32.7% [+32.0%, +33.4%] | -30.5% [-30.9%, -30.1%] | -47.6% [-48.0%, -47.2%] | +0.3% / +0.2% | – |
| firefox | 4 parallel tests sharing one browser | +7.8% [+2.2%, +13.7%] | -15.6% [-20.6%, -10.2%] | -21.7% [-27.6%, -15.3%] | +0.7% / +6.7% | – |
| firefox | The README's program | +7.1% [-12.9%, +31.6%] | +2.1% [-15.9%, +24.0%] | -4.6% [-27.3%, +25.2%] | +0.8% / -4.4% | – |
| firefox | A login reused through storage state | +31.4% [+12.4%, +53.8%] | +12.5% [-4.8%, +33.0%] | -14.4% [-31.3%, +6.6%] | -8.5% / +2.6% | inconclusive |
| firefox | A popup with a dialog inside it | +55.4% [+28.5%, +87.8%] | +10.5% [-7.8%, +32.5%] | -28.9% [-44.7%, -8.5%] | +1.9% / +1.2% | inconclusive |
| firefox | A route that blocks analytics | +39.6% [+10.1%, +76.9%] | +19.3% [-5.1%, +50.1%] | -14.5% [-37.7%, +17.2%] | -11.2% / +4.7% | inconclusive |
| firefox | A file upload, from bytes | +38.4% [+8.6%, +76.4%] | +3.4% [-18.0%, +30.3%] | -25.3% [-45.8%, +2.9%] | -9.4% / +0.8% | – |
| firefox | A response's body, from a click | +36.7% [+11.8%, +67.2%] | +12.2% [-6.5%, +34.7%] | -17.9% [-36.7%, +6.5%] | +0.9% / +7.6% | inconclusive |
| firefox | Waiting for the navigation a click causes | +21.4% [+0.2%, +47.0%] | +2.6% [-13.0%, +21.1%] | -15.4% [-33.6%, +7.7%] | -1.0% / +4.9% | – |
| firefox | A HAR recorded, then replayed | +44.9% [+19.7%, +75.3%] | +14.0% [-6.3%, +38.6%] | -21.3% [-39.5%, +2.2%] | +6.0% / +10.2% | inconclusive |
| firefox | The Internet's login † | incomplete | +43.3% [+29.2%, +59.0%] | – | -1.8% / +29.7% | behind |
| firefox | The Internet's dynamic controls † | -3.6% [-5.0%, -2.2%] | -6.1% [-7.8%, -4.3%] | -2.6% [-4.8%, -0.3%] | +0.4% / +1.9% | – |
| firefox | Launch, first page, and shutdown, with Strider's startup cache on | – | +5.9% [+3.7%, +8.2%] | – | – | main only |
| firefox | SauceDemo checkout workflow | – | +5.6% [-2.3%, +14.0%] | – | – | main only |
| firefox | Books to Scrape paginated catalog | – | +40.7% [+33.7%, +48.2%] | – | – | main only; behind |
| firefox | TodoMVC React session | – | -2.5% [-6.2%, +1.4%] | – | – | main only |
| firefox | The Internet's TinyMCE iframe editor | – | +24.7% [+11.9%, +38.9%] | – | – | main only; behind |
| firefox | The Internet's infinite scroll | – | +11.1% [-2.1%, +26.0%] | – | – | main only; inconclusive |
| firefox | The Internet's sortable data tables | – | -0.6% [-14.3%, +15.4%] | – | – | main only |

### Failures at either commit

- chromium, `fca7e7c1`, A HAR recorded, then replayed, strider, timed repetitions 1: Expected page.getByText("42 sold") to be visible (baseline first)
- firefox, `fca7e7c1`, The Internet's login, strider, initial check: Expected page.getByText("You logged into a secure area!") to be visible (both orders)
- firefox, `fca7e7c1`, The Internet's login, strider, timed repetitions 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20: Expected page.getByText("You logged into a secure area!") to be visible (both orders)

## Paired workflow results

| Browser | Scenario | Strider p50 / p90 | Playwright p50 / p90 | p50 gap | p90 gap |
|---|---|---:|---:|---:|---:|
| chromium | Launch, first page, and shutdown | 414.349 / 433.823 | 375.774 / 401.340 | +10.3% | +8.1% |
| chromium | 20 pages in one context | 2198.056 / 2288.382 | 2261.271 / 2312.513 | -2.8% | -1.0% |
| chromium | 20 pages in one context, emulating focus | 2232.347 / 2386.936 | 2296.788 / 2445.332 | -2.8% | -2.4% |
| chromium | 300 actions in one session | 5199.725 / 5236.973 | 5200.188 / 5217.629 | -0.0% | +0.4% |
| chromium | 4 parallel tests sharing one browser | 1721.715 / 1789.962 | 1804.680 / 1846.444 | -4.6% | -3.1% |
| chromium | The README's program | 196.492 / 221.802 | 184.621 / 194.789 | +6.4% | +13.9% |
| chromium | A login reused through storage state | 586.047 / 608.342 | 566.399 / 595.616 | +3.5% | +2.1% |
| chromium | A popup with a dialog inside it | 301.181 / 309.789 | 296.490 / 305.532 | +1.6% | +1.4% |
| chromium | A route that blocks analytics | 176.224 / 188.996 | 170.143 / 177.591 | +3.6% | +6.4% |
| chromium | A file upload, from bytes | 179.696 / 194.079 | 168.281 / 175.011 | +6.8% | +10.9% |
| chromium | A response's body, from a click | 200.186 / 212.840 | 184.463 / 211.928 | +8.5% | +0.4% |
| chromium | Waiting for the navigation a click causes | 278.012 / 290.534 | 266.754 / 275.192 | +4.2% | +5.6% |
| chromium | A HAR recorded, then replayed | 332.079 / 342.367 | 301.020 / 310.479 | +10.3% | +10.3% |
| chromium | The Internet's login | 432.024 / 538.552 | 442.273 / 547.295 | -2.3% | -1.6% |
| chromium | The Internet's dynamic controls | 3413.585 / 3448.867 | 3579.493 / 3597.251 | -4.6% | -4.1% |
| chromium | SauceDemo checkout workflow | 732.646 / 760.534 | 773.075 / 804.845 | -5.2% | -5.5% |
| chromium | Books to Scrape paginated catalog | 835.196 / 959.337 | 846.978 / 861.498 | -1.4% | +11.4% |
| chromium | TodoMVC React session | 1202.963 / 1217.169 | 1217.336 / 1250.055 | -1.2% | -2.6% |
| chromium | The Internet's TinyMCE iframe editor | 799.759 / 836.846 | 683.655 / 700.968 | +17.0% | +19.4% |
| chromium | The Internet's HTML drag and drop | 537.243 / 688.753 | 598.555 / 616.327 | -10.2% | +11.8% |
| chromium | The Internet's infinite scroll | 482.816 / 631.381 | 465.875 / 482.826 | +3.6% | +30.8% |
| chromium | The Internet's sortable data tables | 507.638 / 650.850 | 575.135 / 598.284 | -11.7% | +8.8% |
| firefox | Launch, first page, and shutdown | 1734.242 / 1891.955 | 1285.565 / 1346.999 | +34.9% | +40.5% |
| firefox | Launch, first page, and shutdown, with Strider's startup cache on | 1292.058 / 1329.975 | 1202.137 / 1308.615 | +7.5% | +1.6% |
| firefox | 20 pages in one context | 6557.263 / 7075.480 | 6026.898 / 7454.365 | +8.8% | -5.1% |
| firefox | 300 actions in one session | 5424.200 / 5508.387 | 7794.673 / 8016.807 | -30.4% | -31.3% |
| firefox | 4 parallel tests sharing one browser | 2324.637 / 2515.624 | 2605.415 / 3350.624 | -10.8% | -24.9% |
| firefox | The README's program | 330.158 / 390.890 | 287.906 / 915.108 | +14.7% | -57.3% |
| firefox | A login reused through storage state | 1040.055 / 1095.924 | 789.378 / 1862.873 | +31.8% | -41.2% |
| firefox | A popup with a dialog inside it | 551.431 / 604.253 | 440.689 / 1300.247 | +25.1% | -53.5% |
| firefox | A route that blocks analytics | 311.224 / 370.233 | 221.804 / 936.782 | +40.3% | -60.5% |
| firefox | A file upload, from bytes | 262.080 / 356.327 | 230.857 / 923.098 | +13.5% | -61.4% |
| firefox | A response's body, from a click | 354.323 / 415.907 | 293.946 / 1026.503 | +20.5% | -59.5% |
| firefox | Waiting for the navigation a click causes | 426.234 / 468.627 | 383.325 / 1080.488 | +11.2% | -56.6% |
| firefox | A HAR recorded, then replayed | 639.759 / 772.902 | 486.474 / 1264.828 | +31.5% | -38.9% |
| firefox | The Internet's login | 816.938 / 876.135 | 515.420 / 1066.888 | +58.5% | -17.9% |
| firefox | The Internet's dynamic controls | 3476.569 / 3525.408 | 3669.453 / 4044.062 | -5.3% | -12.8% |
| firefox | SauceDemo checkout workflow | 1072.687 / 1113.567 | 960.213 / 1407.855 | +11.7% | -20.9% |
| firefox | Books to Scrape paginated catalog | 1853.014 / 1917.070 | 1274.317 / 1748.851 | +45.4% | +9.6% |
| firefox | TodoMVC React session | 1784.682 / 1833.221 | 1765.694 / 2256.609 | +1.1% | -18.8% |
| firefox | The Internet's TinyMCE iframe editor | 952.758 / 1049.815 | 716.204 / 1299.627 | +33.0% | -19.2% |
| firefox | The Internet's infinite scroll | 701.627 / 802.121 | 580.503 / 1324.932 | +20.9% | -39.5% |
| firefox | The Internet's sortable data tables | 674.084 / 753.073 | 612.243 / 1377.442 | +10.1% | -45.3% |

Scenarios without Playwright twins have no comparison gap. Unsupported comparisons and Chromium-only diagnostics are labeled in each run's detailed report.

## Reproduction and evidence

See [the scenario instructions](README.md) for the executable regeneration command, workload sizes and pinned browser provisioning. Inputs are the preserved measurements.json files; an optional source-bound context file retains reviewed correctness observations. Raw ordered attempts, recording validation, source snapshots/hashes, exact browser versions, executable hashes and launch settings remain in the external evidence directories. Detailed reports below are generated from those same measurements, including their original metadata and source.

## chromium detailed report

*Written by `pnpm scenarios` on 2026-12-26: Chrome/155.0.8059.79 155.0.8059.79, the integration environment's, driven headless by Strider at `b391255` and by Playwright 1.64.1 through `playwright-core`; Node v24.21.0; Intel(R) Xeon(R) 6975P-C, 4 threads, 15 GiB, Linux 7.0.0-1018-aws, load 6.6 4.6 3.5 at the end. Timings are each scenario's wall time over 20 scheduled runs after one that warms it up, which libraries take turns going first in; so they move with whatever else the machine runs. Regenerate from saved measurements with `pnpm scenarios:report`.*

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
      "--disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,AvoidCorsURLLoaderRestartOnRedirect,HttpsUpgrades,HttpsFirstBalancedMode",
      "--metrics-recording-only",
      "--password-store=basic",
      "--use-mock-keychain",
      "--headless",
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      "--remote-debugging-pipe",
      "--user-data-dir=/tmp/nix-shell.I54Bak/strider-chromium-34hK5u",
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
      "--user-data-dir=/tmp/nix-shell.I54Bak/playwright_chromiumdev_profile-qrLkO8",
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
  "sourceCommit": "b391255657767320e22b93a11928217edd07a8e0",
  "sourceHashes": {
    "bin.ts": "dcd6f3f42be99ee46bfe46f6b480d061f0af209711d86d324bdacd7cbb151cbd",
    "runner.ts": "3d0f4e2d86b7998b9661c8d20697a8737085fec1816d0752b59328a0b2900b4e",
    "report.ts": "d0074bdca0540df95415a166b3cfd149b9a4d5a13573ed29057b1b7909cd718d",
    "scenarios.ts": "9f69f1ec467c046317334056c8a05f9ec276bbc760372b8b131178027884cc13",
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
| Launch, first page, and shutdown | p50 414 ms (p90 434 ms); 20/20 successful | p50 376 ms (p90 401 ms); 20/20 successful | ✓ `0` | ✓ `0` | 0 / – | +10.3% | +8.1% |
| 20 pages in one context | p50 2198 ms (p90 2288 ms); 20/20 successful | p50 2261 ms (p90 2313 ms); 20/20 successful | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | 13 / 17 | -2.8% | -1.0% |
| 20 pages in one context, emulating focus | p50 2232 ms (p90 2387 ms); 20/20 successful | p50 2297 ms (p90 2445 ms); 20/20 successful | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | 13 / 17 | -2.8% | -2.4% |
| 300 actions in one session | p50 5200 ms (p90 5237 ms); 20/20 successful | p50 5200 ms (p90 5218 ms); 20/20 successful | ✓ `150:value-149` | ✓ `150:value-149` | 9 / 14 | -0.0% | +0.4% |
| 4 parallel tests sharing one browser | p50 1722 ms (p90 1790 ms); 20/20 successful | p50 1805 ms (p90 1846 ms); 20/20 successful | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | 16 / 15 | -4.6% | -3.1% |
| The README's program | p50 196 ms (p90 222 ms); 20/20 successful | p50 185 ms (p90 195 ms); 20/20 successful | ✓ `Added to cart` | ✓ `Added to cart` | 7 / 11 | +6.4% | +13.9% |
| A login reused through storage state | p50 586 ms (p90 608 ms); 20/20 successful | p50 566 ms (p90 596 ms); 20/20 successful | ✓ `Signed in` | ✓ `Signed in` | 15 / 24 | +3.5% | +2.1% |
| A popup with a dialog inside it | p50 301 ms (p90 310 ms); 20/20 successful | p50 296 ms (p90 306 ms); 20/20 successful | ✓ `Allowed` | ✓ `Allowed` | 11 / 15 | +1.6% | +1.4% |
| A route that blocks analytics | p50 176 ms (p90 189 ms); 20/20 successful | p50 170 ms (p90 178 ms); 20/20 successful | ✓ `analytics blocked` | ✓ `analytics blocked` | 7 / 11 | +3.6% | +6.4% |
| A file upload, from bytes | p50 180 ms (p90 194 ms); 20/20 successful | p50 168 ms (p90 175 ms); 20/20 successful | ✓ `receipt.txt:4` | ✓ `receipt.txt:4` | 9 / 15 | +6.8% | +10.9% |
| A response's body, from a click | p50 200 ms (p90 213 ms); 20/20 successful | p50 184 ms (p90 212 ms); 20/20 successful | ✓ `tea × 1` | ✓ `tea × 1` | 15 / 15 | +8.5% | +0.4% |
| Waiting for the navigation a click causes | p50 278 ms (p90 291 ms); 20/20 successful | p50 267 ms (p90 275 ms); 20/20 successful | ✓ `Orders` | ✓ `Orders` | 8 / 11 | +4.2% | +5.6% |
| A HAR recorded, then replayed | p50 332 ms (p90 342 ms); 20/20 successful | p50 301 ms (p90 310 ms); 20/20 successful | ✓ `42 sold` | ✓ `42 sold` | 17 / 21 | +10.3% | +10.3% |
| The Internet's login | p50 432 ms (p90 539 ms); 20/20 successful | p50 442 ms (p90 547 ms); 20/20 successful | ✓ `Secure Area` | ✓ `Secure Area` | 12 / 15 | -2.3% | -1.6% |
| The Internet's dynamic controls | p50 3414 ms (p90 3449 ms); 20/20 successful | p50 3579 ms (p90 3597 ms); 20/20 successful | ✓ `Strider` | ✓ `Strider` | 13 / 15 | -4.6% | -4.1% |
| SauceDemo checkout workflow | p50 733 ms (p90 761 ms); 20/20 successful | p50 773 ms (p90 805 ms); 20/20 successful | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | 29 / 33 | -5.2% | -5.5% |
| Books to Scrape paginated catalog | p50 835 ms (p90 959 ms); 20/20 successful | p50 847 ms (p90 861 ms); 20/20 successful | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | 27 / 29 | -1.4% | +11.4% |
| TodoMVC React session | p50 1203 ms (p90 1217 ms); 20/20 successful | p50 1217 ms (p90 1250 ms); 20/20 successful | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | 35 / 39 | -1.2% | -2.6% |
| The Internet's TinyMCE iframe editor | p50 800 ms (p90 837 ms); 20/20 successful | p50 684 ms (p90 701 ms); 20/20 successful | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | 20 / 24 | +17.0% | +19.4% |
| The Internet's HTML drag and drop | p50 537 ms (p90 689 ms); 20/20 successful | p50 599 ms (p90 616 ms); 20/20 successful | ✓ `B-A,A-B,B-A` | ✓ `B-A,A-B,B-A` | 14 / 22 | -10.2% | +11.8% |
| The Internet's infinite scroll | p50 483 ms (p90 631 ms); 20/20 successful | p50 466 ms (p90 483 ms); 20/20 successful | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | 20 / 24 | +3.6% | +30.8% |
| The Internet's sortable data tables | p50 508 ms (p90 651 ms); 20/20 successful | p50 575 ms (p90 598 ms); 20/20 successful | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | 25 / 29 | -11.7% | +8.8% |

Gaps are (Strider / Playwright − 1) × 100, positive means Strider is slower. p50 uses the existing upper-median estimator and p90 the sorted sample at floor(0.9 × n). Gaps are withheld if either library failed. Timing counts are successful/attempted repetitions; failed attempts are excluded from statistics. Initial outcomes above are retained separately.


Chromium diagnostics below are grouped sequential controls, not paired Firefox comparisons or performance gates.

### Chromium only: what a waiting expectation costs the page (Q82)

Strider evaluates a waiting expectation at every animation frame (QUIRKS.md, Q82). A page animating 200 of its 3000 elements each frame shows `#ready` after 3000 ms; the renderers' CPU time per second is read from `/proc` while each library waits for it, and while each leaves the page alone for as long.

| | Renderer CPU per second |
|---|---|
| Strider, idle | p50 410 ms (p90 433 ms) |
| Strider, `Expect.toBeVisible` waiting | p50 482 ms (p90 484 ms) |
| Playwright, idle | p50 407 ms (p90 430 ms) |
| Playwright, `locator.waitFor()` waiting | p50 390 ms (p90 413 ms) |

### Chromium only: what an interceptor installed costs a load (Q103)

Strider keeps Chromium's `Fetch` interceptor enabled. The public page layer also handles authentication challenges, which pauses document requests at their request stage even without a user route; subresources are not all paused. The no-route row therefore includes that retained scheduling and interception cost. Q103's historical no-match-only description does not describe this full page workload. A page with 300 images, each a request, loaded to its `load` event:

| | Load |
|---|---|
| Strider, no user route (document challenge interception retained) | p50 344 ms (p90 383 ms) |
| Strider, a route matching nothing on the page | p50 392 ms (p90 410 ms) |
| Playwright, no route | p50 293 ms (p90 316 ms) |
| Playwright, a route matching nothing on the page | p50 385 ms (p90 392 ms) |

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
Strider:    --no-first-run --no-default-browser-check --no-service-autorun --disable-infobars --disable-sync --disable-component-update --disable-background-networking --disable-default-apps --disable-client-side-phishing-detection --disable-domain-reliability --disable-breakpad --disable-hang-monitor --disable-prompt-on-repost --disable-component-extensions-with-background-pages --disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,AvoidCorsURLLoaderRestartOnRedirect,HttpsUpgrades,HttpsFirstBalancedMode --metrics-recording-only --password-store=basic --use-mock-keychain --headless --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4 --remote-debugging-pipe --user-data-dir=/tmp/nix-shell.I54Bak/strider-chromium-34hK5u --no-startup-window
Playwright: --disable-field-trial-config --disable-background-networking --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-back-forward-cache --disable-breakpad --disable-client-side-phishing-detection --disable-component-extensions-with-background-pages --disable-component-update --no-default-browser-check --disable-default-apps --disable-dev-shm-usage --disable-edgeupdater --disable-extensions --disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,BlockOriginHeaderModificationOnRedirect,AvoidCorsURLLoaderRestartOnRedirect,Translate,AutoDeElevate,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion --enable-features=CDPScreenshotNewSurface --allow-pre-commit-input --disable-hang-monitor --disable-ipc-flooding-protection --disable-popup-blocking --disable-prompt-on-repost --disable-renderer-backgrounding --disable-updater-scheduler --force-color-profile=srgb --metrics-recording-only --no-first-run --password-store=basic --use-mock-keychain --no-service-autorun --export-tagged-pdf --disable-search-engine-choice-screen --unsafely-disable-devtools-self-xss-warnings --edge-skip-compat-layer-relaunch --disable-infobars --disable-search-engine-choice-screen --disable-sync --enable-unsafe-swiftshader --headless --hide-scrollbars --mute-audio --blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4 --no-sandbox --user-data-dir=/tmp/nix-shell.I54Bak/playwright_chromiumdev_profile-qrLkO8 --remote-debugging-pipe --no-startup-window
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
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(`${origin}/report`)
    yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
    yield* har.entries.waitFor((count) => count >= 2)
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

*Written by `pnpm scenarios` on 2026-12-26: headless, Strider at `b391255` driving firefox 158.0, the integration environment's, and Playwright 1.64.1 through `playwright-core` driving its patched build, 157.0; Node v24.21.0; Intel(R) Xeon(R) 6975P-C, 4 threads, 15 GiB, Linux 7.0.0-1018-aws, load 2.2 2.0 2.0 at the end. Timings are each scenario's wall time over 20 scheduled runs after one that warms it up, which libraries take turns going first in; so they move with whatever else the machine runs. Regenerate from saved measurements with `pnpm scenarios:report`.*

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
      "/tmp/nix-shell.mFafwP/strider-firefox-W6j6JO"
    ],
    "playwright": [
      "/nix/store/5hczwfnqbc2wb9n2j4na1d4jb01cqr0m-scenario-playwright-firefox-157.0-1555/firefox/firefox",
      "-no-remote",
      "-headless",
      "-profile",
      "/tmp/nix-shell.mFafwP/playwright_firefoxdev_profile-66D1hg",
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
  "sourceCommit": "b391255657767320e22b93a11928217edd07a8e0",
  "sourceHashes": {
    "bin.ts": "dcd6f3f42be99ee46bfe46f6b480d061f0af209711d86d324bdacd7cbb151cbd",
    "runner.ts": "3d0f4e2d86b7998b9661c8d20697a8737085fec1816d0752b59328a0b2900b4e",
    "report.ts": "d0074bdca0540df95415a166b3cfd149b9a4d5a13573ed29057b1b7909cd718d",
    "scenarios.ts": "9f69f1ec467c046317334056c8a05f9ec276bbc760372b8b131178027884cc13",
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
| Launch, first page, and shutdown | p50 1734 ms (p90 1892 ms); 20/20 successful | p50 1286 ms (p90 1347 ms); 20/20 successful | ✓ `0` | ✓ `0` | 0 / – | +34.9% | +40.5% |
| Launch, first page, and shutdown, with Strider's startup cache on | p50 1292 ms (p90 1330 ms); 20/20 successful | p50 1202 ms (p90 1309 ms); 20/20 successful | ✓ `0` | ✓ `0` | 0 / – | +7.5% | +1.6% |
| 20 pages in one context | p50 6557 ms (p90 7075 ms); 20/20 successful | p50 6027 ms (p90 7454 ms); 20/20 successful | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | ✓ `1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1` | 13 / 17 | +8.8% | -5.1% |
| 300 actions in one session | p50 5424 ms (p90 5508 ms); 20/20 successful | p50 7795 ms (p90 8017 ms); 20/20 successful | ✓ `150:value-149` | ✓ `150:value-149` | 9 / 14 | -30.4% | -31.3% |
| 4 parallel tests sharing one browser | p50 2325 ms (p90 2516 ms); 20/20 successful | p50 2605 ms (p90 3351 ms); 20/20 successful | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | ✓ `25:value-24,25:value-24,25:value-24,25:value-24` | 16 / 15 | -10.8% | -24.9% |
| The README's program | p50 330 ms (p90 391 ms); 20/20 successful | p50 288 ms (p90 915 ms); 20/20 successful | ✓ `Added to cart` | ✓ `Added to cart` | 7 / 11 | +14.7% | -57.3% |
| A login reused through storage state | p50 1040 ms (p90 1096 ms); 20/20 successful | p50 789 ms (p90 1863 ms); 20/20 successful | ✓ `Signed in` | ✓ `Signed in` | 15 / 24 | +31.8% | -41.2% |
| A popup with a dialog inside it | p50 551 ms (p90 604 ms); 20/20 successful | p50 441 ms (p90 1300 ms); 20/20 successful | ✓ `Allowed` | ✓ `Allowed` | 11 / 15 | +25.1% | -53.5% |
| A route that blocks analytics | p50 311 ms (p90 370 ms); 20/20 successful | p50 222 ms (p90 937 ms); 20/20 successful | ✓ `analytics blocked` | ✓ `analytics blocked` | 7 / 11 | +40.3% | -60.5% |
| A file upload, from bytes | p50 262 ms (p90 356 ms); 20/20 successful | p50 231 ms (p90 923 ms); 20/20 successful | ✓ `receipt.txt:4` | ✓ `receipt.txt:4` | 9 / 15 | +13.5% | -61.4% |
| A response's body, from a click | p50 354 ms (p90 416 ms); 20/20 successful | p50 294 ms (p90 1027 ms); 20/20 successful | ✓ `tea × 1` | ✓ `tea × 1` | 15 / 15 | +20.5% | -59.5% |
| Waiting for the navigation a click causes | p50 426 ms (p90 469 ms); 20/20 successful | p50 383 ms (p90 1080 ms); 20/20 successful | ✓ `Orders` | ✓ `Orders` | 8 / 11 | +11.2% | -56.6% |
| A HAR recorded, then replayed | p50 640 ms (p90 773 ms); 20/20 successful | p50 486 ms (p90 1265 ms); 20/20 successful | ✓ `42 sold` | ✓ `42 sold` | 17 / 21 | +31.5% | -38.9% |
| The Internet's login | p50 817 ms (p90 876 ms); 20/20 successful | p50 515 ms (p90 1067 ms); 20/20 successful | ✓ `Secure Area` | ✓ `Secure Area` | 12 / 15 | +58.5% | -17.9% |
| The Internet's dynamic controls | p50 3477 ms (p90 3525 ms); 20/20 successful | p50 3669 ms (p90 4044 ms); 20/20 successful | ✓ `Strider` | ✓ `Strider` | 13 / 15 | -5.3% | -12.8% |
| SauceDemo checkout workflow | p50 1073 ms (p90 1114 ms); 20/20 successful | p50 960 ms (p90 1408 ms); 20/20 successful | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | ✓ `2 \| Total: $28.06 \| Thank you for your order!` | 29 / 33 | +11.7% | -20.9% |
| Books to Scrape paginated catalog | p50 1853 ms (p90 1917 ms); 20/20 successful | p50 1274 ms (p90 1749 ms); 20/20 successful | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | ✓ `58 books \| £1889.76 \| Sharp Objects .. A Spy's Devotion (The Regency Spies of London #1)` | 27 / 29 | +45.4% | +9.6% |
| TodoMVC React session | p50 1785 ms (p90 1833 ms); 20/20 successful | p50 1766 ms (p90 2257 ms); 20/20 successful | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | ✓ `active=13 completed=12 remaining=13 counter=13 items left! sample=Edited 16` | 35 / 39 | +1.1% | -18.8% |
| The Internet's TinyMCE iframe editor | p50 953 ms (p90 1050 ms); 20/20 successful | p50 716 ms (p90 1300 ms); 20/20 successful | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | ✓ `Strider inside TinyMCE \| strong:Strider inside TinyMCE \| bold:true` | 20 / 24 | +33.0% | -19.2% |
| The Internet's infinite scroll | p50 702 ms (p90 802 ms); 20/20 successful | p50 581 ms (p90 1325 ms); 20/20 successful | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | ✓ `5 \| Quis illo sed natus \| In rerum itaque aliquam` | 20 / 24 | +20.9% | -39.5% |
| The Internet's sortable data tables | p50 674 ms (p90 753 ms); 20/20 successful | p50 612 ms (p90 1377 ms); 20/20 successful | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | ✓ `asc=Bach,Conway,Doe,Smith \| desc=Smith,Doe,Conway,Bach \| due=$50.00,$50.00,$51.00,$100.00 \| t2=Frank,Jason,John,Tim` | 25 / 29 | +10.1% | -45.3% |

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
    const har = yield* Har.record(page, { content: "embed" })
    yield* page.goto(`${origin}/report`)
    yield* page.getByText("42 sold").pipe(Expect.toBeVisible)
    yield* har.entries.waitFor((count) => count >= 2)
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
