// Temporary probe: does Firefox stop answering after screencasts are stopped? Not to be merged.
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "vitest"
import * as Launcher from "../../src/internal/firefoxLauncher.ts"
import { firefox } from "./browsers.ts"

const out = path.resolve(import.meta.dirname, "../../../../.data/integration-failures/stop-hang")
const localGdb = "/nix/store/xy2jdcxiidn2sym1mbzwdr1n1jvhwg59-gdb-17.2/bin/gdb"
const underGdb = fs.existsSync(localGdb) && !process.env["CI"]
const variantMs = 7 * 60_000
const roundsPerBrowser = 10

type Variant = "together" | "sequential" | "single"
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

const bt = `
import gdb, os
def run(c):
    try: gdb.execute(c)
    except Exception as e: print("gdb error:", c, e)
if gdb.selected_inferior().pid:
    parent = gdb.selected_inferior().pid
    print("=== PARENT", parent)
    run("sharedlibrary")
    run("info threads")
    run("thread apply all bt")
    try:
        inf = gdb.selected_inferior()
        threads = {t.num: t for t in inf.threads()}
        threads[min(threads)].switch()
        print("=== OWNER of what the main thread waits on")
        addr = int(gdb.parse_and_eval("(long)$rdi"))
        raw = inf.read_memory(addr, 24).tobytes()
        words = [int.from_bytes(raw[i:i+4], "little") for i in range(0, 24, 4)]
        print("futex", hex(addr), "words (lock,count,owner,nusers,kind,spins)", words)
        for t in inf.threads():
            if t.ptid[1] == words[2]:
                t.switch()
                print("owner is thread", t.num, t.name)
                run("bt")
                break
        else: print("no live thread has the owner's id", words[2])
    except Exception as e: print("owner error:", e)
    ppid = {}
    for p in os.listdir("/proc"):
        if not p.isdigit(): continue
        try: ppid[int(p)] = int(open("/proc/%s/stat" % p).read().rsplit(")", 1)[1].split()[1])
        except Exception: pass
    found = [parent]
    for p in found: found += [c for c, q in ppid.items() if q == p]
    kids = []
    for pid in found[1:]:
        try: kids.append((pid, open("/proc/%d/cmdline" % pid).read().replace("\\0", " ")))
        except Exception: pass
    for pid, cmd in kids:
        print("=== CHILD", pid, cmd[-120:])
        run("add-inferior")
        run("inferior %d" % max(i.num for i in gdb.inferiors()))
        run("attach %d" % pid)
        run("sharedlibrary")
        run("thread apply all bt 25")
        run("detach")
`

const launch = async (log: string) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "probe-profile-"))
  const options: Launcher.Settings = {}
  fs.writeFileSync(path.join(profile, "user.js"), Launcher.userJs(Launcher.prefsFor(options)))
  const args = [...Launcher.argsFor(options, profile)]
  let command = firefox.executable
  let argv = args
  if (underGdb) {
    const script = path.join(profile, "bt.py")
    fs.writeFileSync(script, bt)
    command = localGdb
    argv = [
      "-nx",
      "-batch",
      ...["set pagination off", "set auto-solib-add off", "set print thread-events off", "set debuginfod enabled off"]
        .flatMap((c) => ["-iex", c]),
      ...["handle all nostop noprint pass", "handle SIGINT stop print nopass", "handle SIGTRAP stop print nopass", "run"]
        .flatMap((c) => ["-ex", c]),
      "-x",
      script,
      "--args",
      "/bin/sh",
      firefox.executable,
      ...args
    ]
  }
  const child = spawn(command, argv, { env: { ...process.env, SHELL: "/bin/sh" }, detached: true })
  const stream = fs.createWriteStream(log)
  let text = ""
  const endpoint = await new Promise<string>((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error(`no endpoint: ${text.slice(-2000)}`)), 90_000)
    const read = (data: Buffer) => {
      stream.write(data)
      text = (text + data.toString()).slice(-20_000)
      const found = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(text)
      if (found) {
        clearTimeout(limit)
        resolve(found[1]!)
      }
    }
    child.stdout.on("data", read)
    child.stderr.on("data", read)
    child.on("exit", (code) => reject(new Error(`exited ${code}: ${text.slice(-2000)}`)))
  })
  const exited = new Promise<void>((done) => child.on("close", () => done()))
  const socket = new WebSocket(`${endpoint}/session`)
  await new Promise((done, fail) => {
    socket.onopen = done
    socket.onerror = fail
  })
  let id = 0
  const pending = new Map<number, (message: any) => void>()
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    pending.get(message.id)?.(message)
  }
  const send = (method: string, params: object = {}, ms = 20_000): Promise<any> =>
    new Promise((resolve, reject) => {
      const current = ++id
      const limit = setTimeout(() => reject(new Hang(method)), ms)
      pending.set(current, (message) => {
        clearTimeout(limit)
        pending.delete(current)
        if (message.type === "error") reject(new Error(`${method}: ${message.error} ${message.message}`))
        else resolve(message.result)
      })
      socket.send(JSON.stringify({ id: current, method, params }))
    })
  await send("session.new", { capabilities: {} })

  const kill = () => {
    try {
      process.kill(-child.pid!, "SIGKILL")
    } catch {}
  }
  // The stacks of every thread of the hung browser, appended to the log
  const stacks = async () => {
    const browsers = spawnSync("/bin/sh", ["-c", "for p in /proc/[0-9]*; do echo \"${p#/proc/} $(cat $p/stat)\"; done"])
      .stdout.toString().split("\n")
    const parentOf = (pid: number) => {
      const line = browsers.find((l) => l.startsWith(`${pid} `))
      return line ? Number(line.slice(line.lastIndexOf(")") + 2).split(" ")[1]) : 0
    }
    const firefoxPid = underGdb
      ? browsers.map((l) => Number(l.split(" ")[0])).find((pid) => pid && parentOf(pid) === child.pid)
      : child.pid
    if (underGdb) {
      process.kill(firefoxPid!, "SIGINT")
      await Promise.race([exited, sleep(180_000)])
    } else {
      const script = path.join(profile, "bt.py")
      fs.writeFileSync(script, bt)
      const result = spawnSync("/usr/bin/sudo", [
        "-n",
        process.env["STRIDER_PROBE_GDB"]!,
        "-nx",
        "-batch",
        "-iex",
        "set pagination off",
        "-p",
        String(firefoxPid),
        "-x",
        script
      ], { encoding: "utf8", maxBuffer: 1 << 27, timeout: 300_000 })
      stream.write(result.stdout + result.stderr)
      console.log(`stacks: ${result.status} ${result.stdout.length} chars ${result.stderr.slice(-500)}`)
    }
  }
  return { send, stacks, kill, socket }
}

class Hang extends Error {
  constructor(readonly method: string) {
    super(`no reply to ${method}`)
  }
}

const round = async (browser: Awaited<ReturnType<typeof launch>>, variant: Variant, directory: string) => {
  const { send } = browser
  const { userContext } = await send("browser.createUserContext")
  await send("browser.setDownloadBehavior", {
    downloadBehavior: { type: "allowed", destinationFolder: directory },
    userContexts: [userContext]
  })
  const contexts: Array<string> = []
  for (let i = 0; i < (variant === "single" ? 1 : 3); i++) {
    const { context } = await send("browsingContext.create", { type: "tab", userContext })
    await send("browsingContext.navigate", {
      context,
      url: "data:text/html,<title>p</title><button>Open</button>",
      wait: "complete"
    })
    contexts.push(context)
  }
  const casts: Array<string> = []
  for (const context of contexts) {
    const started = await send("browsingContext.startScreencast", {
      context,
      destinationFolder: directory,
      video: { width: 800, height: 800 }
    })
    casts.push(started.screencast)
  }
  await sleep(500)
  const stop = (screencast: string) => send("browsingContext.stopScreencast", { screencast })
  if (variant === "sequential") { for (const cast of casts) await stop(cast) } else await Promise.all(casts.map(stop))
  await send("browser.setDownloadBehavior", { downloadBehavior: null, userContexts: [userContext] }, 5_000)
  await send("browser.removeUserContext", { userContext })
}

test("screencast stop hang probe", { timeout: 25 * 60_000 }, async () => {
  fs.mkdirSync(out, { recursive: true })
  const report = (line: string) => {
    fs.appendFileSync(path.join(out, "report.log"), `${new Date().toISOString()} ${line}\n`)
    console.log(line)
  }
  const debuggerCheck = underGdb
    ? localGdb
    : spawnSync("/usr/bin/sudo", ["-n", process.env["STRIDER_PROBE_GDB"]!, "--version"], { encoding: "utf8" }).stdout?.split("\n")[0]
  const cpu = /model name\s*:\s*(.*)/.exec(fs.readFileSync("/proc/cpuinfo", "utf8"))?.[1]
  report(`underGdb=${underGdb} debugger=${debuggerCheck} cpu=${cpu} x${os.cpus().length}`)
  for (const variant of ["together"] as const) {
    const end = Date.now() + variantMs
    let rounds = 0
    let browsers = 0
    let hangs = 0
    let errors = 0
    while (Date.now() < end) {
      const log = path.join(out, `${variant}-${++browsers}.log`)
      let browser: Awaited<ReturnType<typeof launch>> | undefined
      let hung = false
      try {
        browser = await launch(log)
        for (let i = 0; i < roundsPerBrowser && Date.now() < end; i++) {
          rounds++
          await round(browser, variant, fs.mkdtempSync(path.join(os.tmpdir(), "probe-video-")))
        }
      } catch (error) {
        if (error instanceof Hang) {
          hung = true
          hangs++
          const status = await browser!.send("session.status", {}, 5_000).then(() => "answers", () => "silent")
          report(`${variant} HANG round ${rounds} browser ${browsers}: ${error.method}; session.status ${status}`)
          await browser!.stacks()
        } else {
          errors++
          report(`${variant} error round ${rounds}: ${String(error)}`)
        }
      }
      browser?.socket.close()
      browser?.kill()
      if (!hung) fs.rmSync(log, { force: true })
      if (hangs >= 2 || errors >= 5) break
    }
    report(`${variant}: ${rounds} rounds, ${browsers} browsers, ${hangs} hangs, ${errors} errors`)
  }
})
