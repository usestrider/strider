/** Probe: what Firefox's storage.* commands say and do about a cross-site frame's cookie partitions. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { layer } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as FirefoxLauncher from "../../src/internal/firefoxLauncher.ts"
import { site } from "./adapter/harness.ts"
import { firefox } from "./browsers.ts"

layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
  (it) => {
    it.effect("probe", () =>
      Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const { transport } = yield* FirefoxLauncher.launch({ executablePath: firefox.executable })
        const pending = new Map<number, Deferred.Deferred<unknown>>()
        yield* Effect.forkScoped(Stream.runForEach(transport.messages, (message) =>
          Effect.sync(() => {
            const wire = JSON.parse(message)
            const waiting = pending.get(wire.id)
            if (waiting !== undefined) Deferred.doneUnsafe(waiting, Effect.succeed(wire))
          })))
        let next = 0
        const send = Effect.fnUntraced(function*(method: string, params: unknown) {
          const id = ++next
          const deferred = Deferred.makeUnsafe<unknown>()
          pending.set(id, deferred)
          yield* transport.send(JSON.stringify({ id, method, params }))
          const reply = yield* Deferred.await(deferred)
          console.log(`>>> ${method} ${JSON.stringify(params)}\n<<< ${JSON.stringify(reply)}`)
          return reply as any
        })
        const started = yield* send("session.new", { capabilities: {} })
        const dir = started.result.capabilities["moz:profile"]
        const fs = yield* Effect.promise(() => import("node:fs"))
        for (const file of ["user.js", "prefs.js"]) {
          try {
            console.log(
              file,
              fs.readFileSync(`${dir}/${file}`, "utf8").split("\n").filter((line: string) =>
                /cookie|partition|firstParty|privacy/i.test(line)
              ).join("\n")
            )
          } catch (e) {
            console.log(file, String(e))
          }
        }
        const { result: { userContext } } = yield* send("browser.createUserContext", {})
        const { result: { context } } = yield* send("browsingContext.create", { type: "tab", userContext })
        const frameHtml =
          `<script>document.cookie = "plain=1; SameSite=None; Secure; path=/"; document.cookie = "chips=1; SameSite=None; Secure; Partitioned; path=/"; document.title = document.cookie</script>`
        const frame = `${crossSite}/fixture?html=${encodeURIComponent(frameHtml)}`
        const top = `${origin}/fixture?html=${
          encodeURIComponent(`<script>document.cookie = "top=1; path=/"</script><iframe src="${frame}"></iframe>`)
        }`
        yield* send("browsingContext.navigate", { context, url: top, wait: "complete" })
        const tree = yield* send("browsingContext.getTree", { root: context })
        const child = tree.result.contexts[0].children[0].context
        const seen = (label: string) =>
          Effect.flatMap(
            send("script.evaluate", {
              expression: "document.cookie",
              target: { context: child },
              awaitPromise: false
            }),
            (reply) => Effect.sync(() => console.log(`FRAME SEES (${label}):`, JSON.stringify(reply.result?.result)))
          )
        yield* seen("after load")
        const profile = (yield* send("session.status", {})) && undefined
        void profile
        const { result: { context: other } } = yield* send("browsingContext.create", { type: "tab", userContext })
        yield* send("browsingContext.navigate", {
          context: other,
          url: `${crossSite}/fixture?html=x`,
          wait: "complete"
        })
        yield* send("script.evaluate", {
          expression: "document.cookie",
          target: { context: other },
          awaitPromise: false
        })
        yield* send("script.evaluate", {
          expression: "document.hasStorageAccess()",
          target: { context: child },
          awaitPromise: true
        })
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext } })
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: origin } })
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: crossSite } })
        yield* send("storage.getCookies", { partition: { type: "context", context: child } })
        yield* send("storage.getCookies", { partition: { type: "context", context } })
        yield* send("storage.getCookies", {
          filter: { name: "chips" },
          partition: { type: "storageKey", userContext, sourceOrigin: origin }
        })
        // Set one by partition, then reload the frame
        yield* send("storage.setCookie", {
          cookie: {
            name: "set",
            value: { type: "string", value: "1" },
            domain: new URL(crossSite).hostname,
            path: "/",
            secure: true,
            sameSite: "none"
          },
          partition: { type: "storageKey", userContext, sourceOrigin: origin }
        })
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext } })
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: origin } })
        yield* seen("after setCookie by sourceOrigin")
        // The same name unpartitioned, in another partition, and an unpartitioned third host
        const cookie = (name: string, value: string, domain: string) => ({
          name,
          value: { type: "string", value },
          domain,
          path: "/",
          secure: true,
          sameSite: "none"
        })
        yield* send("storage.setCookie", {
          cookie: cookie("set", "unpartitioned", "localhost"),
          partition: { type: "storageKey", userContext }
        })
        yield* send("storage.setCookie", {
          cookie: cookie("set", "elsewhere", "localhost"),
          partition: { type: "storageKey", userContext, sourceOrigin: "https://elsewhere.test" }
        })
        yield* send("storage.setCookie", {
          cookie: cookie("third", "1", "example.com"),
          partition: { type: "storageKey", userContext }
        })
        console.log("ALL")
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext } })
        console.log("BY TOP")
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: origin } })
        console.log("BY LOCALHOST")
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: crossSite } })
        console.log("BY ELSEWHERE")
        yield* send("storage.getCookies", {
          partition: { type: "storageKey", userContext, sourceOrigin: "https://elsewhere.test" }
        })
        console.log("BY EXAMPLE")
        yield* send("storage.getCookies", {
          partition: { type: "storageKey", userContext, sourceOrigin: "https://example.com" }
        })
        yield* seen("after the extra sets")
        yield* send("browsingContext.reload", { context: other, wait: "complete" })
        yield* send("script.evaluate", {
          expression: "document.cookie",
          target: { context: other },
          awaitPromise: false
        })
        yield* send("storage.deleteCookies", {
          filter: { name: "plain" },
          partition: { type: "storageKey", userContext, sourceOrigin: origin }
        })
        yield* seen("after deleteCookies plain by sourceOrigin")
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: origin } })
        yield* send("storage.deleteCookies", { partition: { type: "storageKey", userContext } })
        yield* seen("after deleteCookies with userContext alone")
        yield* send("storage.getCookies", { partition: { type: "storageKey", userContext, sourceOrigin: origin } })
        yield* send("storage.deleteCookies", { partition: { type: "storageKey", userContext, sourceOrigin: origin } })
        yield* seen("after deleteCookies by sourceOrigin")
        yield* send("browser.close", {})
      }), 60_000)
  }
)
