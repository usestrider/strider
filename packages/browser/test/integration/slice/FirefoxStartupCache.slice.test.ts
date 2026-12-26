/**
 * Firefox launched with `startupCacheDirectory`: what the pinned Firefox leaves there, and that it takes it back.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { site } from "../adapter/harness.ts"
import { firefox } from "../browsers.ts"

const platform = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)

/** In a page's title, script, cookie, and storage, so that any of them in a kept file shows. */
const marker = "strider-marker-7731"
const marked = `<title>${marker}-title</title><p>${marker}-text</p>` +
  `<script>document.cookie = "${marker}-cookie=1; Max-Age=600";` +
  `localStorage.setItem("${marker}-key", "${marker}-value")</script>`

/** Launches on a temporary profile, loads the marked page, and closes. */
const visit = Effect.fnUntraced(function*(startupCacheDirectory: string) {
  const { origin } = yield* site
  yield* Effect.gen(function*() {
    const page = yield* Browser.newPage()
    yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(marked)}`, { waitUntil: "load" })
    assert.strictEqual(yield* page.title, `${marker}-title`)
  }).pipe(
    Effect.provide(Firefox.layer({ executablePath: firefox.executable, startupCacheDirectory })),
    Effect.scoped
  )
})

/** The one set in the directory, checked to hold the four files and their sizes, and when and as what it was made. */
const onlySet = Effect.fnUntraced(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const sets = yield* fs.readDirectory(directory)
  assert.strictEqual(sets.length, 1, String(sets))
  const set = `${directory}/${sets[0]}`
  assert.deepStrictEqual([...yield* fs.readDirectory(set)].sort(), [
    "compatibility.ini",
    "scriptCache-child.bin",
    "scriptCache.bin",
    "sizes.json",
    "startupCache.8.little"
  ])
  const { ino, mtime } = yield* fs.stat(set)
  return { path: set, made: { ino, mtime } }
})

layer(platform, { excludeTestServices: true, timeout: 60_000 })((it) => {
  it.effect("fills the directory with nothing of the page, starts from it, and replaces another build's set", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "strider-startup-cache-" })
      yield* visit(directory)
      const set = yield* onlySet(directory)
      for (const file of yield* fs.readDirectory(set.path)) {
        const bytes = Buffer.from(yield* fs.readFile(`${set.path}/${file}`))
        assert.isFalse(bytes.includes(marker), file)
        assert.isFalse(bytes.includes(Buffer.from(marker, "utf16le")), file)
      }
      // A launch Firefox rejected the set in would make it anew
      yield* visit(directory)
      assert.deepStrictEqual(yield* onlySet(directory), set)
      const ini = `${set.path}/compatibility.ini`
      const ours = yield* fs.readFileString(ini)
      // Another build's, of the same length, so the recorded size still matches and Firefox is what turns it down
      const theirs = ours.replace(/^(LastVersion=)./m, "$10")
      assert.notStrictEqual(theirs, ours)
      yield* fs.writeFileString(ini, theirs)
      yield* visit(directory)
      const replaced = yield* onlySet(directory)
      assert.notStrictEqual(replaced.path, set.path)
      assert.strictEqual(yield* fs.readFileString(`${replaced.path}/compatibility.ini`), ours)
    }))
})
