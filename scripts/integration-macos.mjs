/** Install immutable upstream builds, verify bytes, then run only the macOS integration project. */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("macOS integration requires an Apple Silicon macOS runner")
}
if (process.env.STRIDER_RECORD) throw new Error("macOS traffic recording is disabled: drift fixtures belong to Linux")
const root = fileURLToPath(new URL("../", import.meta.url))
const pins = JSON.parse(
  await readFile(new URL("../packages/browser/test/integration/browsers.macos.json", import.meta.url), "utf8")
)
const videoPins = JSON.parse(await readFile(new URL("./ffmpeg.macos.json", import.meta.url), "utf8"))
const opensslPrefix = spawnSync("brew", ["--prefix", "openssl@3"], { encoding: "utf8" })
if (opensslPrefix.status !== 0) throw new Error("Install the TLS fixture tool with brew install openssl@3")
const openssl = path.join(opensslPrefix.stdout.trim(), "bin/openssl")
const opensslCheck = spawnSync(openssl, ["version"], { encoding: "utf8" })
if (opensslCheck.error || opensslCheck.status !== 0) {
  throw new Error(`Cannot run ${openssl}: install the TLS fixture tool with brew install openssl@3`, {
    cause: opensslCheck.error ?? new Error(opensslCheck.stderr)
  })
}
const directory = await mkdtemp(path.join(tmpdir(), "strider-macos-"))
const run = (command, args, env = process.env) => {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status} (${result.signal})`)
}
try {
  for (const [name, pin] of Object.entries({ ...pins, ...videoPins })) {
    const archive = path.join(
      directory,
      name === "chromium" ? "chrome.zip" : name === "firefox" ? "firefox.dmg" : `${name}.zip`
    )
    run("curl", ["--fail", "--location", "--retry", "3", "--output", archive, pin.url])
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(archive)) hash.update(chunk)
    if (hash.digest("hex") !== pin.sha256) throw new Error(`${name}: download SHA-256 mismatch`)
    console.log(`${name} ${pin.version}: SHA-256 verified`)
  }
  for (const name of ["ffmpeg", "ffprobe"]) {
    run("ditto", ["-x", "-k", path.join(directory, `${name}.zip`), directory])
    run("chmod", ["+x", path.join(directory, name)])
    run(path.join(directory, name), ["-version"])
  }
  run("ditto", ["-x", "-k", path.join(directory, "chrome.zip"), directory])
  const mount = path.join(directory, "firefox-volume")
  run("hdiutil", ["attach", path.join(directory, "firefox.dmg"), "-readonly", "-nobrowse", "-mountpoint", mount])
  try {
    run("ditto", [path.join(mount, "Firefox.app"), path.join(directory, "Firefox.app")])
  } finally {
    run("hdiutil", ["detach", mount])
  }
  const crashDatabase = process.env.STRIDER_MACOS_CRASH_DATABASE
  if (crashDatabase) await mkdir(crashDatabase, { recursive: true })
  // Temporary: time the first starts of two unpacked copies of each browser, then stop before the tests.
  const env = {
    ...process.env,
    ...(crashDatabase ? { BREAKPAD_DUMP_LOCATION: crashDatabase, CHROME_HEADLESS: "1" } : {}),
    TZ: "UTC",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8"
  }
  const page = "data:text/html,<script>document.write('rendered')</script>"
  const browsers = {
    chromium: {
      app: "chrome-mac-arm64",
      executable: "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      args: (profile) => [
        "--headless",
        "--dump-dom",
        "--no-first-run",
        "--use-mock-keychain",
        "--password-store=basic",
        `--user-data-dir=${profile}`,
        page
      ]
    },
    firefox: {
      app: "Firefox.app",
      executable: "Contents/MacOS/firefox",
      args: (profile) => ["--headless", "--no-remote", "--profile", profile, "--screenshot", `${profile}.png`, page]
    }
  }
  const job = process.env.STRIDER_INTEGRATION_JOB
  for (const name of job ? [job] : Object.keys(browsers)) {
    const browser = browsers[name]
    const copy = path.join(directory, `${name}-copy`, browser.app)
    run("ditto", [path.join(directory, browser.app), copy])
    for (const [label, app] of [["original", path.join(directory, browser.app)], ["copy", copy]]) {
      for (const start of [1, 2]) {
        run("uptime", [])
        const profile = await mkdtemp(path.join(directory, "profile-"))
        const started = performance.now()
        const result = spawnSync(path.join(app, browser.executable), browser.args(profile), {
          env,
          encoding: "utf8",
          timeout: 60_000,
          killSignal: "SIGKILL"
        })
        const elapsed = Math.round(performance.now() - started)
        const output = name === "chromium"
          ? `rendered=${result.stdout?.includes("rendered")}`
          : `screenshot=${await readFile(`${profile}.png`).then((png) => png.length, () => "none")}`
        console.log(
          `${name} ${label} start ${start}: ${elapsed} ms, status ${result.status} (${result.signal}), ${output}`
        )
        if (result.status !== 0) console.log(result.error?.message, result.stderr)
      }
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true })
}
