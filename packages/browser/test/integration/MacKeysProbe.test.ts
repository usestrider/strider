/**
 * Temporary probe, not for merging: what macOS Chromium does with a key sent over raw CDP with and without
 * `nativeVirtualKeyCode`. It asserts nothing about either; it prints what happened.
 */
import { it } from "vitest"
import { type ChildProcess, execSync, spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as ChromiumLauncher from "../../src/internal/chromiumLauncher.ts"
import { chromium } from "./browsers.ts"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const PRESSES = 300
const ARM_MILLIS = 4 * 60_000
const SETTLE_MILLIS = 500
const REPEATS = 3

const keys = {
  a: ["a", "KeyA", 65],
  c: ["c", "KeyC", 67],
  v: ["v", "KeyV", 86],
  z: ["z", "KeyZ", 90],
  r: ["r", "KeyR", 82],
  t: ["t", "KeyT", 84],
  w: ["w", "KeyW", 87],
  ArrowLeft: ["ArrowLeft", "ArrowLeft", 37],
  Delete: ["Delete", "Delete", 46],
  Escape: ["Escape", "Escape", 27],
  Meta: ["Meta", "MetaLeft", 91],
  Alt: ["Alt", "AltLeft", 18]
} as const
const modifierBits = { Alt: 1, Meta: 4 } as const

type Mode = "headless" | "headed"
type Target = { readonly targetId: string; readonly type: string; readonly url: string }

const isHelp = (url: string) => /^chrome:\/\/(help|settings\/help)/.test(url)

const launch = async (mode: Mode, seen: Array<{ session: string; key: string }>) => {
  const dir = mkdtempSync(join(tmpdir(), "key-probe-"))
  const args = ChromiumLauncher.argsFor({ headless: mode === "headless", startupWindow: false }, dir, "port")
  const child: ChildProcess = spawn(chromium.executable, [...args], { stdio: ["ignore", "ignore", "pipe"] })
  const endpoint = await new Promise<string>((resolve, reject) => {
    let all = ""
    const timer = setTimeout(() => reject(new Error(`no endpoint: ${all.slice(-2000)}`)), 30_000)
    child.stderr!.on("data", (data) => {
      all = (all + data).slice(-10_000)
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(all)
      if (match) {
        clearTimeout(timer)
        resolve(match[1]!)
      }
    })
  })
  const ws = new WebSocket(endpoint)
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve)
    ws.addEventListener("error", reject)
  })
  let id = 0
  const pending = new Map<number, (message: any) => void>()
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data))
    if (message.id !== undefined) {
      pending.get(message.id)?.(message)
      pending.delete(message.id)
    } else if (message.method === "Runtime.bindingCalled") {
      seen.push({ session: message.sessionId, key: message.params.payload })
    }
  })
  const send = (method: string, params: object = {}, sessionId?: string, millis = 5000): Promise<any> =>
    new Promise((resolve, reject) => {
      const current = ++id
      const timer = setTimeout(() => {
        pending.delete(current)
        reject(new Error(`${method}: no answer in ${millis} ms`))
      }, millis)
      pending.set(current, (message) => {
        clearTimeout(timer)
        if (message.error) reject(new Error(`${method}: ${message.error.message}`))
        else resolve(message.result)
      })
      ws.send(JSON.stringify({ id: current, method, params, sessionId }))
    })
  const close = async () => {
    ws.close()
    child.kill("SIGKILL")
    await sleep(500)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
  return { send, close, args }
}

type Browser = Awaited<ReturnType<typeof launch>>

const targets = async (browser: Browser): Promise<ReadonlyArray<Target>> =>
  (await browser.send("Target.getTargets")).targetInfos.filter((target: Target) => target.type === "page")

const open = async (browser: Browser, url: string) => {
  const { browserContextId } = await browser.send("Target.createBrowserContext")
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId })
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true })
  await browser.send("Runtime.enable", {}, sessionId)
  await browser.send("Page.enable", {}, sessionId)
  await browser.send("Runtime.addBinding", { name: "sawKey" }, sessionId)
  await browser.send("Page.navigate", { url }, sessionId)
  await sleep(400)
  const evaluate = async (expression: string): Promise<any> =>
    (await browser.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
      sessionId
    )).result?.value
  return { browserContextId, targetId, sessionId: sessionId as string, evaluate }
}

type Page = Awaited<ReturnType<typeof open>>

const press = async (
  browser: Browser,
  page: Page,
  native: boolean,
  name: keyof typeof keys,
  modifier?: keyof typeof modifierBits
) => {
  const event = (which: keyof typeof keys, type: string, modifiers: number) => {
    const [key, code, vk] = keys[which]
    return browser.send("Input.dispatchKeyEvent", {
      type,
      key,
      code,
      modifiers,
      autoRepeat: false,
      location: which === "Meta" || which === "Alt" ? 1 : 0,
      windowsVirtualKeyCode: vk,
      ...(native ? { nativeVirtualKeyCode: vk } : {})
    }, page.sessionId)
  }
  const bits = modifier === undefined ? 0 : modifierBits[modifier]
  // Each is attempted whatever the one before did: a key can close the page it was sent to
  const step = (which: keyof typeof keys, type: string, modifiers: number) =>
    event(which, type, modifiers).then(() => "", (error: Error) => `${type} ${which}: ${error.message}; `)
  let errors = ""
  if (modifier !== undefined) errors += await step(modifier, "rawKeyDown", bits)
  errors += await step(name, "rawKeyDown", bits)
  errors += await step(name, "keyUp", bits)
  if (modifier !== undefined) errors += await step(modifier, "keyUp", 0)
  return errors
}

const frontApplication = () => {
  try {
    return execSync("lsappinfo info -only name $(lsappinfo front)", { encoding: "utf8", timeout: 5000 }).trim()
  } catch (error) {
    return `unknown: ${String(error)}`
  }
}

const helpTab = async (mode: Mode, base: string) => {
  const browser = await launch(mode, [])
  const arms = [true, false].map((native) => ({
    native,
    presses: 0,
    millis: 0,
    help: 0,
    other: 0,
    errors: 0,
    focused: 0
  }))
  const hits: Array<string> = []
  try {
    console.log(`[help ${mode}] arguments: ${browser.args.join(" ")}`)
    const page = await open(browser, `${base}/one`)
    await browser.send("Page.bringToFront", {}, page.sessionId)
    await sleep(2000)
    console.log(`[help ${mode}] front application: ${frontApplication()}`)
    // ABBA, so neither arm always follows the other, and Delete and Escape in alternate groups of four
    const started = Date.now()
    for (let i = 0; i < PRESSES * 4; i++) {
      const arm = arms[[0, 1, 1, 0][i % 4]!]!
      if (arms.every((arm) => arm.presses >= PRESSES || arm.millis >= ARM_MILLIS)) break
      if (arm.presses >= PRESSES || arm.millis >= ARM_MILLIS) continue
      const key = Math.floor(i / 4) % 2 === 0 ? "Delete" : "Escape"
      const begun = Date.now()
      try {
        await browser.send("Page.bringToFront", {}, page.sessionId)
        if (await page.evaluate("document.hasFocus()")) arm.focused++
        const before = new Set((await targets(browser)).map((target) => target.targetId))
        const errors = await press(browser, page, arm.native, key)
        if (errors) arm.errors++
        arm.presses++
        const pressed = Date.now()
        await sleep(SETTLE_MILLIS)
        for (const target of await targets(browser)) {
          if (before.has(target.targetId)) continue
          if (isHelp(target.url)) arm.help++
          else arm.other++
          const hit = `[help ${mode}] press ${i} ${key} ${arm.native ? "with" : "without"}: ${target.url || "(no url)"} ${
            Date.now() - pressed
          } ms after, ${Math.round((Date.now() - started) / 1000)} s in`
          hits.push(hit)
          console.log(hit)
          await browser.send("Target.closeTarget", { targetId: target.targetId })
          await sleep(1000)
        }
      } catch (error) {
        arm.errors++
        console.log(`[help ${mode}] press ${i}: ${String(error)}`)
        if (arm.errors > 20) break
      }
      arm.millis += Date.now() - begun
    }
    console.log(`[help ${mode}] front application at the end: ${frontApplication()}`)
  } finally {
    console.log(`\n| mode | arm | presses | help tabs | other new tabs | presses with page focused | errors |`)
    console.log(`| --- | --- | --- | --- | --- | --- | --- |`)
    for (const arm of arms) {
      console.log(
        `| ${mode} | ${arm.native ? "with" : "without"} | ${arm.presses} | ${arm.help} | ${arm.other} | ${arm.focused} | ${arm.errors} |`
      )
    }
    console.log(hits.join("\n"))
    await browser.close()
  }
}

interface Scenario {
  readonly name: string
  readonly run: (
    browser: Browser,
    page: Page,
    native: boolean,
    base: string,
    unique: string
  ) => Promise<{ errors: string; seen: string }>
}

const focusInput = (value: string) => `i.value=${JSON.stringify(value)};i.focus();i.setSelectionRange(99,99)`

const goToTwo = async (page: Page, base: string) => {
  await page.evaluate(`location.href=${JSON.stringify(`${base}/two`)}`)
  await sleep(600)
}

const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "Meta+a in input",
    run: async (browser, page, native) => {
      await page.evaluate(focusInput("abc"))
      const errors = await press(browser, page, native, "a", "Meta")
      await sleep(500)
      return { errors, seen: `selected ${await page.evaluate("i.selectionEnd-i.selectionStart")} of 3` }
    }
  },
  {
    name: "Meta+c, Meta+v",
    run: async (browser, page, native, _, unique) => {
      await page.evaluate(`${focusInput(unique)};i.select()`)
      let errors = await press(browser, page, native, "c", "Meta")
      await sleep(500)
      await page.evaluate(focusInput(""))
      errors += await press(browser, page, native, "v", "Meta")
      await sleep(500)
      const value = await page.evaluate("i.value")
      return {
        errors,
        seen: value === unique ? "copied and pasted" : value === "" ? "nothing pasted" : `pasted "${value}"`
      }
    }
  },
  {
    name: "Meta+z",
    run: async (browser, page, native) => {
      await page.evaluate(focusInput(""))
      await browser.send("Input.insertText", { text: "abc" }, page.sessionId)
      const errors = await press(browser, page, native, "z", "Meta")
      await sleep(500)
      const value = await page.evaluate("i.value")
      return { errors, seen: value === "" ? "undone" : `value "${value}"` }
    }
  },
  {
    name: "Meta+r",
    run: async (browser, page, native) => {
      await page.evaluate("window.marked=true")
      const errors = await press(browser, page, native, "r", "Meta")
      await sleep(1500)
      return { errors, seen: await page.evaluate("window.marked===true") ? "not reloaded" : "reloaded" }
    }
  },
  {
    name: "Meta+t",
    run: async (browser, page, native) => {
      const errors = await press(browser, page, native, "t", "Meta")
      await sleep(1500)
      return { errors, seen: "" }
    }
  },
  {
    name: "Meta+w",
    run: async (browser, page, native) => {
      const errors = await press(browser, page, native, "w", "Meta")
      await sleep(1500)
      const open = (await targets(browser)).some((target) => target.targetId === page.targetId)
      return { errors, seen: open ? "page still open" : "page closed" }
    }
  },
  {
    name: "Meta+ArrowLeft with history",
    run: async (browser, page, native, base) => {
      await goToTwo(page, base)
      const errors = await press(browser, page, native, "ArrowLeft", "Meta")
      await sleep(1500)
      return { errors, seen: `at ${await page.evaluate("location.pathname")}` }
    }
  },
  {
    name: "Alt+ArrowLeft in input",
    run: async (browser, page, native, base) => {
      await goToTwo(page, base)
      await page.evaluate(focusInput("abc def"))
      const errors = await press(browser, page, native, "ArrowLeft", "Alt")
      await sleep(1500)
      return { errors, seen: `at ${await page.evaluate("location.pathname+', caret '+i.selectionStart+' of 7'")}` }
    }
  },
  {
    name: "Escape in element fullscreen",
    run: async (browser, page, native) => {
      const entered = await page.evaluate(
        "document.documentElement.requestFullscreen().then(()=>'entered',e=>String(e))"
      )
      await sleep(2000)
      const before = await page.evaluate("document.fullscreenElement!==null")
      const errors = await press(browser, page, native, "Escape")
      await sleep(2000)
      const after = await page.evaluate("document.fullscreenElement!==null")
      return { errors, seen: `${entered}, fullscreen ${before} -> ${after}` }
    }
  }
]

const shortcuts = async (mode: Mode, base: string) => {
  const rows: Array<string> = []
  const seenKeys: Array<{ session: string; key: string }> = []
  let browser = await launch(mode, seenKeys)
  try {
    let trial = 0
    for (const scenario of scenarios) {
      for (let repeat = 1; repeat <= REPEATS; repeat++) {
        for (const native of [true, false]) {
          const cells = [mode, scenario.name, native ? "with" : "without", String(repeat)]
          try {
            const page = await open(browser, `${base}/one`)
            await browser.send("Page.bringToFront", {}, page.sessionId)
            await sleep(500)
            const focused = await page.evaluate("document.hasFocus()")
            const before = new Set((await targets(browser)).map((target) => target.targetId))
            const result = await scenario.run(browser, page, native, base, `copy-${mode}-${trial++}`)
              .catch((error: Error) => ({ errors: "", seen: `failed: ${error.message}` }))
            const opened = (await targets(browser)).filter((target) => !before.has(target.targetId))
            const got = seenKeys.filter((seen) => seen.session === page.sessionId).map((seen) => seen.key)
            cells.push(
              result.seen,
              opened.map((target) => target.url || "(no url)").join(" "),
              got.join(" "),
              String(focused),
              result.errors
            )
            for (const target of opened) await browser.send("Target.closeTarget", { targetId: target.targetId })
            await browser.send("Target.disposeBrowserContext", { browserContextId: page.browserContextId })
          } catch (error) {
            cells.push(`failed: ${String(error)}`)
            await browser.close()
            browser = await launch(mode, seenKeys)
          }
          const row = `| ${cells.join(" | ")} |`
          rows.push(row)
          console.log(row)
        }
      }
    }
  } finally {
    console.log(`\n| mode | key | arm | run | browser did | new tabs | page got keydown | focused | errors |`)
    console.log(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`)
    console.log(rows.join("\n"))
    await browser.close()
  }
}

it("probes keys with and without nativeVirtualKeyCode on macOS", { timeout: 40 * 60_000 }, async () => {
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(
      `<title>${request.url}</title><body><input id=i><script>` +
        `addEventListener("keydown",e=>sawKey(e.key),true)</script>`
    )
  }).listen(0, "127.0.0.1")
  await new Promise((resolve) => server.once("listening", resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    // The shorter table first, so it's printed even if the job runs out of time
    for (const mode of ["headless", "headed"] as const) {
      await shortcuts(mode, base).catch((error) => console.log(`shortcuts ${mode} failed: ${String(error)}`))
    }
    for (const mode of ["headless", "headed"] as const) {
      await helpTab(mode, base).catch((error) => console.log(`help tab ${mode} failed: ${String(error)}`))
    }
  } finally {
    server.close()
  }
})
