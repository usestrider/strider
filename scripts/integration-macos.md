# macOS integration

CI runs it in `.github/workflows/integration.yml`, on GitHub's standard Apple Silicon `macos-15` runner
([runner image labels](https://github.com/actions/runner-images#available-images)), independently of the Linux jobs,
every night and on manual dispatch. `STRIDER_INTEGRATION_JOB` splits it into a job per browser (Jobs, below), run one
at a time (`max-parallel: 1`) so Chromium and Firefox do not compete for simultaneous hosted macOS arm64 runners.
When a scheduled run on `main` has a macOS job cancelled without acquiring a runner (zero steps executed and GitHub's
unacquired-runner annotation), `.github/workflows/integration-retry-unacquired.yml` retries it up to attempt 6, waiting
five minutes before attempts 2–3 and ten minutes before attempts 4–6: via `rerun-failed-jobs` when every executed job
passed, or via `jobs/{id}/rerun` one unacquired macOS job at a time when another job failed. Real test or job failures
and manual cancellations are never retried.

Run locally on Apple Silicon macOS with Node 24 and the repository's pinned pnpm:

```sh
brew install openssl@3
pnpm install --frozen-lockfile
pnpm test:integration:macos --no-file-parallelism
```

## Jobs

`STRIDER_INTEGRATION_JOB` selects one browser's files (`vitest.integration.macos.config.ts`). Unset or
empty, both browsers' files run, as above; any other value but these two is refused, including Linux's `webkit` and `other`.

```sh
STRIDER_INTEGRATION_JOB=firefox pnpm test:integration:macos --no-file-parallelism
```

- `firefox` runs the files whose names start with `Firefox`.
- `chromium` runs every other file: those whose names start with `Chromium`, and the two that name no browser.
  `slice/AttachedUploads.slice.test.ts` attaches to Chromium, and `adapter/StallProbe.test.ts` tests the probe that
  watches Chromium's launches, on shell children and one Chromium.

So every file runs in exactly one job, and a new one whose name starts with neither browser's runs in Chromium's:
`packages/browser/test/MacosIntegrationJobs.test.ts` checks both. Each job installs both browsers.

## Pinned builds

The entry point downloads Chrome for Testing 155.0.8059.79 (`mac-arm64`) and Firefox 158.0 (Mozilla's universal
macOS DMG), verifies their SHA-256 before extracting or mounting, and deletes the temporary installation after
the run. Both match the Linux browser versions, but are separate pins in `browsers.macos.json`; Linux still
uses `browsers.json` and Nix. Runner-image browsers can change independently and are never used. Chrome for
Testing provides an explicitly versioned upstream Chrome distribution when Nixpkgs Chromium is unavailable on
macOS. This tests Chrome's CDP implementation, not a macOS build of Nixpkgs Chromium.

Availability checked by downloading both archives on 2026-11-05. The Chrome URL appears in Google's
[known-good download manifest](https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json).
Google's manifest supplies versioned URLs, not checksums: the checked-in SHA-256 is calculated from the HTTPS
download. Firefox's calculated SHA-512 also matches Mozilla's
[published SHA512SUMS](https://archive.mozilla.org/pub/firefox/releases/158.0/SHA512SUMS):
`91a4bc4a84749c0f184a1d4db691e9db17ac18035f90919fa260266ed276a4d1143e9bd3a4cbeb18e576eac9bac75fe304b38a45e3866717211e48ca40a8859f`.
The entry point checks archive integrity on every run; adapter and slice setup separately require exact browser
versions. Updating either macOS pin requires downloading and hashing the new archive and running this suite.

The entry point also installs the Apple Silicon FFmpeg and FFprobe 9.0 static builds pinned in
`scripts/ffmpeg.macos.json`, verifies both archives before extraction, and supplies their absolute paths as
`STRIDER_FFMPEG` and `STRIDER_FFPROBE`. They share the browsers' temporary directory and cleanup. Real recording,
writer conformance, probing and decoding remain enabled; the missing-writer refusal runs separately.
Both downloaded archives' calculated SHA-256 matched the publisher's `.zip.sha256` files at
[the versioned build page](https://ffmpeg.martin-riedl.de/info/detail/macos/arm64/1785863997_9.0).
Updating these pins requires downloading and hashing both archives and validating the macOS recording tests.

## Browser warm-up

After unpacking, and before Vitest, the entry point starts each browser the run uses once: the plain browser,
headless, with a fresh profile in the temporary directory and the environment the tests get, loading a small page and
exiting. A `chromium` or `firefox` job starts its own browser, and an unset `STRIDER_INTEGRATION_JOB` starts both.
It logs `chromium warm-up: <time> ms` or `firefox warm-up: <time> ms`.

The first start of a freshly unpacked browser takes seconds longer than later ones on a hosted Mac, and without this
the job's first test case pays for it out of its own deadline. Measured on `macos-15` runners a few minutes after
boot, in two runs on 2026-12-25: Chrome's first start took 7.1 and 4.6 s and its second 4.9 and 1.5 s, and a second
unpacked copy paid the first start's cost again (6.9 and 4.5 s, then 2.6 and 2.3 s), so Chrome charges it for each
copy, not once for the machine. Firefox's first start took 3.2 and 3.9 s and its second 1.7 and 1.6 s, and its second
copy paid less of it (2.1 and 1.5 s first).

A start has 60 s. One that fails or runs out logs its exit status, signal and stderr, and the tests run anyway:
they judge the browser, and they keep traces.

## Scope and platform boundaries

- Every Chromium and Firefox test file in `adapter/` and `slice/` is included, including backend-specific,
  identity, capture and headers cases. Headed Chromium cases use macOS's native WindowServer; Linux retains Xvfb.
- WebKitGTK and its Xvfb tests require Linux and are excluded by file name before imports. Safari and Windows
  are outside this entry point. WebKit/Xvfb executable settings are read only when used, so importing the
  Chromium-specific tests does not require Linux executables.
- The launcher already applies its core limit through POSIX `sh` on macOS. Linux's AppArmor adjustment,
  `/proc` core-handler configuration and Xvfb are not applicable on macOS and are not copied into the job.
- The broader Linux suites (CLI, raw protocol, claims, WebKit, and upstream Astro/Vite) remain Linux-only in this
  workflow. macOS covers the requested adapter and public API slices, not all integration files.
- TLS fixtures use Homebrew `openssl@3`, resolved with `brew --prefix`, rather than assuming Apple’s LibreSSL
  supports the fixture’s `req -addext` arguments.
- UTC and `en_US.UTF-8` are explicit. Fonts, WindowServer and the runner image are supplied by GitHub, not Nix;
  pixel and layout differences are findings to investigate. This does not promise Linux's hermetic machine.
- `STRIDER_RECORD` is rejected by the entry point, environment setup and recording wrapper on macOS. The drift
  test is not selected, and Linux's traffic fixtures and names remain unchanged.
- The existing trace plugin and runner retain failed tests' protocol and owned-process traces. The job uploads
  these with `integration-macos.log` for 14 days, separately from Linux's artifact. Native crash evidence and two
  passing protocol scopes are retained as described below. Bash pipefail keeps test failures visible through `tee`.

Only a run on macOS exercises mounting and copying the Firefox app, Gatekeeper, native headed browser launches, and
TLS fixtures with Homebrew OpenSSL 3, so check a change to any of them there. Investigate failures with the retained
traces; do not turn macOS findings into skips.

For a reviewed timing investigation, dispatch `gh workflow run integration.yml --ref <reviewed-branch> -f retain_diagnostics=true`.
This selects only macOS, running `STRIDER_TRACE_RETAIN_PASSES=1 pnpm test:integration:macos --no-file-parallelism`.
The uploader runs on success, failure or cancellation and retains the log, commit/OS/Node/browser-pin metadata and
`.data/integration-failures/` for 14 days. Passing artifacts retain host/engine diagnostics, overflow/attribution markers, and one `firefox-page-create` record per
`browsingContext.create` (whether it built a window, reused an idle one, or made a blank tab, and its outcome), rather
than raw protocol traffic, with a combined 16 MiB UTF-8 budget per
file, in addition to the recorder's existing failed-scope bounds. Empty passing scopes cost nothing; headers,
entries, ownership metadata and omission markers are charged their actual UTF-8 sizes. Budget exhaustion is marked
in the last passing artifact and logged; the retained tail
is not a complete traffic history. `packages/browser/test/integration/failureTrace.ts` documents clock domains,
unavailable observations and supported child-process capture. This mode changes retention and observation only;
it adds no browser waits and changes no test deadlines or assertions.

## Native Chromium crash evidence

Every hosted macOS run sets `STRIDER_MACOS_CRASH_DATABASE` to a run-owned directory in `runner.temp`.
The entry point passes `BREAKPAD_DUMP_LOCATION` to Chromium, keeping Crashpad's database outside both the
downloaded app and scope-owned profiles. No launch flag, assertion or deadline changes. `CHROME_HEADLESS=1`
marks an unattended bot so Chromium disables uploads in the absence of enforced policy.

In the pinned Chromium source, [ChromeCrashReporterClient::Create](https://github.com/chromium/chromium/blob/155.0.8059.79/chrome/app/chrome_crash_reporter_client.cc)
overrides `DIR_CRASH_DUMPS` from `BREAKPAD_DUMP_LOCATION`, and
[Crashpad initialization](https://github.com/chromium/chromium/blob/155.0.8059.79/components/crash/core/app/crashpad.cc)
enables dumping unconditionally on macOS, irrespective of the legacy `--disable-breakpad` flag.
The [default database path](https://github.com/chromium/chromium/blob/155.0.8059.79/chrome/common/chrome_paths.cc)
is based on the default user-data directory, not `--user-data-dir`. The earlier system-report snapshot did not
inspect this database. Crashpad can intercept a crash without leaving an OS diagnostic report.

An `always()` collector copies native files before the artifact upload, even when the suite fails. It scans
Crashpad's `pending`, `completed` and `new` directories, then the user's and system's `DiagnosticReports`
directories and their `Retired` subdirectories. Native copies have a combined 64 MiB limit: at most 32 reports,
each at most 16 MiB. Each source directory has a 512-entry inspection limit. Files are read one at a time without
following symlinks; omissions, partial/invalid minidumps and filesystem errors appear in `capture-status.json`.
The live database remains Crashpad-managed: its default pruning target is 128 MiB, not a hard filesystem quota.
A single report or reports written between pruning passes can exceed it. The database lives only on that runner;
only the bounded copies are uploaded. Delayed reports and abrupt runner termination can still prevent capture.

The macOS artifact (`integration-macos-log`, followed by the job's name when there is a job per browser) retains the
log, bounded failure traces, Firefox's crash reports for a failed test in
the opted-in Firefox suites (`Firefox.adapter.test.ts`, `FirefoxSpecific.test.ts`, `FirefoxCrashReportsWritten.test.ts`, `Firefox.slice.test.ts`)
(`.data/integration-failures/*-firefox-crash/`: `.extra` annotations and minidumps up to 8 MiB each, as
`packages/browser/test/integration/failureTrace.ts` says), `.data/macos-crash-reports/`, and investigation
metadata when requested, for 14 days on success, failure or cancellation. Capture status includes pinned browser
version/archive hash, run/commit identity, time, report hashes, dump process/thread/exception IDs and header time.
`launches.ndjson` records browser root PIDs and arguments, capped at 256 KiB; individual identity records are capped
at 64 KiB. Metadata write errors are logged and saved separately when possible.

The existing `ChromiumIdentity.test.ts` deliberate renderer-crash case records its target/session, browser version,
browser PID, renderer PIDs from `SystemInfo.getProcessInfo`, and the interval between requesting `Page.crash` and
observing `Inspector.targetCrashed`. The collector verifies an exception minidump only when its PID is in that
isolated browser's renderer list and its header time falls within that interval (rounded down at the start to
match the header's one-second precision). `verification.state` is `verified`, `missing` or `not-observed`;
`nativeReports` separately states whether any native files were retained. A successful suite with unverified
capture fails the collector step after writing metadata, except with `STRIDER_INTEGRATION_JOB=firefox`, which doesn't
run that case and so stays `not-observed`; `job` names the selection (`all` when unset or empty). An already failing suite
keeps its result and the
explicit verification status. No extra crash, browser retry, polling or delay is introduced.

A stall probe (`test/integration/stallProbe.ts`) watches every child launched with `--remote-debugging-pipe`
while `STRIDER_MACOS_CRASH_DATABASE` is set. It captures a child, once, that stops answering:

- **No first reply:** 10 s after its first command nothing has arrived on its fd 4.
- **Stopped answering:** after a reply, a command is still unanswered and nothing has arrived for 10 s, counted from
  the last byte or, if later, the oldest waiting command. The probe then writes one `Browser.getVersion` of its own
  (id 2^28), which the browser process answers itself. A byte within 5 s means no stack capture, though the ping stays
  in the trace. Any byte puts the capture off, but only the ping's own reply makes the probe forget the commands then
  waiting, so a call into a page that never returns costs one ping. A ping that can't be written, to a browser that
  closed its pipe, is a `stall-probe-ping-error` event and ends the watch.

Before pinging or capturing it lets pending reads run, so a blocked test process isn't taken for a stopped browser.
The capture runs in parallel and blocks no call. It records why it was taken and how long the pipe had been silent; the
`ps` rows of the browser and its descendants (pid, ppid, pgid, state, elapsed and CPU time, RSS, wait channel,
command); `sample <pid> 2` of the browser and of each live descendant, the GPU process first (up to 32; exited ones are
listed apart); `sudo -n spindump` of the browser and `sudo -n sample` of WindowServer, for what the browser's main
thread waits on in another process; `lsof` of fds 0–4; a two-level listing of its `--user-data-dir` (at most 256
entries, with sizes and mtimes); `uptime` and `vm_stat`; and the `ps` rows (pid, ppid, pgid, state, elapsed time,
command) of every Chrome for Testing process, helper and `chrome_crashpad_handler`, whatever its parent, since crash
handlers are reparented to launchd and are no browser's descendants. Every launched Chromium records upload consent
in the shared crash database's `settings.dat` under a blocking exclusive `flock` early in startup, and writes nothing
and answers nothing while another process holds it, so the probe also records `lsof -nP <database>/settings.dat`.
The file is open only around its lock and is close-on-exec, so that lists the lock's holder and its waiters. For each
of them but the browser, up to four, it records its `ps` row (pid, ppid, pgid, state, elapsed and CPU time, command)
and `sample <pid> 2`.

Each command has its own timeout (5–15 s; `spindump` and the WindowServer sample 10 s each) and keeps its result, ok or
failed, independently. Each keeps at most 128 KiB of output: a longer stack report keeps its head, which holds the main
thread's stack, and the line of `Google Chrome for Testing Framework` among its binary images, whose load address names
that build's unsymbolized frames. The capture is written to `.data/macos-crash-reports/stall-probe-<node pid>-<browser
pid>.json`, at most 1 MiB each (stack reports shortened the same way beyond that) and at most eight files per run, and
as a `stall-probe` event on the process's connection in the failure trace, with each report shortened to 4 KiB; its
`Browser.getVersion` is a `stall-probe-ping` event there, with up to eight of the waiting commands. With
`STRIDER_TRACE_RETAIN_PASSES=1`, passing cases keep the `stall-probe*` events. The probe's own commands are not traced
as processes. `adapter/StallProbe.test.ts` shows it, with the thresholds lowered, on shell children and on a Chromium
stopped with `SIGSTOP`, and names a `python3` child holding an exclusive `flock` on a `settings.dat` in a crash
database the test creates. `test/StallProbe.test.ts` tests when it pings and captures, which processes it samples and
how it shortens a report, on any platform.

A page-call probe (`test/integration/pageCallProbe.ts`) snapshots the runner while `STRIDER_MACOS_CRASH_DATABASE`
is set: `ps -axo pid,ppid,stat,%cpu,time,rss,etime,wchan,command` of every process and `uptime`, each with its own
5 s timeout and at most 128 KiB of output. It takes one when a call into a Firefox page, an engine round, or a
`contentWindow` read that finds an iframe's frame, has gone 50 ms without a reply, in parallel and without
blocking the call: at most one every 20 s in each test process, and none while another is running. The reply disarms
it. It also takes one for every case that fails, on any backend, as the case finishes and before its trace is saved,
whatever the interval. Each is written to `.data/macos-crash-reports/page-call-probe-<node pid>-<n>.json`, at most
256 files per run, and as a `page-call-probe` entry in the case's failure trace, with each command's first 2 KiB.
It runs no `sample` and stops no process.
The page-side timing that goes with it is recorded on every backend and platform (`failureTrace.ts`).

A Firefox script-stall probe (`test/integration/firefoxScriptStallProbe.ts`) watches WebDriver BiDi `script.evaluate`
and `script.callFunction` calls (`bidiAdapter/evaluation.ts` via `tracePlugin.ts`) while `STRIDER_MACOS_CRASH_DATABASE`
is set. Fast calls that exit before 10 s disarm without allocating a trace connection. If a call stays unanswered for
10 s (`thresholdMs`), at most once every 60 s (`intervalMs`) in each test process and one at a time (`busy`), it
captures in parallel without blocking the call: `ps -axo pid,ppid,stat,%cpu,time,rss,etime,wchan,command`, `uptime`,
and `vm_stat` (5 s timeout each, 4 MiB child `maxBuffer`, and at most 128 KiB UTF-8 bytes of retained output each,
sliced on UTF-8 codepoint boundaries; failed commands record a short bounded failure summary capped at 512 UTF-8 bytes
with exit code/signal metadata rather than duplicating stderr). Target selection inspects the `ps` output captured
within the 4 MiB `maxBuffer` before applying the 128 KiB retained-output cap (rows beyond 128 KiB are inspected up to
that 4 MiB buffer; a listing exceeding 4 MiB can still be partial): it selects live Firefox parent process(es) strictly
descended from the worker and their live `plugin-container` `tab` children sorted by RSS descending (tie-broken by PID
descending, excluding `socket`, `rdd`, `crashhelper`, zombies and `<defunct>`), and runs `/usr/bin/sample <pid> 1`
(10 s timeout each) in parallel across up to 8 processes (parents first, then top-RSS tabs). The probe's own commands
are excluded from process tracing. Each capture writes `.data/macos-crash-reports/firefox-script-stall-<node pid>-<n>.json`
(at most 8 files per run, strictly within 1 MiB UTF-8 bytes each, shrinking samples and then command outputs evenly on
UTF-8 codepoint boundaries and refusing to write via `artifactError` if the serialized file still exceeds 1 MiB) and
emits `firefox-script-stall-start` and compact `firefox-script-stall` entries in the failure trace (call identifiers
capped at 256 UTF-8 bytes each, `expression`/`functionDeclaration` previews at 120 characters, command heads at 2 KiB
UTF-8 bytes, sample heads at 4 KiB UTF-8 bytes, command error summaries at 512 UTF-8 bytes, with `retainedInTrace`
reporting UTF-8 bytes; retained on passes when `STRIDER_TRACE_RETAIN_PASSES=1`). `adapter/FirefoxScriptStallProbe.test.ts`
(selected by `STRIDER_INTEGRATION_JOB=firefox`) verifies real parent and `tab` `"Call graph"` capture on a slow
`page.evaluate`, zero captures or starts on a fast one, and removes its synthetic artifact on cleanup.
`slice/Firefox.slice.test.ts` also opts into `FirefoxCrashReports` and sets `prefs: { "remote.log.level": "Warn" }` on
its suite browser layer so Firefox's 10 s `MessageHandlerFrameParent` stall ping warnings appear in stderr traces.

The worker test and deliberate-crash test, plus both files' shared contexts, retain their ordinary bounded
protocol/process histories on passing runs too. These four scopes are independent of the optional 16 MiB
passing-diagnostics budget. Match native dump time/PID against these traces and the deliberate-crash marker;
a filename alone does not identify the worker failure. The raw minidumps retain native stacks and modules for
later symbolization; the collector's small identity parser does not diagnose or symbolize a crash.
