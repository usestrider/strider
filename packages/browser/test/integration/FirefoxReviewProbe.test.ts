import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { layer } from "@effect/vitest"
import * as BrowsingContext from "@usestrider/browser/bidi-protocol/BrowsingContext"
import * as Network from "@usestrider/browser/bidi-protocol/Network"
import * as Script from "@usestrider/browser/bidi-protocol/Script"
import * as Session from "@usestrider/browser/bidi-protocol/Session"
import { BidiConnection, Protocol } from "@usestrider/browser/protocol"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import * as fs from "node:fs"
import * as FirefoxLauncher from "../../src/internal/firefoxLauncher.ts"
import { firefox } from "./browsers.ts"
layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })((it) => {
  it.effect("records a page-triggered redirect to an unknown protocol", () => Effect.gen(function*() {
    const server = http.createServer((req, res) => {
      if(req.url === '/redirect') { res.writeHead(302, {location:'strider-unknown-protocol://example/'}); res.end() }
      else { res.writeHead(200, {'content-type':'text/html'}); res.end('<a href="/redirect">go</a>') }
    })
    yield* Effect.acquireRelease(Effect.promise(() => new Promise<void>(r => server.listen(0, '127.0.0.1', r))), () => Effect.sync(() => { server.closeAllConnections(); server.close() }))
    const origin = `http://127.0.0.1:${(server.address() as any).port}`
    const {transport} = yield* FirefoxLauncher.launch({executablePath: firefox.executable})
    const file = '/tmp/review1336-probe.ndjson'
    fs.writeFileSync(file, '')
    const bidi = yield* BidiConnection.make({...transport, messages: transport.messages.pipe(Stream.tap(m => Effect.sync(() => fs.appendFileSync(file, m+'\n'))))})
    const on = Protocol.on(bidi.session)
    yield* Session.new_({capabilities:{}}).pipe(on)
    yield* Session.subscribe({events:['browsingContext','network']}).pipe(on)
    const {context} = yield* BrowsingContext.create({type:'tab'}).pipe(on)
    yield* BrowsingContext.navigate({context, url: origin, wait:'complete'}).pipe(on)
    yield* Script.evaluate({expression:'document.querySelector("a").click()', target:{context}, awaitPromise:false}).pipe(on)
    yield* Effect.sleep('2 seconds')
    yield* BrowsingContext.navigate({context, url: origin, wait:'complete'}).pipe(on)
    const requests = yield* bidi.session.subscribe(Network.beforeRequestSent)
    yield* requests.pipe(Stream.runForEach(p => p.isBlocked ? Network.failRequest({request:p.request.request}).pipe(on) : Effect.void), Effect.forkChild)
    yield* Network.addIntercept({phases:['beforeRequestSent'], urlPatterns:[{type:'string', pattern:origin+'/abort'}]}).pipe(on)
    yield* Script.evaluate({expression:`document.querySelector('a').href = '/abort'; document.querySelector('a').click()`, target:{context}, awaitPromise:false}).pipe(on)
    yield* Effect.sleep('2 seconds')
  }), 20000)
})
