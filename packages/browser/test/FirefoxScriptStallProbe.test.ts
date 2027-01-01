import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import childProcess, { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import { mock } from "node:test"
import { afterEach, describe, expect, it } from "vitest"
import * as FirefoxScriptStallProbe from "./integration/firefoxScriptStallProbe.ts"
import { settings as stallProbe } from "./integration/stallProbe.ts"
import { instrument } from "./integration/tracePlugin.ts"

// Exact macOS `ps -axo pid,ppid,stat,%cpu,time,rss,etime,wchan,command` rows recorded from a stalled Firefox slice run
// (worker PID 3814, Firefox parent PID 13981, hung content tab PID 14819).
const recordedMacosPs = [
  "  PID  PPID STAT  %CPU      TIME    RSS ELAPSED WCHAN  COMMAND",
  "    1     0 Ss     0.1   0:16.04  17520   12:26 -      /sbin/launchd",
  " 2024  2022 U<     0.0   0:07.65 164096   10:39 -      node /Users/runner/work/strider/strider/node_modules/.bin/../.pnpm/vitest@5.0.5_@types+node@26.6.5_vite@8.3.4_@types+node@26.6.5_jiti@2.7.0_yaml@2.9.1_/node_modules/vitest/vitest.mjs --run --config vitest.integration.macos.config.ts --no-file-parallelism",
  " 3814  2024 S<     4.8   0:49.83 242768   08:48 -      /Users/runner/hostedtoolcache/node/24.24.0/arm64/bin/node --experimental-import-meta-resolve --require /Users/runner/work/strider/strider/node_modules/.pnpm/vitest@5.0.5_@types+node@26.6.5_vite@8.3.4_@types+node@26.6.5_jiti@2.7.0_yaml@2.9.1_/node_modules/vitest/suppress-warnings.cjs --conditions node --conditions development /Users/runner/work/strider/strider/node_modules/.pnpm/vitest@5.0.5_@types+node@26.6.5_vite@8.3.4_@types+node@26.6.5_jiti@2.7.0_yaml@2.9.1_/node_modules/vitest/dist/workers/forks.js",
  "13981  3814 R<s    6.6   0:25.61 840000   01:38 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/firefox --headless --remote-debugging-port=0 --no-remote --profile /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0",
  "13983     1 S<     0.0   0:00.01   2144   01:38 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/crashhelper 13981 gecko-crash-server-pipe.13981 /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/TemporaryItems/ org.mozilla.crashhelper.3797411807954170707 20261007201254",
  "13984 13981 S<     0.0   0:00.17  42176   01:37 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -parentBuildID 20261007201254 -prefsHandle 0:27282 -prefMapHandle 1:298767 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -ipcHandle 0 -initialChannelId {75ccd07e-947c-4c4c-ae32-28206cb931c5} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 2 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.1929205500 1 socket",
  "13987 13981 S<     0.0   0:00.76 203936   01:37 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:28359 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {6627ee0a-d82e-4a9c-9235-883eb4967f0d} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.399779156 2 tab",
  "13988 13981 S<     0.0   0:00.14  44496   01:37 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -parentBuildID 20261007201254 -prefsHandle 0:28404 -prefMapHandle 1:298767 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -ipcHandle 0 -initialChannelId {5f77af07-a89c-419a-a026-35a05e26fa3b} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 2 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.1972438673 3 rdd",
  "13989 13981 S<     0.0   0:00.33 183760   01:36 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:27663 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {218c93dc-7f69-4943-9326-0b1c1fb02c1d} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.798197731 4 tab",
  "13992 13981 Z<     0.0   0:00.00      0   01:35 -      <defunct>",
  "14008 13981 S<     0.0   0:00.24 187600   01:33 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:49061 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {799419e9-2f38-427e-bb78-be102ec8d723} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.673177113 16 tab",
  "14009 13981 S<     1.0   0:00.37 186976   01:33 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:49061 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {be9868b2-aa92-44ee-91b3-d7bcf619fc48} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.920903742 17 tab",
  "14819 13981 S<     0.2   0:00.32 195936   01:09 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:49460 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {d37cb3cb-4c77-4599-86f4-1cfdcb7553b7} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.245039842 184 tab",
  "14822 13981 S<     0.0   0:00.10 173424   01:09 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:49460 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {e81e98ac-b452-4bee-ba5a-d27c77a10e0f} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.1646607912 187 tab",
  "15929 13981 S<     0.0   0:00.13 173504   00:31 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:53841 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {edf70606-98f5-42cb-8c8f-caa6fdaaf640} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.985108486 188 tab",
  "15930 13981 S<     0.0   0:00.13 173568   00:31 -      /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container -isForBrowser -prefsHandle 0:53841 -prefMapHandle 1:298767 -jsInitHandle 2:162336 -sbStartup -sbAppPath /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app -sbLevel 3 -parentBuildID 20261007201254 -ipcHandle 0 -initialChannelId {1cc12d65-b7ae-42ff-a864-6010f9a9eaf6} -parentPid 13981 -crashHelperPid 13983 -crashHelperSend 3 -crashHelperRecv 0 -crashReporter gecko-crash-server-pipe.13981 -greomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/omni.ja -appomni /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser/omni.ja -appDir /var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-macos-i7DRwL/Firefox.app/Contents/Resources/browser -profile /private/var/folders/q5/xlpmsm3s0x30clpb_kxky0lr0000gn/T/strider-firefox-q9eho0 org.mozilla.machname.611625401 189 tab",
  "16838  3814 R<     0.0   0:00.01   1664   00:00 -      (uptime)",
  "16839  3814 R<     0.0   0:00.01   2016   00:00 -      /bin/ps -axo pid,ppid,stat,%cpu,time,rss,etime,wchan,command"
].join("\n")

const saved = { ...FirefoxScriptStallProbe.settings }
const directories: Array<string> = []

const tempDirectory = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strider-firefox-script-stall-"))
  directories.push(dir)
  return dir
}

const okCommand = (command: string, args: ReadonlyArray<string>, output: string): FirefoxScriptStallProbe.Command => ({
  command: [command, ...args].join(" "),
  ok: true,
  milliseconds: 1,
  output
})

afterEach(() => {
  Object.assign(FirefoxScriptStallProbe.settings, {
    enabled: saved.enabled,
    thresholdMs: saved.thresholdMs,
    intervalMs: saved.intervalMs,
    last: undefined,
    captures: 0,
    busy: false,
    directory: saved.directory,
    rootPid: saved.rootPid,
    run: saved.run,
    onCapture: saved.onCapture
  })
  stallProbe.spawning = false
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("selectFirefoxTargets", () => {
  it("selects parent 13981 and top-RSS tab children including 14819 from recorded macOS ps rows", () => {
    const selection = FirefoxScriptStallProbe.selectFirefoxTargets(recordedMacosPs, 3814, 8)
    expect(selection.parents.map((p) => p.pid)).toEqual([13981])
    expect(selection.tabs.map((t) => t.pid)).toEqual([13987, 14819, 14008, 14009, 13989, 15930, 15929, 14822])
    expect(selection.selected.map((p) => [p.pid, p.role])).toEqual([
      [13981, "parent"],
      [13987, "tab"],
      [14819, "tab"],
      [14008, "tab"],
      [14009, "tab"],
      [13989, "tab"],
      [15930, "tab"],
      [15929, "tab"]
    ])
    expect(selection.omittedParents).toBe(0)
    expect(selection.omittedTabs).toBe(1)

    // Excludes crashhelper, socket, rdd, zombie <defunct>, rootPid, and probe helper commands.
    const selectedPids = new Set(selection.selected.map((p) => p.pid))
    for (const excluded of [3814, 13983, 13984, 13988, 13992, 16838, 16839]) {
      expect(selectedPids.has(excluded)).toBe(false)
    }

    const capped = FirefoxScriptStallProbe.selectFirefoxTargets(recordedMacosPs, 3814, 4)
    expect(capped.selected.map((p) => p.pid)).toEqual([13981, 13987, 14819, 14008])
    expect(capped.omittedParents).toBe(0)
    expect(capped.omittedTabs).toBe(5)

    const parentOnly = FirefoxScriptStallProbe.selectFirefoxTargets(recordedMacosPs, 3814, 1)
    expect(parentOnly.selected.map((p) => p.pid)).toEqual([13981])
    expect(parentOnly.omittedParents).toBe(0)
    expect(parentOnly.omittedTabs).toBe(8)

    const zero = FirefoxScriptStallProbe.selectFirefoxTargets(recordedMacosPs, 3814, 0)
    expect(zero.selected).toEqual([])
    expect(zero.omittedParents).toBe(1)
    expect(zero.omittedTabs).toBe(8)
  })

  it("handles spaces in executable paths, tie-breaks equal RSS by PID descending, and excludes wrappers/zombies/unrelated trees", () => {
    const ps = [
      "  PID  PPID STAT  %CPU      TIME    RSS ELAPSED WCHAN  COMMAND",
      "  100     1 S      0.0   0:01.00  50000   01:00 -      /Applications/My Apps/Firefox.app/Contents/MacOS/firefox --headless",
      "  200     1 S      0.0   0:01.00  50000   01:00 -      /Applications/Unrelated/Firefox.app/Contents/MacOS/firefox --headless",
      "  201   200 S      0.0   0:00.10 999999   01:00 -      /Applications/Unrelated/Firefox.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container 1 tab",
      "  101   100 S      0.0   0:00.01   1000   01:00 -      /bin/sh -c \"/Applications/My Apps/Firefox.app/Contents/MacOS/firefox --headless\"",
      "  102   100 S      0.0   0:00.01   1000   01:00 -      node /Applications/My Apps/Firefox.app/Contents/MacOS/firefox --headless",
      "  110   101 S      0.0   0:02.00 500000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/firefox --headless --remote-debugging-port=0",
      "  111   110 S      0.0   0:00.05   2000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/crashhelper 110 pipe",
      "  112   110 S      0.0   0:00.10 150000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container 1 tab",
      "  113   110 S      0.0   0:00.10 150000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container 2 tab",
      "  114   110 Z      0.0   0:00.00 900000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container 3 tab",
      "  115   110 S      0.0   0:00.00 900000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container <defunct> 4 tab",
      "  120   100 S      0.0   0:02.00 600000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/firefox-bin --headless",
      "  121   120 S      0.0   0:00.10 200000   01:00 -      /Applications/My Apps/Firefox 158.app/Contents/MacOS/plugin-container.app/Contents/MacOS/plugin-container 5 tab"
    ].join("\n")

    // rootPid 100 itself is excluded even though its command is firefox; wrappers 101/102, crashhelper 111, zombie 114,
    // defunct 115, and unrelated tree 200/201 are excluded.
    const all = FirefoxScriptStallProbe.selectFirefoxTargets(ps, 100, 8)
    expect(all.parents.map((p) => p.pid)).toEqual([120, 110])
    expect(all.tabs.map((t) => t.pid)).toEqual([121, 113, 112])
    expect(all.selected.map((p) => [p.pid, p.role])).toEqual([
      [120, "parent"],
      [110, "parent"],
      [121, "tab"],
      [113, "tab"],
      [112, "tab"]
    ])

    // Parents come before tabs when capped below parent count.
    const capped = FirefoxScriptStallProbe.selectFirefoxTargets(ps, 100, 1)
    expect(capped.selected.map((p) => [p.pid, p.role])).toEqual([[120, "parent"]])
    expect(capped.omittedParents).toBe(1)
    expect(capped.omittedTabs).toBe(3)
  })
})

describe("tracePlugin instrumentation of bidiAdapter/evaluation.ts", () => {
  const evaluationUrl = new URL("../src/internal/bidiAdapter/evaluation.ts", import.meta.url)

  it("preserves exact line count and imports the probe only for bidiAdapter/evaluation.ts", () => {
    const source = fs.readFileSync(evaluationUrl, "utf8")
    const output = instrument(source, evaluationUrl.pathname)!
    expect(output.code).toContain("__firefoxScriptStallWatch")
    expect(output.code.split("\n").length).toBe(source.split("\n").length)
    expect(source).not.toContain("__firefoxScriptStallWatch")
    expect(() => instrument("changed", "/src/internal/bidiAdapter/evaluation.ts")).toThrow("no longer matches")

    for (
      const other of [
        "../src/internal/runtime.ts",
        "../src/internal/bidiAdapter/input.ts",
        "../src/protocol/Transport.ts"
      ]
    ) {
      const url = new URL(other, import.meta.url)
      const transformed = instrument(fs.readFileSync(url, "utf8"), url.pathname)!
      expect(transformed.code).not.toContain("firefoxScriptStallProbe.ts")
      expect(transformed.code).not.toContain("__firefoxScriptStallWatch")
    }
  })

  it("arms lazily via Effect.suspend and disarms via Effect.onExit on both Script.evaluate and Script.callFunction", async () => {
    const source = fs.readFileSync(evaluationUrl, "utf8")
    const output = instrument(source, evaluationUrl.pathname)!.code

    const realmStart = output.indexOf("export const realm =")
    const settleComment = output.indexOf("/**\n * Settles what an awaited call returned", realmStart)
    const realmCode = stripTypeScriptTypes(output.slice(realmStart, settleComment).replace(/^export /, ""))

    const evalStart = output.indexOf("export const evaluate =")
    const stackLimitComment = output.indexOf("/** The most frames Firefox keeps", evalStart)
    const evalCode = stripTypeScriptTypes(output.slice(evalStart, stackLimitComment).replace(/^export /, ""))

    const events: Array<{ call: any; stopped: boolean; traceCalled: boolean }> = []
    let connectionCalls = 0
    const watchStub = (call: any, getTrace: () => (kind: string, payload: unknown) => void) => {
      const entry = { call, stopped: false, traceCalled: false }
      events.push(entry)
      return () => {
        entry.stopped = true
        // Keep a reference to confirm getTrace was passed as a function without invoking it on fast calls.
        expect(typeof getTrace).toBe("function")
      }
    }

    const compiledRealm = new Function(
      "Effect",
      "Option",
      "Script",
      "Kit",
      "L1Target",
      "WorldNames",
      "documentOf",
      "__failureConnection",
      "__firefoxScriptStallWatch",
      `${realmCode}\nreturn realm`
    )(
      Effect,
      Option,
      { evaluate: (params: any) => ({ method: "script.evaluate", params }) },
      {
        protocol: <A, E>(eff: Effect.Effect<A, E>) => eff,
        gone: (_target: unknown, reason: unknown) => reason
      },
      {
        DocumentReplaced: class DocumentReplaced {
          readonly _tag = "DocumentReplaced"
        }
      },
      { wire: (_worlds: unknown, name: string) => `wired:${name}` },
      (s: any, id: string) => Effect.succeed(s.documents.get(id)),
      () => {
        connectionCalls++
        return () => {}
      },
      watchStub
    )

    // 1. Script.evaluate success
    const createdRealm = { id: "realm-id-1", ended: false, world: { _tag: "Isolated", name: "app" } }
    const doc = { navigable: { bidi: "ctx-1" }, realms: new Set<any>() }
    const state = {
      worlds: {},
      documents: new Map([["doc-1", doc]]),
      realms: new Map<string, any>(),
      root: () => ({ drainObserved: Effect.void }),
      send: () =>
        Effect.sync(() => {
          doc.realms.add(createdRealm)
          state.realms.set("bidi-realm-1", createdRealm)
          return { realm: "bidi-realm-1" }
        })
    }
    const evalEffect = compiledRealm(state, "doc-1", { _tag: "Isolated", name: "app" })
    expect(events).toHaveLength(0) // Effect.suspend: not armed until run
    expect(await Effect.runPromise(evalEffect)).toBe("realm-id-1")
    expect(events).toHaveLength(1)
    expect(events[0]!.call).toEqual({
      method: "script.evaluate",
      document: "doc-1",
      context: "ctx-1",
      sandbox: "wired:app",
      awaitPromise: false,
      expression: "0"
    })
    expect(events[0]!.stopped).toBe(true)
    expect(connectionCalls).toBe(0)

    // 2. Script.evaluate interruption
    const hanging = Deferred.makeUnsafe<never>()
    const interruptedState = {
      ...state,
      documents: new Map([["doc-1", { navigable: { bidi: "ctx-1" }, realms: new Set() }]]),
      send: () => Deferred.await(hanging)
    }
    const evalFiber = Effect.runFork(compiledRealm(interruptedState, "doc-1", { _tag: "Isolated", name: "app" }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(events).toHaveLength(2)
    expect(events[1]!.stopped).toBe(false)
    await Effect.runPromise(Fiber.interrupt(evalFiber))
    expect(events[1]!.stopped).toBe(true)

    // 3. Script.callFunction success, protocol error, and realm-ended race interruption
    const compiledEvaluate = new Function(
      "Effect",
      "Option",
      "Script",
      "Adapter",
      "Kit",
      "L1Target",
      "Operation",
      "realmOf",
      "localValue",
      "sendInRealm",
      "currentRegained",
      "closingOf",
      "isNullRealmLookup",
      "displaceRealm",
      "removeRealm",
      "toRemote",
      "ownFrames",
      "valueDepth",
      "settle",
      "refusedException",
      "__failureConnection",
      "__firefoxScriptStallWatch",
      `${evalCode}\nreturn evaluate`
    )(
      Effect,
      Option,
      {
        callFunction: (params: any) => ({ method: "script.callFunction", params }),
        disown: (params: any) => ({ method: "script.disown", params })
      },
      { unsent: (err: unknown) => err },
      {
        argument: () => Effect.succeed({ type: "undefined" }),
        gone: (_target: unknown, reason: unknown) => reason,
        protocolError: (error: unknown) => error,
        realmFailure: () => (error: unknown) => error,
        realmGone: () => new Error("realm gone"),
        v8Stack: (text: string) => text
      },
      {
        RealmDestroyed: class RealmDestroyed {
          readonly _tag = "RealmDestroyed"
        }
      },
      { detached: <A, E>(eff: Effect.Effect<A, E>) => eff },
      (_state: any, _id: any) => Effect.succeed(_state.realm),
      (v: any) => v,
      (s: any, _realm: any, cmd: any) => s.sendInRealm(cmd),
      (r: any) => r,
      () => () => undefined,
      () => false,
      () => false,
      () => {},
      (_state: any, value: any) => value,
      () => [],
      64,
      "() => {}",
      () => Option.none(),
      () => {
        connectionCalls++
        return () => {}
      },
      watchStub
    )

    const makeCallState = (
      sendInRealm: () => Effect.Effect<any, any>,
      waitFor: () => Effect.Effect<any> = () => Effect.never
    ) => ({
      realm: {
        id: "realm-id-2",
        bidi: "bidi-realm-2",
        ended: false,
        navigable: { bidi: "ctx-2" },
        world: { _tag: "Isolated", name: "isolated-world" }
      },
      handles: new Map(),
      ids: {},
      regainedIds: new Map(),
      root: () => ({ drainObserved: Effect.void }),
      buffer: { start: () => {}, waitFor, run: (f: () => void) => Effect.sync(f) },
      sendInRealm
    })

    const callSpec = {
      functionDeclaration: "() => 42",
      arguments: [],
      awaitPromise: false,
      result: "value",
      userActivation: false
    }

    // Success
    const callOk = await Effect.runPromise(
      compiledEvaluate(
        makeCallState(() =>
          Effect.succeed({ type: "success", realm: "bidi-realm-2", result: { type: "number", value: 42 } })
        ),
        "realm-id-2",
        callSpec
      )
    )
    expect(callOk).toEqual({ _tag: "Value", value: { type: "number", value: 42 } })
    expect(events).toHaveLength(3)
    expect(events[2]!.call).toEqual({
      method: "script.callFunction",
      realm: "bidi-realm-2",
      context: "ctx-2",
      sandbox: "isolated-world",
      awaitPromise: false,
      functionDeclaration: "() => 42"
    })
    expect(events[2]!.stopped).toBe(true)

    // Protocol error
    const errExit = await Effect.runPromise(
      Effect.flip(
        compiledEvaluate(
          makeCallState(() => Effect.fail({ reason: { _tag: "NoReply" } })),
          "realm-id-2",
          callSpec
        )
      )
    )
    expect(errExit).toEqual({ reason: { _tag: "NoReply" } })
    expect(events).toHaveLength(4)
    expect(events[3]!.stopped).toBe(true)

    // RealmEnded wins Effect.raceFirst -> interrupts sendInRealm -> Effect.onExit disarms watch
    const realmEndGate = Deferred.makeUnsafe<true>()
    const raceFiber = Effect.runFork(
      Effect.flip(
        compiledEvaluate(
          makeCallState(
            () => Effect.never,
            () => Deferred.await(realmEndGate)
          ),
          "realm-id-2",
          callSpec
        )
      )
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(events).toHaveLength(5)
    expect(events[4]!.stopped).toBe(false)
    Deferred.doneUnsafe(realmEndGate, Effect.succeed(true))
    await Effect.runPromise(Fiber.join(raceFiber))
    expect(events[4]!.stopped).toBe(true)
    expect(connectionCalls).toBe(0)
  })
})

describe("firefoxScriptStallProbe watchdog", () => {
  it("does nothing when disabled or disarmed before thresholdMs, allocating zero traces", async () => {
    let traceFactoryCalls = 0
    let runCalls = 0
    Object.assign(FirefoxScriptStallProbe.settings, {
      enabled: false,
      thresholdMs: 10,
      intervalMs: 0,
      directory: tempDirectory(),
      run: async (command: string, args: ReadonlyArray<string>) => {
        runCalls++
        return okCommand(command, args, "")
      }
    })
    const stopDisabled = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => {
      traceFactoryCalls++
      return () => {}
    })
    await new Promise((resolve) => setTimeout(resolve, 35))
    stopDisabled()
    expect(traceFactoryCalls).toBe(0)
    expect(runCalls).toBe(0)

    FirefoxScriptStallProbe.settings.enabled = true
    FirefoxScriptStallProbe.settings.thresholdMs = 60
    const stopFast = FirefoxScriptStallProbe.watch({ method: "script.callFunction" }, () => {
      traceFactoryCalls++
      return () => {}
    })
    stopFast()
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(traceFactoryCalls).toBe(0)
    expect(runCalls).toBe(0)
  })

  it("captures targets in parallel, toggles stallProbe.spawning, clears busy before onCapture, and bounds trace heads", async () => {
    const dir = tempDirectory()
    const traceEvents: Array<{ kind: string; payload: any }> = []
    let traceFactoryCalls = 0
    const spawningSeen: Array<{ command: string; spawning: boolean }> = []
    const timeoutsSeen: Array<{ command: string; timeout: number }> = []
    let busyInOnCapture: boolean | undefined

    const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      Object.assign(FirefoxScriptStallProbe.settings, {
        enabled: true,
        thresholdMs: 20,
        intervalMs: 60_000,
        rootPid: 3814,
        directory: dir,
        run: async (command: string, args: ReadonlyArray<string>, timeout: number) => {
          spawningSeen.push({ command, spawning: stallProbe.spawning })
          timeoutsSeen.push({ command, timeout })
          if (command === "/bin/ps") return okCommand(command, args, recordedMacosPs)
          if (command === "/usr/bin/uptime") return okCommand(command, args, "U".repeat(5_000))
          if (command === "/usr/bin/vm_stat") return okCommand(command, args, "V".repeat(5_000))
          if (command === "/usr/bin/sample") {
            return okCommand(command, args, `Call graph for ${args[0]}:\n${"S".repeat(8_000)}`)
          }
          return okCommand(command, args, "")
        },
        onCapture: (result: FirefoxScriptStallProbe.Capture) => {
          busyInOnCapture = FirefoxScriptStallProbe.settings.busy
          resolve(result)
        }
      })
    })

    const longDecl = `() => { /* ${"x".repeat(250)} */ }`
    const stop = FirefoxScriptStallProbe.watch(
      {
        method: "script.callFunction",
        realm: "realm-1",
        context: "ctx-1",
        sandbox: "world-1",
        awaitPromise: true,
        functionDeclaration: longDecl
      },
      () => {
        traceFactoryCalls++
        return (kind, payload) => traceEvents.push({ kind, payload })
      }
    )

    const result = await captured
    stop()

    expect(traceFactoryCalls).toBe(1)
    expect(busyInOnCapture).toBe(false)
    expect(FirefoxScriptStallProbe.settings.busy).toBe(false)
    expect(stallProbe.spawning).toBe(false)
    expect(spawningSeen.length).toBe(3 + 8)
    expect(spawningSeen.every((entry) => entry.spawning)).toBe(true)

    expect(timeoutsSeen.filter((t) => t.command !== "/usr/bin/sample").every((t) => t.timeout === 5_000)).toBe(true)
    expect(timeoutsSeen.filter((t) => t.command === "/usr/bin/sample").every((t) => t.timeout === 10_000)).toBe(true)

    expect(result.call.functionDeclaration).toHaveLength(FirefoxScriptStallProbe.limits.callPreviewChars)
    expect(result.call.functionDeclarationLength).toBe(longDecl.length)
    expect(result.parents).toEqual([13981])
    expect(result.samples.map((s) => s.pid)).toEqual([13981, 13987, 14819, 14008, 14009, 13989, 15930, 15929])
    expect(result.omittedTabs).toBe(1)
    expect(result.artifact).toMatch(/^firefox-script-stall-\d+-1\.json$/)

    const written = JSON.parse(fs.readFileSync(path.join(dir, result.artifact!), "utf8"))
    expect(written.artifact).toBe(result.artifact)
    expect(written.uptime.output).toHaveLength(5_000)
    expect(written.samples[0].output.length).toBeGreaterThan(8_000)

    expect(traceEvents.map((e) => e.kind)).toEqual(["firefox-script-stall-start", "firefox-script-stall"])
    const tracePayload = traceEvents[1]!.payload
    expect(tracePayload.processes.output.length).toBeLessThanOrEqual(FirefoxScriptStallProbe.limits.traceOutputBytes)
    expect(tracePayload.uptime.output.length).toBe(FirefoxScriptStallProbe.limits.traceOutputBytes)
    expect(tracePayload.vmStat.output.length).toBe(FirefoxScriptStallProbe.limits.traceOutputBytes)
    expect(tracePayload.samples[0].output.length).toBe(FirefoxScriptStallProbe.limits.traceSampleBytes)
    expect(tracePayload.samples[0].retainedInTrace).toBe(FirefoxScriptStallProbe.limits.traceSampleBytes)
  })

  it("selects live Firefox targets beyond the retained head of a process listing", async () => {
    const dir = tempDirectory()
    const unrelated = Array.from(
      { length: 1800 },
      (_, i) => `${20000 + i} 1 S 0.0 0:00.01 4000 01:00 - /Applications/Background Service/Contents/MacOS/helper`
    )
    const listing = [...unrelated, recordedMacosPs].join("\n")
    expect(Buffer.byteLength(listing)).toBeGreaterThan(FirefoxScriptStallProbe.limits.outputBytes)

    const commands = mock.method(childProcess, "execFile", (
      command: string,
      _args: ReadonlyArray<string>,
      _options: unknown,
      done: (error: Error | null, stdout: string, stderr: string) => void
    ) => done(null, command === "/bin/ps" ? listing : "ok", ""))
    syncBuiltinESMExports()
    let result: FirefoxScriptStallProbe.Capture
    try {
      const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
        Object.assign(FirefoxScriptStallProbe.settings, {
          enabled: true,
          thresholdMs: 1,
          rootPid: 3814,
          directory: dir,
          onCapture: resolve
        })
      })
      const stop = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
      result = await captured
      stop()
    } finally {
      commands.mock.restore()
      syncBuiltinESMExports()
    }
    expect(result.processes.output).toContain("Background Service")
    expect(result.samples.map((sample) => sample.pid)).toContain(14819)
    const written = JSON.parse(fs.readFileSync(path.join(dir, result.artifact!), "utf8"))
    expect(Buffer.byteLength(written.processes.output)).toBeLessThanOrEqual(FirefoxScriptStallProbe.limits.outputBytes)
  })

  it("bounds trace heads in UTF-8 bytes for non-ASCII command and sample output", async () => {
    const dir = tempDirectory()
    const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      Object.assign(FirefoxScriptStallProbe.settings, {
        enabled: true,
        thresholdMs: 1,
        rootPid: 3814,
        directory: dir,
        run: async (command: string, args: ReadonlyArray<string>) =>
          okCommand(command, args, command === "/bin/ps" ? recordedMacosPs : "界".repeat(5_000)),
        onCapture: resolve
      })
    })
    const stop = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    const trace = FirefoxScriptStallProbe.summary(await captured)
    stop()
    expect.soft(Buffer.byteLength(trace.uptime.output)).toBeLessThanOrEqual(
      FirefoxScriptStallProbe.limits.traceOutputBytes
    )
    expect(Buffer.byteLength(trace.samples[0]!.output)).toBeLessThanOrEqual(
      FirefoxScriptStallProbe.limits.traceSampleBytes
    )
  })

  it("enforces the artifact byte limit when the sandbox name exceeds the file budget", async () => {
    const dir = tempDirectory()
    const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      Object.assign(FirefoxScriptStallProbe.settings, {
        enabled: true,
        thresholdMs: 1,
        directory: dir,
        run: async (command: string, args: ReadonlyArray<string>) => okCommand(command, args, ""),
        onCapture: resolve
      })
    })
    const stop = FirefoxScriptStallProbe.watch({
      method: "script.evaluate",
      sandbox: "s".repeat(FirefoxScriptStallProbe.limits.artifactBytes)
    }, () => () => {})
    const result = await captured
    stop()
    for (const name of fs.readdirSync(dir)) {
      expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(FirefoxScriptStallProbe.limits.artifactBytes)
    }
    expect(result.artifact ?? result.artifactError).toBeDefined()
  })

  it("enforces intervalMs, busy guard, and artifact file count limit", async () => {
    const dir = tempDirectory()
    const captures: Array<FirefoxScriptStallProbe.Capture> = []
    let releaseFirst: (() => void) | undefined

    Object.assign(FirefoxScriptStallProbe.settings, {
      enabled: true,
      thresholdMs: 15,
      intervalMs: 10_000,
      rootPid: 3814,
      directory: dir,
      run: async (command: string, args: ReadonlyArray<string>) => {
        if (command === "/bin/ps" && releaseFirst === undefined) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        return okCommand(command, args, command === "/bin/ps" ? recordedMacosPs : "ok")
      },
      onCapture: (result: FirefoxScriptStallProbe.Capture) => {
        captures.push(result)
      }
    })

    const stop1 = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(FirefoxScriptStallProbe.settings.busy).toBe(true)

    // Second watch while busy -> suppressed
    const stop2 = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    await new Promise((resolve) => setTimeout(resolve, 35))
    releaseFirst!()
    await new Promise((resolve) => setTimeout(resolve, 35))
    stop1()
    stop2()
    expect(captures).toHaveLength(1)

    // Third watch within intervalMs -> suppressed
    const stop3 = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    await new Promise((resolve) => setTimeout(resolve, 40))
    stop3()
    expect(captures).toHaveLength(1)

    // Fill artifact directory up to the 8-file limit and allow another capture by setting intervalMs = 0
    for (let i = 2; i <= FirefoxScriptStallProbe.limits.artifacts; i++) {
      fs.writeFileSync(path.join(dir, `firefox-script-stall-999-${i}.json`), "{}\n")
    }
    FirefoxScriptStallProbe.settings.intervalMs = 0
    const next = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      FirefoxScriptStallProbe.settings.onCapture = resolve
    })
    const stop4 = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    const limited = await next
    stop4()
    expect(limited.artifact).toBeUndefined()
    expect(limited.artifactError).toContain(`file limit (${FirefoxScriptStallProbe.limits.artifacts}) reached`)
  })

  it("keeps written artifacts strictly within 1 MiB even under heavy UTF-8 and JSON escaping", async () => {
    for (const fill of ["A".repeat(128 * 1024), "\u0001界".repeat(64 * 1024)]) {
      const dir = tempDirectory()
      const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
        Object.assign(FirefoxScriptStallProbe.settings, {
          enabled: true,
          thresholdMs: 10,
          intervalMs: 0,
          last: undefined,
          rootPid: 3814,
          directory: dir,
          run: async (command: string, args: ReadonlyArray<string>) => {
            if (command === "/bin/ps") return okCommand(command, args, recordedMacosPs)
            if (command === "/usr/bin/sample") return okCommand(command, args, fill)
            return okCommand(command, args, "ok")
          },
          onCapture: resolve
        })
      })
      const stop = FirefoxScriptStallProbe.watch({ method: "script.callFunction" }, () => () => {})
      const result = await captured
      stop()
      expect(result.artifact).toBeDefined()
      const file = path.join(dir, result.artifact!)
      const raw = fs.readFileSync(file)
      expect(raw.byteLength).toBeLessThanOrEqual(FirefoxScriptStallProbe.limits.artifactBytes)
      const parsed = JSON.parse(raw.toString("utf8"))
      expect(parsed.samples).toHaveLength(8)
      expect(parsed.samples.every((sample: any) => (sample.truncatedBytes ?? 0) > 0)).toBe(true)
    }
  })

  it("refuses to write an artifact that still exceeds 1 MiB after shrinking outputs", async () => {
    const dir = tempDirectory()
    const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      Object.assign(FirefoxScriptStallProbe.settings, {
        enabled: true,
        thresholdMs: 1,
        intervalMs: 0,
        last: undefined,
        directory: dir,
        run: async (command: string, args: ReadonlyArray<string>) => ({
          command: [command, ...args].join(" "),
          ok: false,
          milliseconds: 1,
          output: "",
          error: command === "/usr/bin/uptime" ? "e".repeat(FirefoxScriptStallProbe.limits.artifactBytes) : "failed"
        }),
        onCapture: resolve
      })
    })
    const stop = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    const result = await captured
    stop()
    expect(result.artifact).toBeUndefined()
    expect(result.artifactError).toContain(`exceeds ${FirefoxScriptStallProbe.limits.artifactBytes} bytes`)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it("keeps discarded stderr out of the artifact and trace when a probe command fails", async () => {
    const dir = tempDirectory()
    const script = path.join(dir, "failure.cjs")
    fs.writeFileSync(
      script,
      [
        "process.stderr.write(\"x\".repeat(3000) + \"AFTER_TRACE_HEAD\")",
        "process.stderr.write(\"y\".repeat(131072) + \"AFTER_ARTIFACT_HEAD\")",
        "process.exitCode = 1"
      ].join("\n")
    )

    const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      Object.assign(FirefoxScriptStallProbe.settings, {
        enabled: true,
        thresholdMs: 1,
        directory: dir,
        run: (command: string, args: ReadonlyArray<string>, timeout: number) =>
          command === "/usr/bin/uptime"
            ? FirefoxScriptStallProbe.defaultRun(process.execPath, [script], timeout)
            : Promise.resolve(okCommand(command, args, "")),
        onCapture: resolve
      })
    })
    const stop = FirefoxScriptStallProbe.watch({ method: "script.evaluate" }, () => () => {})
    const result = await captured
    stop()
    expect(result.uptime.ok).toBe(false)
    expect(result.uptime.output).toContain("AFTER_TRACE_HEAD")
    expect(result.artifact).toBeDefined()
    const written = fs.readFileSync(path.join(dir, result.artifact!), "utf8")
    expect.soft(written.includes("AFTER_ARTIFACT_HEAD")).toBe(false)
    const trace = JSON.stringify(FirefoxScriptStallProbe.summary(result))
    expect(trace.includes("AFTER_TRACE_HEAD")).toBe(false)
  })

  it("isolates failing or throwing commands without aborting the capture", async () => {
    const dir = tempDirectory()
    const traceEvents: Array<{ kind: string; payload: any }> = []
    const captured = new Promise<FirefoxScriptStallProbe.Capture>((resolve) => {
      Object.assign(FirefoxScriptStallProbe.settings, {
        enabled: true,
        thresholdMs: 10,
        intervalMs: 0,
        rootPid: 3814,
        directory: dir,
        run: (command: string, args: ReadonlyArray<string>) => {
          if (command === "/usr/bin/uptime") throw new Error("uptime sync boom")
          if (command === "/usr/bin/vm_stat") return Promise.reject(new Error("vm_stat async boom"))
          if (command === "/bin/ps") return Promise.resolve(okCommand(command, args, recordedMacosPs))
          if (command === "/usr/bin/sample" && args[0] === "14819") {
            return Promise.resolve({
              command: `${command} ${args.join(" ")}`,
              ok: false,
              milliseconds: 5,
              output: "",
              error: "sample exited 1"
            })
          }
          return Promise.resolve(okCommand(command, args, `Call graph for ${args[0]}`))
        },
        onCapture: resolve
      })
    })
    const stop = FirefoxScriptStallProbe.watch(
      { method: "script.evaluate", expression: "0" },
      () => (kind, payload) => traceEvents.push({ kind, payload })
    )
    const result = await captured
    stop()

    expect(result.uptime.ok).toBe(false)
    expect(result.uptime.error).toContain("uptime sync boom")
    expect(result.vmStat.ok).toBe(false)
    expect(result.vmStat.error).toContain("vm_stat async boom")
    expect(result.samples.find((s) => s.pid === 14819)?.ok).toBe(false)
    expect(result.samples.find((s) => s.pid === 13981)?.ok).toBe(true)
    expect(result.artifact).toBeDefined()
    expect(traceEvents.map((e) => e.kind)).toEqual(["firefox-script-stall-start", "firefox-script-stall"])
    expect(FirefoxScriptStallProbe.settings.busy).toBe(false)
  })
})

describe("failureTraceRunner passing retention for firefox-script-stall", () => {
  it("retains firefox-script-stall entries and shared ownership on pass when STRIDER_TRACE_RETAIN_PASSES=1", () => {
    const failures = tempDirectory()
    const run = spawnSync("pnpm", [
      "exec",
      "vitest",
      "--run",
      "--config",
      "packages/browser/test/fixtures/failureTrace/vitest.config.ts",
      "firefoxScriptStall.fixture"
    ], {
      cwd: new URL("../../../", import.meta.url),
      encoding: "utf8",
      env: {
        ...process.env,
        STRIDER_INTEGRATION_FAILURES: failures,
        STRIDER_TRACE_RETAIN_PASSES: "1"
      }
    })
    expect(run.status, run.stdout + run.stderr).toBe(0)
    const testFiles = fs.readdirSync(failures).filter((name) => name.endsWith("-test.ndjson"))
    expect(testFiles).toHaveLength(1)
    const testTrace = path.join(failures, testFiles[0]!)
    const text = fs.readFileSync(testTrace, "utf8")
    expect(text).not.toContain("RAW_TRAFFIC_DROPPED")
    const entries = text.trimEnd().split("\n").map((line) => JSON.parse(line))
    expect(entries.some((entry) => entry.kind === "firefox-script-stall-start")).toBe(true)
    const stallEntries = entries.filter((entry) => entry.kind === "firefox-script-stall")
    expect(stallEntries).toHaveLength(2)
    const sharedEntry = stallEntries.find((entry) => entry.payload.includes("firefox-script-stall-1-2.json"))
    expect(sharedEntry).toBeDefined()
    const sharedOwner = entries.find((entry) =>
      entry.kind === "connection" && entry.connection === sharedEntry.connection
    )
    expect(sharedOwner).toBeDefined()
    expect(sharedOwner.ownershipSource).toMatchObject({
      sharedArtifact: expect.any(String),
      sequence: expect.any(Number)
    })
  }, 30_000)
})
