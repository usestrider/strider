/**
 * WebKitGTK's remote inspector socket without a browser: GVariant against the specification's examples
 * and the frames WebKitGTK 2.54.1's MiniBrowser sent and accepted, recorded in its first probe, and a connection to a
 * server that plays them.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import * as net from "node:net"
import * as GVariant from "../src/internal/gvariant.ts"
import * as InspectorSocket from "../src/internal/webkitInspectorSocket.ts"
import * as SocketConnector from "../src/protocol/SocketConnector.ts"

const hex = (text: string) => Uint8Array.from(text.match(/../g)!.map((byte) => parseInt(byte, 16)))
const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

// What the MiniBrowser accepted from us, and answered
const started =
  "000000400153746172744175746f6d6174696f6e53657373696f6e0065306236643062302d303030302d343030302d383030302d3030303030303030303030310000000025"
const didStart =
  "0000002e0144696453746172744175746f6d6174696f6e53657373696f6e004d696e6942726f7773657200322e35342e31000c"
const targetList =
  "00000081015365745461726765744c69737400010000000000000002000000000000004175746f6d6174696f6e0065306236643062302d303030302d343030302d383030302d303030303030303030303031006e756c6c00003d381300000000000000010000000000000057656250616765000061626f75743a626c616e6b00001d11104169"
const didClose = "0000000901446964436c6f736500"

describe("GVariant", () => {
  it("encodes and decodes the specification's examples", () => {
    // ('foo', -1) as (si): the string's end is the one framing offset
    assert.strictEqual(toHex(GVariant.encode("(si)", ["foo", -1])), "666f6f00ffffffff04")
    assert.deepStrictEqual(GVariant.decode("(si)", hex("666f6f00ffffffff04")), ["foo", -1])
    // An array of strings ends with each one's end
    const strings = ["i", "can", "has", "strings?"]
    assert.strictEqual(toHex(GVariant.encode("as", strings)), "690063616e0068617300737472696e67733f0002060a13")
    assert.deepStrictEqual(GVariant.decode("as", hex("690063616e0068617300737472696e67733f0002060a13")), strings)
  })

  it("round-trips what the socket's messages hold, and larger containers", () => {
    const cases: ReadonlyArray<readonly [string, GVariant.Value]> = [
      ["(tts)", [1n, 2n, "{\"id\":1}"]],
      ["(sa{sv})", ["session", [["acceptInsecureCerts", { type: "b", value: true }], ["n", { type: "u", value: 7 }]]]],
      ["(ta(tsssb))", [5n, [[7n, "Automation", "name", "", false], [9n, "WebPage", "t", "http://x/", true]]]],
      ["ai", [1, -2, 3]],
      ["aas", [["a"], [], ["b", "cd"]]],
      ["(ms)", ["present"]],
      ["(msi)", [null, 4]],
      ["(yb)", [255, true]],
      ["()", []],
      // Past 255 bytes, offsets take two
      ["as", Array.from({ length: 40 }, (_, index) => `string number ${index}`)]
    ]
    for (const [type, value] of cases) {
      assert.deepStrictEqual(GVariant.decode(type, GVariant.encode(type, value)), value, type)
    }
  })

  it("refuses malformed data and values", () => {
    assert.throws(() => GVariant.decode("s", hex("6869")), /nul/)
    assert.throws(() => GVariant.decode("ai", hex("010203")), /array of 4-byte/)
    assert.throws(() => GVariant.encode("(ss)", ["one"]), /tuple of 2/)
    assert.throws(() => GVariant.encode("t", 1), /bigint/)
    assert.throws(() => GVariant.encode("q(", 1), /ends early|more than one/)
  })
})

describe("The inspector socket's frames", () => {
  it("frames a message as the browser accepted it", () => {
    const framed = InspectorSocket.frame({
      _tag: "StartAutomationSession",
      sessionId: "e0b6d0b0-0000-4000-8000-000000000001",
      capabilities: []
    })
    assert.strictEqual(toHex(framed), started)
  })

  it("reads the browser's frames, however its bytes arrive", () => {
    const bytes = hex(didStart + targetList)
    const read = InspectorSocket.makeFrameReader()
    const messages = Array.from(bytes, (byte) => read(Uint8Array.of(byte))).flat()
    assert.deepStrictEqual(messages, [
      { _tag: "DidStartAutomationSession", browserName: "MiniBrowser", browserVersion: "2.54.1" },
      {
        _tag: "SetTargetList",
        connection: 1n,
        targets: [
          { id: 2n, type: "Automation", name: "e0b6d0b0-0000-4000-8000-000000000001", url: "null", paired: false },
          { id: 1n, type: "WebPage", name: "", url: "about:blank", paired: false }
        ]
      }
    ])
  })

  it("reads complete frames before buffering a trailing partial frame", () => {
    const bytes = hex("ff" + didClose + didStart + didClose + "ff")
    const trailing = 1 + (didClose.length + didStart.length) / 2
    const first = bytes.subarray(1, trailing + 7)
    const read = InspectorSocket.makeFrameReader()

    assert.deepStrictEqual(read(first), [
      { _tag: "DidClose" },
      { _tag: "DidStartAutomationSession", browserName: "MiniBrowser", browserVersion: "2.54.1" }
    ])
    first.fill(0)
    assert.deepStrictEqual(read(bytes.subarray(trailing + 7, -1)), [{ _tag: "DidClose" }])
  })

  it.each([2, 4])("reads a header split after %i bytes while the caller reuses its buffer", (split) => {
    const bytes = hex(didStart)
    const chunk = Buffer.alloc(bytes.length + 1).subarray(1)
    const read = InspectorSocket.makeFrameReader()

    assert.deepStrictEqual(read(chunk.subarray(0, 0)), [])
    chunk.set(bytes.subarray(0, split))
    assert.deepStrictEqual(read(chunk.subarray(0, split)), [])
    assert.deepStrictEqual(read(chunk.subarray(0, 0)), [])
    chunk.set(bytes.subarray(split, 9))
    assert.deepStrictEqual(read(chunk.subarray(0, 9 - split)), [])
    assert.deepStrictEqual(read(chunk.subarray(0, 0)), [])
    chunk.set(bytes.subarray(9))
    assert.deepStrictEqual(read(chunk.subarray(0, bytes.length - 9)), [
      { _tag: "DidStartAutomationSession", browserName: "MiniBrowser", browserVersion: "2.54.1" }
    ])
  })

  it.each([0, 1, 512 * 1024 * 1024 + 1, 0xffffffff])(
    "rejects a body size of %i as soon as the header arrives",
    (size) => {
      const header = new Uint8Array(5)
      new DataView(header.buffer).setUint32(0, size, false)
      header[4] = 1
      const error = new RegExp(`A frame of ${size} bytes`)

      assert.throws(() => InspectorSocket.makeFrameReader()(header), GVariant.GVariantError, error)
      const read = InspectorSocket.makeFrameReader()
      assert.deepStrictEqual(read(header.subarray(0, 4)), [])
      assert.throws(() => read(header.subarray(4)), GVariant.GVariantError, error)
    }
  )

  it("skips an unknown message split across chunks and reads the next frame", () => {
    // "constructor" is a name inherited by the table of known messages.
    const bytes = hex("0000000c01636f6e7374727563746f7200" + didClose)
    const read = InspectorSocket.makeFrameReader()

    assert.deepStrictEqual(read(bytes.subarray(0, 9)), [])
    assert.deepStrictEqual(read(bytes.subarray(9)), [{ _tag: "DidClose" }])
  })

  it("rejects a frame whose body has no NUL", () => {
    const read = InspectorSocket.makeFrameReader()
    assert.deepStrictEqual(read(hex("000000020161")), [])
    assert.throws(() => read(hex("62")), GVariant.GVariantError, "A frame without a name")
  })

  it("reads a 100 MiB SendMessageToFrontend frame in 64 KiB chunks in linear time", () => {
    const payload = "a".repeat(100 * 1024 * 1024)
    const name = new TextEncoder().encode("SendMessageToFrontend\0")
    const parameters = GVariant.encode("(tts)", [1n, 2n, payload])
    const framed = new Uint8Array(5 + name.length + parameters.length)
    new DataView(framed.buffer).setUint32(0, name.length + parameters.length, false)
    framed[4] = 1
    framed.set(name, 5)
    framed.set(parameters, 5 + name.length)

    const read = InspectorSocket.makeFrameReader()
    const messages: Array<InspectorSocket.Incoming> = []
    const chunkSize = 64 * 1024
    const started = performance.now()
    for (let offset = 0; offset < framed.length; offset += chunkSize) {
      messages.push(...read(framed.subarray(offset, offset + chunkSize)))
    }
    const elapsed = performance.now() - started

    assert.strictEqual(messages.length, 1)
    const message = messages[0]!
    assert(message._tag === "SendMessageToFrontend")
    assert.strictEqual(message.connection, 1n)
    assert.strictEqual(message.target, 2n)
    assert.strictEqual(message.message.length, payload.length)
    assert.isTrue(message.message === payload)
    assert.isBelow(elapsed, 5_000, `expected linear framing under 5000 ms, took ${elapsed.toFixed(1)} ms`)
  }, 60_000)

  it.live("connects, sends, and reads until the server goes", () =>
    Effect.gen(function*() {
      const received: Array<Uint8Array> = []
      const server = net.createServer((client) => {
        client.on("data", (data) => {
          received.push(new Uint8Array(data as Buffer))
          client.end(Buffer.from(hex(didStart + targetList)))
        })
      })
      const port = yield* Effect.callback<number>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed((server.address() as net.AddressInfo).port)))
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))
      const connection = yield* InspectorSocket.connect(
        yield* SocketConnector.fromSocket(yield* NodeSocket.makeNet({ host: "127.0.0.1", port }))
      )
      const collected: Array<InspectorSocket.Incoming> = []
      const drained = yield* connection.messages.pipe(
        Stream.runForEach((message) => Effect.sync(() => collected.push(message))),
        Effect.flip,
        Effect.forkScoped
      )
      yield* connection.send({
        _tag: "StartAutomationSession",
        sessionId: "e0b6d0b0-0000-4000-8000-000000000001",
        capabilities: []
      })
      // What the server sent before it closed, then why
      const failure = yield* Fiber.join(drained)
      assert.deepStrictEqual(collected.map((message) => message._tag), ["DidStartAutomationSession", "SetTargetList"])
      assert.strictEqual(toHex(received[0]!), started)
      const lost = yield* connection.closed
      assert.strictEqual(lost.initiator, "remote")
      assert.strictEqual(failure.reason, lost)
      const refused = yield* Effect.flip(connection.send({ _tag: "Setup", connection: 1n, target: 2n }))
      assert.strictEqual(refused.reason._tag, "ConnectionLost")
    }).pipe(Effect.scoped))
})
