/**
 * A child frame the page itself creates, through every backend's public API. The rule: once the page's own
 * evaluation has awaited an iframe's `load` and returned, the frame tree and the navigation log hold what that load
 * means, without waiting on either: the child is at the iframe's URL, and its navigation is logged once.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  type Browser,
  ConsoleMessage,
  Deadline,
  Dialog,
  Expect,
  type Page,
  PageNavigation,
  Popup
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Protocol from "../../../src/protocol/Protocol.ts"
import { site } from "../adapter/harness.ts"
import { supports } from "./capabilities.ts"
import { leaveFromPage } from "./leaveFromPage.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** Adds an iframe at `url` from the page's main world, and returns once the iframe's `load` has fired there. */
const attachFrame = (page: Page.Page, id: string, url: string) =>
  page.evaluateInMainWorld(async ({ id, url }) => {
    const frame = document.createElement("iframe")
    frame.id = id
    frame.src = url
    document.body.appendChild(frame)
    await new Promise((resolve) => frame.onload = resolve)
  }, { id, url })

/**
 * A page's own count of the trusted clicks on the button filling a document, reported to the top page, and the
 * `srcdoc` of an iframe filling one.
 */
const counting = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
  "<script>onclick=(e)=>{if(e.isTrusted)top.postMessage('click','*')}</script>"
const escaped = (html: string) => html.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")
const filling = (html: string) =>
  `<iframe style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${escaped(html)}"></iframe>`
const listening = "<script>window.clicks=0;onmessage=(e)=>{if(e.data==='click')window.clicks++}</script>"

/**
 * A field whose document lists each key it gets down, `+` marking Shift and `*` a repeat.
 */
const keyLog = "<input><p></p><script>const log=[];onkeydown=(e)=>{if(e.key==='Shift')return;" +
  "log.push(e.key.toLowerCase()+(e.shiftKey?'+':'')+(e.repeat?'*':''));" +
  "document.querySelector('p').textContent=log.join(' ')}</script>"

/** Waits for the top page to hear `clicks` clicks, then long enough that a further one would have arrived. */
const assertClicks = Effect.fnUntraced(function*(page: Page.Page, clicks: number) {
  const heard = yield* page.evaluateInMainWorld(async (clicks) => {
    const state = window as unknown as { clicks: number }
    for (let i = 0; i < 100 && state.clicks < clicks; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 100))
    return state.clicks
  }, clicks)
  assert.strictEqual(heard, clicks)
})

/** Opens `body` on the fixture's origin and returns once it and everything it shows has loaded. */
const show = Effect.fnUntraced(function*(body: string) {
  const { origin } = yield* site
  const page = yield* SharedContext.newPage
  yield* page.goto(fixtureUrl(origin, listening + body), { waitUntil: "load" })
  return page
})

/**
 * A parent page with a counting button under a cross-site iframe, which it removes at the first `event` on the
 * frame's button.
 */
const removedOn = Effect.fnUntraced(function*(event: "mousedown" | "mouseup") {
  const { crossSite, origin } = yield* site
  const inner = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
    `<script>addEventListener('${event}',()=>{parent.postMessage('remove','*')})</script>`
  const page = yield* SharedContext.newPage
  yield* page.goto(
    fixtureUrl(
      origin,
      "<script>window.clicks=0;onmessage=()=>document.querySelector('iframe').remove()</script>" +
        "<button id='under' onclick='window.clicks++' style='position:absolute;left:0;top:0;width:200px;height:100px'>under</button>" +
        "<iframe style='position:absolute;left:0;top:0;width:200px;height:100px;border:0'" +
        ` src="${fixtureUrl(crossSite, inner)}"></iframe>`
    ),
    { waitUntil: "load" }
  )
  return page
})

export const childFrames = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} child frames`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect("a cross-site iframe answers after its page navigates to a 204 and to a download", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* SharedContext.newPage
          const cross = fixtureUrl(crossSite, "<p>cross</p>")
          yield* page.goto(fixtureUrl(origin, `<iframe src="${cross}"></iframe>`), { waitUntil: "load" })
          const child = yield* page.frame(page.locator("iframe")).resolve
          for (const path of ["/204", "/download"]) {
            yield* page.goto(origin + path, { accept: ["download", "noContent"], waitUntil: "load" })
            assert.strictEqual(yield* child.evaluateInMainWorld(() => document.body.textContent), "cross", path)
          }
        }).pipe(Effect.scoped))

      it.effect(
        "does not replay a double-click when the target frame hides pointerdown and mousedown but receives the first click",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const frame = target.contentWindow!
              // The guard still sees the trusted click, which moves the frame away from the second press.
              for (const type of ["pointerdown", "mousedown"]) {
                frame.addEventListener(type, (event) => event.stopImmediatePropagation(), true)
              }
              frame.addEventListener("click", () => {
                target.style.left = "400px"
              }, { once: true })
            })
            yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 1)
          }),
        timeout
      )

      it.effect(
        "retries a double-click when a parent guard stops both clicks but an earlier listener hides the second pointerdown",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const replacement = target.cloneNode() as HTMLIFrameElement
              // After the last check, both presses go to the parent instead.
              target.contentWindow!.addEventListener("mousemove", () => {
                target.style.left = "400px"
              }, { once: true })
              let presses = 0
              window.addEventListener("pointerdown", (event) => {
                if (++presses === 2) event.stopImmediatePropagation()
              }, true)
              window.addEventListener("mouseup", () => {
                if (presses === 2) target.replaceWith(replacement)
              }, true)
            })
            yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 2)
          }),
        timeout
      )

      it.effect(
        "retries a double-click when both presses are stopped and the target sees only the release",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const replacement = target.cloneNode() as HTMLIFrameElement
              // After the last check, both presses go to the parent instead.
              target.contentWindow!.addEventListener("mousemove", () => {
                target.style.left = "400px"
              }, { once: true })
              let presses = 0
              window.addEventListener("pointerdown", () => {
                if (++presses === 2) target.style.left = "0px"
              }, true)
              // The window guard sees pointerup before this listener ends the document.
              target.contentDocument!.addEventListener("pointerup", () => {
                target.replaceWith(replacement)
              }, true)
            })
            yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 2)
          }),
        timeout
      )

      it.effect(
        "retries a double-click when a parent guard stops both clicks but an earlier listener hides both pointerdowns",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const replacement = target.cloneNode() as HTMLIFrameElement
              // After the last check, both presses go to the parent instead.
              target.contentWindow!.addEventListener("mousemove", () => {
                target.style.left = "400px"
              }, { once: true })
              let presses = 0
              window.addEventListener("pointerdown", (event) => {
                presses++
                event.stopImmediatePropagation()
              }, true)
              window.addEventListener("mouseup", () => {
                if (presses === 2) target.replaceWith(replacement)
              }, true)
            })
            yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 2)
          }),
        timeout
      )

      it.effect(
        "retries a click made while another button is held when its press lands in the parent",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
            )
            // A press made while another button is held fires no `pointerdown`
            yield* page.mouse.move({ x: 600, y: 400 })
            const held = yield* page.mouse.hold("right")
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const replacement = target.cloneNode() as HTMLIFrameElement
              // After the last check, the press goes to the parent instead, whose release ends the target's document
              target.contentWindow!.addEventListener("mousemove", () => {
                target.style.left = "400px"
              }, { once: true })
              window.addEventListener("mouseup", () => target.replaceWith(replacement), { capture: true, once: true })
            })
            yield* page.frame(page.locator("#target")).locator("button").click().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 1)
            yield* held.release
          }),
        timeout
      )

      it.effect(
        "does not replay a double-click after the first click replaces its frame and the sibling navigates",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="cover" style="position:absolute;left:0;top:0" srcdoc="cover"></iframe>` +
                `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const sibling = document.querySelector<HTMLIFrameElement>("#cover")!
              target.contentWindow!.addEventListener("click", () => {
                const replacement = target.cloneNode() as HTMLIFrameElement
                replacement.style.left = "400px"
                target.replaceWith(replacement)
              }, { once: true })
              sibling.contentWindow!.addEventListener("pointerdown", () => {
                document.querySelector<HTMLIFrameElement>("#target")!.style.left = "0px"
                sibling.contentWindow!.location.href = "about:blank?next"
              }, true)
            })
            yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 1)
          }),
        timeout
      )

      // Not stock WebKit: its target guard has no way to report what it decided before it is removed, so a removal
      // that the document ends before leaves the gesture to be sent again
      if (name !== "WebKit") {
        it.effect(
          "does not replay a double-click after the first click replaces its frame and the sibling stays",
          () =>
            Effect.gen(function*() {
              const page = yield* show(
                `<iframe id="cover" style="position:absolute;left:0;top:0" srcdoc="cover"></iframe>` +
                  `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
              )
              yield* page.evaluateInMainWorld(() => {
                const target = document.querySelector<HTMLIFrameElement>("#target")!
                const sibling = document.querySelector<HTMLIFrameElement>("#cover")!
                target.contentWindow!.addEventListener("click", () => {
                  const replacement = target.cloneNode() as HTMLIFrameElement
                  replacement.style.left = "400px"
                  target.replaceWith(replacement)
                }, { once: true })
                sibling.contentWindow!.addEventListener("pointerdown", () => {
                  document.querySelector<HTMLIFrameElement>("#target")!.style.left = "0px"
                }, true)
              })
              yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
              yield* assertClicks(page, 1)
            }),
          timeout
        )

        it.effect(
          "does not replay a double-click whose first click starts a navigation still waiting for its response",
          () =>
            Effect.gen(function*() {
              const { hold, origin } = yield* site
              const next = "/fixture?html=next"
              const release = yield* hold(next)
              const page = yield* show(
                `<iframe id="cover" style="position:absolute;left:0;top:0" srcdoc="cover"></iframe>` +
                  `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>`
              )
              yield* page.evaluateInMainWorld((url) => {
                const target = document.querySelector<HTMLIFrameElement>("#target")!
                target.contentWindow!.addEventListener("click", () => {
                  target.style.left = "400px"
                  target.contentWindow!.location.href = url
                }, { once: true })
              }, `${origin}${next}`)
              yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
              yield* assertClicks(page, 1)
              yield* release
            }),
          timeout
        )
      }

      it.effect(
        "does not replay a dblclick when the first click inside the target iframe brings a sibling over it",
        () =>
          Effect.gen(function*() {
            const page = yield* show(
              `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>` +
                "<iframe id=\"cover\" style=\"position:absolute;left:400px;top:0\" srcdoc=\"cover\"></iframe>"
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const sibling = document.querySelector<HTMLIFrameElement>("#cover")!
              target.contentWindow!.addEventListener("click", () => {
                sibling.style.left = "0px"
                setTimeout(() => sibling.style.left = "400px", 200)
              }, { once: true })
            })
            yield* page.locator("#target").dblclick().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 1)
          }),
        timeout
      )

      // Stock WebKit sends the whole gesture again
      if (name !== "WebKit") {
        it.effect(
          "completes a double-click whose first press removes its cross-site iframe",
          () =>
            Effect.gen(function*() {
              const page = yield* removedOn("mousedown")
              yield* page.frame(page.locator("iframe")).locator("button").dblclick().pipe(Deadline.within("3 seconds"))
              assert.strictEqual(yield* page.locator("iframe").count, 0)
              yield* page.locator("#under").click()
              yield* assertClicks(page, 1)
            }),
          timeout
        )

        it.effect(
          "completes three clicks of the mouse whose first release removes the cross-site iframe under it",
          () =>
            Effect.gen(function*() {
              const page = yield* removedOn("mouseup")
              yield* page.mouse.click({ x: 50, y: 50 }, { clickCount: 3 }).pipe(Deadline.within("3 seconds"))
              assert.strictEqual(yield* page.locator("iframe").count, 0)
            }),
          timeout
        )
      }

      if (name !== "WebKit") {
        it.effect(
          "sends the page no mouseup for a timed-out press whose cross-site iframe is then removed",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              // A console message leaves the frame at once, while its handler goes on holding the press unanswered
              const inner = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                "<script>onmousedown=()=>{console.log('pressed');" +
                "const end=performance.now()+1000;while(performance.now()<end){}}</script>"
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  "<script>addEventListener('mouseup',()=>document.title='mouseup')</script>" +
                    `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe>`
                ),
                { waitUntil: "load" }
              )
              const click = yield* page.frame(page.locator("iframe")).locator("button").click().pipe(Effect.forkChild)
              yield* ConsoleMessage.history(page).pipe(
                Effect.repeat({ until: (log) => log.entries.some((message) => message.text === "pressed") })
              )
              // Cut short as a deadline cuts it, but never before the press is sent
              yield* Fiber.interrupt(click)
              const exit = yield* Fiber.await(click)
              assert.isTrue(Exit.hasInterrupts(exit))
              yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.remove())
              yield* page.mouse.move({ x: 350, y: 300 })
              assert.strictEqual(yield* page.title, "")
            }),
          timeout
        )
      }

      // Firefox's input can fail while the frame it goes to navigates, and only Chromium ends a frame's session before
      // the page's own when the whole page closes
      if (name === "Chromium") {
        it.effect(
          "sends a new document no mouse release for a drop that went unanswered",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  "<div draggable='true' style='position:fixed;left:0;top:0;width:80px;height:80px'>source</div>" +
                    "<div style='position:fixed;left:200px;top:0;width:80px;height:80px'>target</div>" +
                    "<script>ondragstart=(e)=>e.dataTransfer.setData('text/plain','x');ondragover=(e)=>e.preventDefault();" +
                    "for(const t of ['mouseup','keydown'])addEventListener(t,()=>document.title+=' '+t);" +
                    "ondrop=(e)=>{e.preventDefault();const end=performance.now()+600;while(performance.now()<end){}}</script>"
                ),
                { waitUntil: "load" }
              )
              yield* page.mouse.move({ x: 30, y: 30 })
              const button = yield* page.mouse.hold("left")
              yield* page.mouse.move({ x: 220, y: 30 })
              yield* button.release.pipe(Protocol.withCommandTimeout("200 millis"))
              yield* page.reload({ waitUntil: "load" })
              yield* page.keyboard.press("x")
              assert.strictEqual(yield* page.title, "keydown")
            })),
          timeout
        )

        it.effect(
          "does not release the removed iframe's button over the page after a modifier times out",
          () =>
            Effect.gen(function*() {
              const page = yield* removedOn("mousedown")
              yield* page.evaluateInMainWorld(() => {
                document.addEventListener("mouseup", () => document.title += "mouse")
                document.addEventListener("keyup", () => {
                  document.title += "key"
                  const end = performance.now() + 900
                  while (performance.now() < end) {}
                }, { once: true })
              })
              const error = yield* page.frame(page.locator("iframe")).locator("button").dblclick({
                modifiers: ["Shift"]
              }).pipe(
                Deadline.within("600 millis"),
                Effect.flip
              )
              assert.isTrue(Deadline.isTimeout(error))
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "key")
              yield* page.mouse.move({ x: 350, y: 300 })
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "key")
            }),
          timeout
        )

        it.effect(
          "never presses both a hovered cross-site iframe's button and its replacement",
          () =>
            Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              // Both buttons can write synchronously to a sibling on their site. A message from the original
              // iframe to the page can be lost when the page removes it.
              const button = (mark: string, hover = "") =>
                fixtureUrl(
                  crossSite,
                  "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                    "<script>const log=top[0];" +
                    `onpointerdown=()=>log.document.body.classList.add('${mark}');${hover}</script>`
                )
              const first = button("first", "onmousemove=()=>parent.postMessage('replace','*')")
              const next = button("next")
              const url = fixtureUrl(
                origin,
                "<script>onmessage=()=>{const f=document.querySelector('#target');const n=f.cloneNode();" +
                  `n.src=${JSON.stringify(next)};f.replaceWith(n)}</script>` +
                  `<iframe id="log" hidden src="${fixtureUrl(crossSite, "<body>log</body>")}"></iframe>` +
                  `<iframe id="target" src="${first}"></iframe>`
              )
              // Race the press against the removal. Either button can receive the gesture, but only one can, and where
              // nothing says which did, the action fails
              for (let i = 0; i < 5; i++) {
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* SharedContext.newPage
                  yield* page.goto(url, { waitUntil: "load" })
                  const exit = yield* page.frame(page.locator("#target")).locator("button").dblclick().pipe(
                    Deadline.within("3 seconds"),
                    Effect.exit
                  )
                  const log = page.frame(page.locator("#log"))
                  const pressed = (yield* log.locator(".first").count) + (yield* log.locator(".next").count)
                  if (Exit.isSuccess(exit)) return assert.strictEqual(pressed, 1)
                  assert.isBelow(pressed, 2)
                  const error = yield* Effect.flip(Effect.suspend(() => exit))
                  assert.include(error.message, "whether the press landed is unknown")
                }))
              }
            }),
          timeout
        )

        it.effect(
          "releases a button held over a cross-site iframe while a dialog is open",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              const page = yield* SharedContext.newPage
              const shown = yield* Deferred.make<void>()
              const decide = yield* Deferred.make<void>()
              yield* page.goto(
                fixtureUrl(
                  origin,
                  "<aside>source</aside>" +
                    `<iframe id="target" src="${fixtureUrl(crossSite, "<p>in</p>")}"></iframe>` +
                    // Over a corner of the iframe, away from the release point, so that Chromium can't tell from what it
                    // has drawn alone which frame is under the point
                    "<b style='position:fixed;left:200px;top:100px;width:50px;height:20px;background:red'>x</b>"
                ),
                { waitUntil: "load" }
              )
              yield* Dialog.handle(page, (dialog) =>
                Deferred.succeed(shown, undefined).pipe(
                  Effect.andThen(Deferred.await(decide)),
                  Effect.andThen(Dialog.dismissAll(dialog))
                ))
              const from = Option.getOrThrow(yield* page.locator("aside").boundingBox)
              const to = Option.getOrThrow(yield* page.locator("#target").boundingBox)
              yield* page.mouse.move({ x: from.x + 5, y: from.y + 5 })
              const button = yield* page.mouse.hold("left")
              yield* page.mouse.move({ x: to.x + 50, y: to.y + 50 })
              // Opened only now: a dialog open during the move would block it
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => alert("hi"))
              })
              yield* Deferred.await(shown)
              // The dialog is decided only after the release, so a release that waits for the page takes its deadline
              const released = performance.now()
              yield* button.release
              assert.isBelow(performance.now() - released, 2000)
              yield* Deferred.succeed(decide, undefined)
            })),
          timeout
        )

        // The iframe has the page replace it from its handler of the event, over a port whose message leaves at once,
        // and then keeps that handler busy, so it goes before Chromium has its acknowledgment of the event
        for (
          const [through, event] of [["dragTo", "pointerup"], ["page.mouse", "pointermove"]] as const
        ) {
          it.effect(
            `goes on past an iframe replaced before it answers the ${event} of a ${through} drag`,
            () =>
              Effect.gen(function*() {
                const { origin, crossSite } = yield* site
                const inner = (script: string) =>
                  fixtureUrl(
                    crossSite,
                    "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                      `<script>${script}</script>`
                  )
                const old = "const c=new MessageChannel();parent.postMessage('port','*',[c.port1]);let done=false;" +
                  `addEventListener('${event}',()=>{if(done)return;done=true;c.port2.postMessage('go');` +
                  "const end=performance.now()+300;while(performance.now()<end);})"
                const page = yield* SharedContext.newPage
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    "<script>onmessage=(m)=>{m.ports[0].onmessage=()=>{const f=document.querySelector('#target');" +
                      `const n=f.cloneNode();n.src=${JSON.stringify(inner(""))};f.replaceWith(n)};` +
                      "document.title='ready'};" +
                      "for(const t of ['mouseup','click'])addEventListener(t,()=>document.title+=' '+t)</script>" +
                      `<aside>source</aside><iframe id="target" src="${inner(old)}"></iframe>`
                  ),
                  { waitUntil: "load" }
                )
                const source = page.locator("aside")
                const target = page.frame(page.locator("#target")).locator("button")
                const drag = through === "dragTo" ? source.dragTo(target) : Effect.scoped(Effect.gen(function*() {
                  const from = Option.getOrThrow(yield* source.boundingBox)
                  const to = Option.getOrThrow(yield* page.locator("#target").boundingBox)
                  yield* page.mouse.move({ x: from.x + 5, y: from.y + 5 })
                  const button = yield* page.mouse.hold("left")
                  yield* page.mouse.move({ x: to.x + 50, y: to.y + 50 })
                  yield* button.release
                }))
                yield* drag.pipe(Deadline.within("5 seconds"))
                yield* source.click()
                // The page got no release or click of the drag's, only the click that follows it
                assert.strictEqual(yield* page.title, "ready mouseup click")
              }),
            timeout
          )
        }

        it.effect(
          "drags from a hovered cross-site iframe that is replaced only where its button was pressed",
          () =>
            Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              // Each press is written to a sibling on the button's site, which outlives the iframe
              const button = (hover: string) =>
                fixtureUrl(
                  crossSite,
                  "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                    "<script>const log=top[0];onpointerdown=()=>log.document.body.append(document.createElement('i'));" +
                    `${hover}</script>`
                )
              const first = button("onmousemove=()=>parent.postMessage('replace','*')")
              const url = fixtureUrl(
                origin,
                "<script>onmessage=()=>{const f=document.querySelector('#target');const n=f.cloneNode();" +
                  `n.src=${JSON.stringify(button(""))};f.replaceWith(n)}</script>` +
                  `<iframe id="log" hidden src="${fixtureUrl(crossSite, "<body>log</body>")}"></iframe>` +
                  `<iframe id="target" src="${first}"></iframe><aside>dest</aside>`
              )
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              // The press races the removal: the drag presses once, or fails where nothing says whether it did
              const exit = yield* page.frame(page.locator("#target")).locator("button").dragTo(page.locator("aside"))
                .pipe(Deadline.within("7 seconds"), Effect.exit)
              const pressed = yield* page.frame(page.locator("#log")).locator("i").count
              if (Exit.isSuccess(exit)) return assert.strictEqual(pressed, 1)
              assert.isBelow(pressed, 2)
              const error = yield* Effect.flip(Effect.suspend(() => exit))
              assert.include(error.message, "whether the press landed is unknown")
            }),
          timeout
        )

        it.effect(
          "releases Shift on the page after a double-click removes its cross-site iframe",
          () =>
            Effect.gen(function*() {
              const page = yield* removedOn("mousedown")
              yield* page.evaluateInMainWorld(() => {
                for (const type of ["keydown", "keyup"] as const) {
                  window.addEventListener(type, (event) => {
                    if (event.key === "Shift") document.title += type
                  })
                }
              })
              yield* page.frame(page.locator("iframe")).locator("button").dblclick({ modifiers: ["Shift"] }).pipe(
                Deadline.within("3 seconds")
              )
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "keydownkeyup")
            }),
          timeout
        )

        it.effect(
          "fails clicks whose first one closes their page from a cross-site iframe",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const inner = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                "<script>onclick=()=>parent.postMessage('close','*')</script>"
              const popup = fixtureUrl(
                origin,
                "<script>onmessage=()=>window.close()</script>" +
                  `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe>`
              )
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<button onclick='window.open(${JSON.stringify(popup.replaceAll("'", "%27"))})'>Open</button>`
                )
              )
              const next = yield* Popup.next(page)
              yield* page.getByText("Open").click()
              const opened = yield* next
              const button = opened.frame(opened.locator("iframe")).locator("button")
              // The page closes while the gesture is under way, however long its close takes: were all of it sent first,
              // as two clicks can be, it would complete
              const error = yield* Effect.flip(button.click({ clickCount: 100 }).pipe(Deadline.within("3 seconds")))
              assert.strictEqual(error._tag, "LocatorError")
              assert.strictEqual((yield* opened.closed)._tag, "PageClosed")
            }),
          timeout
        )
      }

      for (const to of ["cross", "same"] as const) {
        it.effect(`completes a tap whose touchstart navigates the page ${to}-site`, () =>
          Effect.gen(function*() {
            if (!(yield* supports("input.touch"))) return
            const { crossSite, origin } = yield* site
            const next = fixtureUrl(
              to === "cross" ? crossSite : origin,
              "<p>next</p><script>window.touched=false;addEventListener('touchstart',()=>{window.touched=true})</script>"
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(
                origin,
                "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                  `<script>addEventListener("touchstart",()=>{location.href="${next}"})</script>`
              ),
              { waitUntil: "load" }
            )
            yield* page.locator("button").tap().pipe(Deadline.within("3 seconds"))
            yield* page.getByText("next").pipe(Expect.toBeVisible)
            // The new document gets the next tap's touch events too
            yield* page.getByText("next").tap().pipe(Deadline.within("3 seconds"))
            assert.isTrue(yield* page.evaluateInMainWorld(() => (window as unknown as { touched: boolean }).touched))
          }), timeout)
      }

      for (const navigated of ["iframe", "top page"] as const) {
        it.effect(
          `completes a tap whose touchstart in a cross-site iframe navigates the ${navigated}`,
          () =>
            Effect.gen(function*() {
              if (!(yield* supports("input.touch"))) return
              const { crossSite, origin } = yield* site
              const next = fixtureUrl(navigated === "iframe" ? crossSite : origin, "<p>next</p>")
              // A cross-site frame may navigate the top page without a user activation only where its sandbox says so
              const inner = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                `<script>addEventListener("touchstart",()=>{${
                  navigated === "iframe" ? "location" : "top.location"
                }.href="${next}"})</script>`
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  "<iframe sandbox='allow-scripts allow-same-origin allow-top-navigation' " +
                    "style='position:fixed;inset:0;width:100%;height:100%;border:0'" +
                    ` src="${escaped(fixtureUrl(crossSite, inner))}"></iframe>`
                ),
                { waitUntil: "load" }
              )
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("button").tap().pipe(Deadline.within("3 seconds"))
              yield* (navigated === "iframe" ? frame.getByText("next") : page.getByText("next")).pipe(
                Expect.toBeVisible
              )
            }),
          timeout
        )
      }

      if (name !== "WebKit") {
        it.effect(
          "completes a double-click whose first press navigates its cross-site iframe to the parent's site",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const next = fixtureUrl(origin, "<p>next</p>")
              const inner = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                `<script>addEventListener('mousedown',()=>{location.href='${next}'})</script>`
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe>`), {
                waitUntil: "load"
              })
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("button").dblclick().pipe(Deadline.within("3 seconds"))
              yield* frame.getByText("next").pipe(Expect.toBeVisible)
            }),
          timeout
        )
      }

      // A button or key left held by the press would keep the next page's button from getting its click
      for (const pressed of ["the whole page", "the top page from a cross-site iframe"] as const) {
        it.effect(
          `completes a click whose press navigates ${pressed}`,
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const framed = pressed !== "the whole page"
              const next = fixtureUrl(
                framed ? origin : crossSite,
                "<button onclick='document.title+=\"clicked\"'>next</button>"
              )
              const press = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
                `<script>addEventListener('mousedown',()=>{top.location.href=${
                  JSON.stringify(next)
                    .replaceAll("'", "%27")
                }})</script>`
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(origin, framed ? `<iframe src="${fixtureUrl(crossSite, press)}"></iframe>` : press),
                { waitUntil: "load" }
              )
              const button = framed ? page.frame(page.locator("iframe")).locator("button") : page.locator("button")
              yield* button.click().pipe(Deadline.within("3 seconds"))
              const after = page.getByText("next")
              yield* after.pipe(Expect.toBeVisible)
              yield* after.click()
              assert.strictEqual(yield* page.title, "clicked")
            }),
          timeout
        )
      }

      if (name !== "WebKit") {
        it.effect(
          "sends keys to an iframe of the page's site inside a cross-site iframe",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const inner = "<input><p></p><script>onkeydown=e=>{if(e.key==='ArrowLeft')" +
                "document.querySelector('p').textContent+=e.shiftKey?'shift':'plain'}</script>"
              const middle = `<iframe src="${fixtureUrl(origin, inner)}"></iframe>`
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, middle)}"></iframe>`), {
                waitUntil: "load"
              })
              const outer = page.frame(page.locator("iframe"))
              const frame = outer.frame(outer.locator("iframe"))
              const input = frame.locator("input")
              yield* input.click()
              const held = yield* page.keyboard.hold("Shift")
              yield* input.press("ArrowLeft")
              yield* held.release
              yield* input.press("ArrowLeft")
              assert.strictEqual(yield* frame.locator("p").evaluate((element) => element.textContent), "shiftplain")
            }),
          timeout
        )
      }

      // Chromium sends a cross-site frame no keydown for a modifier held on the page
      if (name === "Firefox") {
        it.effect(
          "keeps the side of a modifier held across navigation for the first key in a cross-site iframe",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, "<p>start</p>"), { waitUntil: "load" })
              const held = yield* page.keyboard.hold("ShiftRight")
              const inner =
                "<input><p></p><script>onkeydown=e=>document.querySelector('p').textContent+=e.code</script>"
              yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe>`), {
                waitUntil: "load"
              })
              const frame = page.frame(page.locator("iframe"))
              yield* frame.locator("input").press("ArrowLeft")
              yield* held.release
              assert.strictEqual(
                yield* frame.locator("p").evaluate((element) => element.textContent),
                "ShiftRightArrowLeft"
              )
            }),
          timeout
        )
      }

      for (const where of ["same-site", "cross-site"] as const) {
        it.effect(`types page.keyboard's keys into the focused ${where} iframe`, () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const src = fixtureUrl(where === "same-site" ? origin : crossSite, keyLog)
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<input id="outer"><iframe src="${src}"></iframe>`), {
              waitUntil: "load"
            })
            const frame = page.frame(page.locator("iframe"))
            const log = frame.locator("p")
            yield* frame.locator("input").press("a")
            yield* page.keyboard.press("c")
            yield* page.keyboard.pressSequentially("de")
            yield* page.keyboard.press("f", { modifiers: ["Shift"] })
            yield* Expect.toHaveText(log, "a c d e f+").pipe(Deadline.within("3 seconds"))
            // Held before the focus enters the iframe
            yield* page.locator("#outer").focus()
            const shift = yield* page.keyboard.hold("Shift")
            yield* frame.locator("input").focus()
            yield* page.keyboard.press("g")
            yield* shift.release
            yield* page.keyboard.press("h")
            yield* Expect.toHaveText(log, "a c d e f+ g+ h").pipe(Deadline.within("3 seconds"))
          }), timeout)
      }

      it.effect(
        "releases a key held in a cross-site iframe after the focus has moved to the page",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              fixtureUrl(origin, `<input id="outer"><iframe src="${fixtureUrl(crossSite, keyLog)}"></iframe>`),
              { waitUntil: "load" }
            )
            const frame = page.frame(page.locator("iframe"))
            const input = frame.locator("input")
            yield* input.focus()
            const x = yield* page.keyboard.hold("x")
            yield* page.locator("#outer").focus()
            yield* x.release
            yield* input.focus()
            // Were `x` still down in the iframe, this press would arrive as a repeat
            yield* page.keyboard.press("x")
            yield* Expect.toHaveText(frame.locator("p"), "x x").pipe(Deadline.within("3 seconds"))
          }),
        timeout
      )

      it.effect(
        "accepts keys while the page navigates away from a focused cross-site iframe",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* SharedContext.newPage
            const src = fixtureUrl(crossSite, keyLog)
            yield* page.goto(fixtureUrl(origin, `<iframe src="${src}"></iframe>`), { waitUntil: "load" })
            yield* page.frame(page.locator("iframe")).locator("input").focus()
            const navigation = yield* Effect.forkChild(page.goto(fixtureUrl(origin, "<p>next</p>"), {
              waitUntil: "load"
            }))
            yield* page.keyboard.press("x")
            yield* Fiber.join(navigation)
          }),
        timeout
      )

      if (name !== "WebKit") {
        it.effect(
          "types page.keyboard's keys into an iframe of the page's site inside a cross-site one",
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const middle = `<iframe src="${fixtureUrl(origin, keyLog)}"></iframe>`
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, middle)}"></iframe>`), {
                waitUntil: "load"
              })
              const outer = page.frame(page.locator("iframe"))
              const frame = outer.frame(outer.locator("iframe"))
              yield* frame.locator("input").press("a")
              yield* page.keyboard.press("c")
              yield* Expect.toHaveText(frame.locator("p"), "a c").pipe(Deadline.within("3 seconds"))
            }),
          timeout
        )
      }

      for (const where of ["same-site", "cross-site"] as const) {
        it.effect(`carries only the modifiers held to a click in a ${where} iframe`, () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const inner = `<button style="position:fixed;inset:0;width:100%;height:100%" ` +
              `onclick="this.textContent+=event.shiftKey?' shift':' plain'">in</button>`
            const page = yield* SharedContext.newPage
            const src = fixtureUrl(where === "same-site" ? origin : crossSite, inner)
            yield* page.goto(fixtureUrl(origin, `<iframe src="${src}"></iframe>`), { waitUntil: "load" })
            const button = page.frame(page.locator("iframe")).locator("button")
            // Not held: with the option, then without it
            yield* button.click({ modifiers: ["Shift"] })
            yield* button.click()
            // Held on the page: as it is, lifted for one click, then held still
            const held = yield* page.keyboard.hold("Shift")
            yield* button.click()
            yield* button.click({ modifiers: [] })
            yield* button.click()
            yield* held.release
            yield* button.click()
            yield* Expect.toHaveText(button, "in shift plain shift plain shift plain")
          }), timeout * 2)

        it.effect(`types in a ${where} iframe with only the modifiers held`, () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const inner = `<input><p></p><script>onkeydown=(e)=>{if(e.key!=='Shift')` +
              `document.querySelector('p').textContent+=(e.shiftKey?' shift':' plain')}</script>`
            const page = yield* SharedContext.newPage
            const src = fixtureUrl(where === "same-site" ? origin : crossSite, inner)
            yield* page.goto(fixtureUrl(origin, `<iframe src="${src}"></iframe>`), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            const input = frame.locator("input")
            const held = yield* page.keyboard.hold("Shift")
            yield* input.press("ArrowLeft")
            yield* input.press("b", { modifiers: [] })
            yield* input.press("Escape")
            yield* held.release
            yield* input.press("b")
            yield* Expect.toHaveValue(input, "bb")
            yield* Expect.toHaveText(frame.locator("p"), "shift plain shift plain")
          }), timeout * 2)
      }

      it.effect(
        "carries the modifiers held to each pointer gesture over an iframe inside another",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const inner = `<button style="position:fixed;inset:0;width:100%;height:100%">in</button>` +
              `<p id="mousemove" style="position:fixed;left:0;top:0;pointer-events:none"></p>` +
              `<p id="dblclick" style="position:fixed;left:0;top:30px;pointer-events:none"></p>` +
              `<p id="mousedown" style="position:fixed;left:0;top:60px;pointer-events:none"></p>` +
              `<script>for(const t of ['mousemove','dblclick','mousedown'])addEventListener(t,(e)=>` +
              `document.getElementById(t).textContent=e.shiftKey?'shift':'plain')</script>`
            const fill = "position:fixed;left:0;top:0;width:100%;height:100%;border:0"
            const middle = `<iframe style="${fill}" src="${fixtureUrl(crossSite, inner)}"></iframe>`
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, middle)}"></iframe>`), {
              waitUntil: "load"
            })
            const outer = page.frame(page.locator("iframe"))
            const frame = outer.frame(outer.locator("iframe"))
            const button = frame.locator("button")
            const heard = (type: string, value: string) => Expect.toHaveText(frame.locator(`#${type}`), value)
            const held = yield* page.keyboard.hold("Shift")
            yield* button.hover()
            yield* heard("mousemove", "shift")
            yield* button.dblclick()
            yield* heard("dblclick", "shift")
            yield* page.mouse.click({ x: 60, y: 60 })
            yield* heard("mousedown", "shift")
            yield* held.release
            yield* page.mouse.click({ x: 70, y: 70 })
            yield* heard("mousedown", "plain")
            yield* button.hover()
            yield* heard("mousemove", "plain")
            yield* button.dblclick()
            yield* heard("dblclick", "plain")
          }),
        timeout * 2
      )

      it.effect("carries the modifiers held to a drag within a cross-site iframe", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const inner = `<button>from</button> <button>to</button><p></p><script>` +
            `for(const t of ['mousedown','mouseup'])addEventListener(t,(e)=>` +
            `document.querySelector('p').textContent+=(e.shiftKey?' shift':' plain'))</script>`
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe>`), {
            waitUntil: "load"
          })
          const frame = page.frame(page.locator("iframe"))
          const from = frame.getByText("from")
          const to = frame.getByText("to")
          const held = yield* page.keyboard.hold("Shift")
          yield* from.dragTo(to)
          yield* held.release
          yield* from.dragTo(to)
          yield* Expect.toHaveText(frame.locator("p"), "shift shift plain plain")
        }), timeout * 2)

      if (name !== "WebKit") {
        const button = `<button onclick="this.textContent+=event.shiftKey?' shift':' plain'">in</button>`

        it.effect("carries a held modifier to a click after a navigation", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, button), { waitUntil: "load" })
            const held = yield* page.keyboard.hold("Shift")
            yield* page.locator("button").click()
            yield* page.goto(fixtureUrl(origin, `<p>next</p>${button}`), { waitUntil: "load" })
            yield* page.locator("button").click()
            yield* Expect.toHaveText(page.locator("button"), "in shift")
            yield* held.release
          }), timeout)

        for (const where of ["page", "same-site iframe", "cross-site iframe"] as const) {
          it.effect(`carries no released modifier to a click on a restored ${where}`, () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const src = fixtureUrl(where === "cross-site iframe" ? crossSite : origin, button)
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(origin, where === "page" ? button : `<iframe src="${src}"></iframe>`), {
                waitUntil: "load"
              })
              const clicked = where === "page"
                ? page.locator("button")
                : page.frame(page.locator("iframe")).locator("button")
              const held = yield* page.keyboard.hold("Shift")
              yield* clicked.click()
              yield* leaveFromPage(page, fixtureUrl(origin, "<p>next</p>"))
              yield* held.release
              assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
              yield* clicked.click()
              yield* Expect.toHaveText(clicked, "in shift plain")
            }), timeout)
        }
      }

      it.effect(
        "keeps a released page modifier out of the iframe after its button navigates",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const next = fixtureUrl(
              crossSite,
              "<button onmousedown='this.textContent=event.shiftKey?&quot;shift&quot;:&quot;plain&quot;'>next</button>"
            )
            const inner = "<button style='position:fixed;inset:0;width:100%;height:100%'>in</button>" +
              `<script>onmousedown=()=>location.href=${JSON.stringify(next)}</script>`
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe>`), {
              waitUntil: "load"
            })
            const frame = page.frame(page.locator("iframe"))
            const held = yield* page.keyboard.hold("Shift")
            yield* frame.locator("button").click({ modifiers: [] })
            yield* frame.getByText("next").pipe(Expect.toBeVisible)
            yield* held.release
            yield* frame.getByText("next").click()
            yield* Expect.toHaveCount(frame.getByText("plain"), 1)
          }),
        timeout
      )

      // The iframe's key handler is still running when the page takes the iframe away, 250 ms after it gets the focus
      const busy = "const end=Date.now()+1500;while(Date.now()<end){}"

      for (
        const { action, goes, handler } of [
          { action: "press", goes: "removes", handler: "onkeydown" },
          { action: "insertText", goes: "loads another site in", handler: "oninput" },
          { action: "modified click", goes: "loads another site in", handler: "onkeyup" }
        ] as const
      ) {
        it.effect(
          `completes a ${action} when the page ${goes} the iframe handling its key`,
          () =>
            Effect.gen(function*() {
              const { crossSite, origin } = yield* site
              const third = crossSite.replace(/\/\/[^:/]+/, "//third.localhost")
              const inner = `<input onfocus="parent.postMessage('focus','*')"><script>${handler}=()=>{${busy}}</script>`
              const next = fixtureUrl(third, "<button>next</button>")
              const change = goes === "removes" ? "frame.remove()" : `frame.src=${JSON.stringify(next)}`
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe><script>` +
                    `const frame=document.querySelector("iframe");onmessage=()=>setTimeout(()=>{${change}},250)</script>`
                ),
                { waitUntil: "load" }
              )
              const frame = page.frame(page.locator("iframe"))
              const input = frame.locator("input")
              if (action === "press") {
                yield* input.press("a").pipe(Deadline.within("5 seconds"))
              } else if (action === "insertText") {
                yield* input.focus()
                yield* page.keyboard.insertText("a").pipe(Deadline.within("5 seconds"))
              } else {
                yield* input.click({ modifiers: ["Shift"] }).pipe(Deadline.within("5 seconds"))
              }
              if (goes === "removes") yield* Expect.toHaveCount(page.locator("iframe"), 0)
              else yield* Expect.toBeVisible(frame.getByText("next"))
            }),
          timeout
        )
      }

      it.effect("waits for a slow iframe's key handler while another iframe reloads", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const third = crossSite.replace(/\/\/[^:/]+/, "//third.localhost")
          const slow = fixtureUrl(
            crossSite,
            "<input><p></p><script>const p=document.querySelector('p');" +
              "onkeydown=()=>{const end=Date.now()+400;while(Date.now()<end){};p.textContent+='down '};" +
              "onkeyup=()=>{p.textContent+='up'}</script>"
          )
          const reloading = fixtureUrl(third, "<script>setTimeout(()=>location.reload(),40)</script>")
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, `<iframe src="${slow}"></iframe><iframe src="${reloading}"></iframe>`), {
            waitUntil: "load"
          })
          const frame = page.frame(page.locator("iframe").first)
          yield* frame.locator("input").press("a")
          assert.strictEqual(yield* frame.locator("p").readText, "down up")
        }), timeout)

      it.effect("fails typing whose page closes while its iframe handles the first key", () =>
        Effect.gen(function*() {
          if (!(yield* supports("popups.opener"))) return
          const { crossSite, origin } = yield* site
          const inner = `<input><script>onkeydown=()=>{top.postMessage('close','*');${busy}}</script>`
          const popup = fixtureUrl(
            origin,
            `<iframe src="${fixtureUrl(crossSite, inner)}"></iframe><script>onmessage=()=>window.close()</script>`
          )
          const page = yield* SharedContext.newPage
          yield* page.goto(
            fixtureUrl(
              origin,
              `<button onclick='window.open(${JSON.stringify(popup.replaceAll("'", "%27"))})'>Open</button>`
            )
          )
          const next = yield* Popup.next(page)
          yield* page.getByText("Open").click()
          const opened = yield* next
          const input = opened.frame(opened.locator("iframe")).locator("input")
          const error = yield* Effect.flip(input.pressSequentially("abc").pipe(Deadline.within("5 seconds")))
          assert.strictEqual(error._tag, "TargetGone")
          assert.strictEqual((yield* opened.closed)._tag, "PageClosed")
        }), timeout)

      it.effect("holds a child frame's URL once the page has awaited its load", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<p>top</p>"), { waitUntil: "load" })
          const sameSite = fixtureUrl(origin, "<p>same site</p>")
          yield* attachFrame(page, "same", sameSite)
          assert.deepStrictEqual((yield* page.frames).children.map((child) => child.url), [sameSite])
          const otherSite = fixtureUrl(crossSite, "<p>cross site</p>")
          yield* attachFrame(page, "cross", otherSite)
          assert.deepStrictEqual((yield* page.frames).children.map((child) => child.url), [sameSite, otherSite])
        }), timeout)

      it.effect(
        "logs a child frame's navigation once, after the page has awaited its load",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<p>top</p>"), { waitUntil: "load" })
            yield* attachFrame(page, "child", fixtureUrl(origin, "<p>first</p>"))
            const second = fixtureUrl(origin, "<p>second</p>")
            const before = (yield* PageNavigation.history(page, { frames: "all" })).entries.length
            yield* page.evaluateInMainWorld(async (url) => {
              const frame = document.getElementById("child") as HTMLIFrameElement
              frame.src = url
              await new Promise((resolve) => frame.onload = resolve)
            }, second)
            const after = (yield* PageNavigation.history(page, { frames: "all" })).entries.slice(before)
            assert.deepStrictEqual(after.map((entry) => entry.url), [second])
          }),
        timeout
      )

      it.effect(
        "evaluates in an iframe whose javascript: source the page's policy blocks",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const html = `<iframe id="f" src='javascript:""'></iframe>`
            yield* page.goto(`${origin}/csp?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
            const frame = yield* page.frame(page.locator("#f")).resolve
            assert.strictEqual(yield* frame.evaluateInMainWorld(() => location.href), "about:blank")
          }),
        timeout
      )

      it.effect(
        "reads and evaluates on the parent page while child iframes are removed concurrently",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>top</p><input id="parent-field" value="safe">`), {
              waitUntil: "load"
            })
            const field = page.locator("#parent-field")
            for (let round = 0; round < 10; round++) {
              yield* page.evaluateInMainWorld(() => {
                for (let i = 0; i < 4; i++) {
                  const frame = document.createElement("iframe")
                  frame.srcdoc = "<p>child</p>"
                  document.body.appendChild(frame)
                }
              })
              const [, ...reads] = yield* Effect.all(
                [
                  page.evaluateInMainWorld(() => {
                    for (const frame of document.querySelectorAll("iframe")) frame.remove()
                  }),
                  ...Array.from({ length: 4 }, () => field.readValue),
                  ...Array.from({ length: 2 }, () => page.evaluateInMainWorld(() => document.readyState))
                ],
                { concurrency: "unbounded" }
              )
              assert.deepStrictEqual(reads.slice(0, 4), ["safe", "safe", "safe", "safe"])
              assert.deepStrictEqual(reads.slice(4), ["complete", "complete"])
            }
          }),
        timeout
      )

      it.effect(
        "clicks the content of an iframe that is the target, however deep it fills it",
        () =>
          Effect.gen(function*() {
            const page = yield* show(`<iframe id="plain" srcdoc="${escaped(counting)}"></iframe>`)
            yield* page.locator("#plain").click().pipe(Deadline.within("2 seconds"))
            yield* assertClicks(page, 1)
            const nested = `<iframe id="outer" srcdoc="${escaped(filling(counting))}"></iframe>`
            const second = yield* show(nested)
            yield* second.locator("#outer").click().pipe(Deadline.within("2 seconds"))
            yield* assertClicks(second, 1)
          }),
        timeout
      )

      it.effect(
        "clicks the content of a cross-origin iframe a target element wraps",
        () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            // Firefox doesn't deliver page coordinates into a cross-site frame, so there the frame comes from a second
            // server, another origin of the same site
            const source = fixtureUrl(name === "Firefox" ? origin : crossSite, counting)
            const page = yield* show(`<div id="wrap" style="width:300px"><iframe src="${source}"></iframe></div>`)
            yield* page.locator("#wrap").click().pipe(Deadline.within("2 seconds"))
            yield* assertClicks(page, 1)
          }),
        timeout
      )

      it.effect(
        "clicks the content of an object or embed that shows a document",
        () =>
          Effect.gen(function*() {
            // Relative, so the document is of the page's own origin
            const data = fixtureUrl("", counting)
            const page = yield* show(`<object id="object" type="text/html" data="${escaped(data)}"></object>`)
            yield* page.locator("#object").click().pipe(Deadline.within("2 seconds"))
            yield* assertClicks(page, 1)
            const embedded = yield* show(`<embed id="embed" type="text/html" src="${escaped(data)}">`)
            yield* embedded.locator("#embed").click().pipe(Deadline.within("2 seconds"))
            yield* assertClicks(embedded, 1)
          }),
        timeout
      )

      it.effect(
        "guards a sibling iframe that moves over a target iframe",
        () =>
          Effect.gen(function*() {
            const cover = "<script>for(const t of ['pointerdown','mousedown','click'])" +
              "addEventListener(t,()=>top.postMessage('covered','*'))</script>"
            const page = yield* show(
              `<script>window.covered=0;addEventListener('message',(e)=>{if(e.data==='covered')window.covered++})</script>` +
                `<iframe id="target" style="position:absolute;left:0;top:0" srcdoc="${escaped(counting)}"></iframe>` +
                `<iframe id="cover" style="position:absolute;left:400px;top:0" srcdoc="${escaped(cover)}"></iframe>`
            )
            yield* page.evaluateInMainWorld(() => {
              const target = document.querySelector<HTMLIFrameElement>("#target")!
              const sibling = document.querySelector<HTMLIFrameElement>("#cover")!
              let moved = false
              const move = () => {
                if (moved) return
                moved = true
                sibling.style.left = "0px"
                setTimeout(() => sibling.style.left = "400px", 200)
              }
              target.addEventListener("mouseenter", move)
              target.contentWindow!.addEventListener("mousemove", move)
            })
            yield* page.locator("#target").click().pipe(Deadline.within("3 seconds"))
            yield* assertClicks(page, 1)
            const covered = yield* page.evaluateInMainWorld(() => (window as unknown as { covered: number }).covered)
            assert.strictEqual(covered, 0)
          }),
        timeout
      )
    })
  })
