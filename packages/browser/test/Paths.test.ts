/**
 * The internal path helpers split a host path by the host's rules: on POSIX at `/` alone, where `\` is an ordinary
 * character of a name, and on Windows at `/` and `\`.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Option from "effect/Option"
import * as NodePath from "node:path"
import * as Paths from "../src/internal/paths.ts"

describe("Paths.hostRules", () => {
  it("reads Path's separator", () => {
    assert.strictEqual(Paths.hostRules(Option.some({ sep: "/" })), "posix")
    assert.strictEqual(Paths.hostRules(Option.some({ sep: "\\" })), "win32")
  })

  it("falls back to the platform without Path", () => {
    assert.strictEqual(Paths.hostRules(Option.none()), process.platform === "win32" ? "win32" : "posix")
  })
})

describe("Paths.dirname", () => {
  it("keeps the root of a Windows share", () => {
    assert.strictEqual(Paths.dirname("\\\\server\\share", "win32"), "\\\\server\\share")
  })

  it("ignores a directory's trailing separator when taking its parent", () => {
    assert.strictEqual(Paths.dirname("/tmp/bodies/", "posix"), "/tmp")
  })

  it("splits at the last slash alone on POSIX", () => {
    assert.strictEqual(Paths.dirname("/tmp/out\\trace.zip", "posix"), "/tmp")
    assert.strictEqual(Paths.dirname("/tmp/out/trace.zip", "posix"), "/tmp/out")
    assert.strictEqual(Paths.dirname("/trace.zip", "posix"), "/")
    assert.strictEqual(Paths.dirname("/", "posix"), "/")
    assert.strictEqual(Paths.dirname("a\\b", "posix"), ".")
    assert.strictEqual(Paths.dirname("C:\\out\\trace.zip", "posix"), ".")
  })

  it("splits at either slash on Windows, keeping a drive's root", () => {
    assert.strictEqual(Paths.dirname("C:\\out\\trace.zip", "win32"), "C:\\out")
    assert.strictEqual(Paths.dirname("C:/out/trace.zip", "win32"), "C:/out")
    assert.strictEqual(Paths.dirname("C:\\trace.zip", "win32"), "C:\\")
    assert.strictEqual(Paths.dirname("/tmp/out\\trace.zip", "win32"), "/tmp/out")
    assert.strictEqual(Paths.dirname("trace.zip", "win32"), ".")
  })
})

describe("Paths.basename", () => {
  it("keeps a filename with no directory component", () => {
    assert.strictEqual(Paths.basename("logo.png", "posix"), "logo.png")
  })

  it("takes what follows the directory by each platform's rules", () => {
    assert.strictEqual(Paths.basename("/tmp/out\\trace.zip", "posix"), "out\\trace.zip")
    assert.strictEqual(Paths.basename("/tmp/out\\trace.zip", "win32"), "trace.zip")
    assert.strictEqual(Paths.basename("C:\\trace.zip", "win32"), "trace.zip")
    assert.strictEqual(Paths.basename("/", "posix"), "")
  })
})

describe("Paths.absoluteOn", () => {
  it("recognizes a path rooted on the current Windows drive", () => {
    assert.isTrue(Paths.absoluteOn("\\recordings", "win32"))
  })
})

describe("Paths.fullyQualified", () => {
  it("keeps repeated leading Windows separators on the current drive when there is no UNC share", () => {
    const path = "///work/cart.har"
    assert.strictEqual(NodePath.win32.resolve("C:\\work", path), "C:\\work\\cart.har")
    assert.isFalse(Paths.fullyQualified(path, "win32"))
  })

  it("reads a POSIX path from / as fully qualified, its .. included", () => {
    assert.isTrue(Paths.fullyQualified("/tmp/latest/../trace.zip", "posix"))
    assert.isFalse(Paths.fullyQualified("trace.zip", "posix"))
    assert.isFalse(Paths.fullyQualified("\\\\server\\share\\trace.zip", "posix"))
    assert.isFalse(Paths.fullyQualified("C:\\trace.zip", "posix"))
  })

  it("reads a Windows drive root or UNC share as fully qualified, and a current-drive root as not", () => {
    assert.isTrue(Paths.fullyQualified("C:\\work\\trace.zip", "win32"))
    assert.isTrue(Paths.fullyQualified("c:/work/trace.zip", "win32"))
    assert.isTrue(Paths.fullyQualified("\\\\server\\share\\trace.zip", "win32"))
    assert.isFalse(Paths.fullyQualified("\\work\\bodies", "win32"))
    assert.isFalse(Paths.fullyQualified("C:work", "win32"))
    assert.isFalse(Paths.fullyQualified("work", "win32"))
  })
})

describe("Paths.within", () => {
  it("refuses a path outside a POSIX directory whose name holds a backslash", () => {
    assert.strictEqual(Paths.within("/tmp/a\\b", "/tmp/a/b/c", "posix"), undefined)
    assert.strictEqual(Paths.within("/tmp/a\\b", "/tmp/a\\b/c", "posix"), "c")
    assert.strictEqual(Paths.within("/tmp", "/tmp/x\\y/z", "posix"), "x\\y/z")
    assert.strictEqual(Paths.within("/tmp/a", "b\\..\\..\\c", "posix"), "b\\..\\..\\c")
  })

  it("splits at either slash on Windows", () => {
    assert.strictEqual(Paths.within("/tmp/a\\b", "/tmp/a/b/c", "win32"), "c")
    assert.strictEqual(Paths.within("C:\\out", "C:/out/bodies\\x.png", "win32"), "bodies/x.png")
    assert.strictEqual(Paths.within("C:\\out", "bodies\\..\\..\\x.png", "win32"), undefined)
    assert.strictEqual(Paths.within("C:\\out", "D:\\out\\x.png", "win32"), undefined)
  })

  it("names the directory itself as empty, and refuses a path that climbs out, on both", () => {
    for (const rules of ["posix", "win32"] as const) {
      assert.strictEqual(Paths.within("/tmp/a", "/tmp/a", rules), "")
      assert.strictEqual(Paths.within("/tmp/a", "/tmp/a/./b/../c", rules), "c")
      assert.strictEqual(Paths.within("/tmp/a", "../b", rules), undefined)
      assert.strictEqual(Paths.within("/tmp/a", "/tmp/ab", rules), undefined)
    }
  })
})

describe("Paths, against Node's path", () => {
  const samples = [
    "",
    ".",
    "/",
    "//",
    "///",
    "\\",
    "\\\\",
    "logo.png",
    "a/",
    "a//",
    "a/b",
    "a\\b",
    "/tmp",
    "/tmp/",
    "/tmp/bodies/",
    "/tmp/bodies//",
    "/tmp/out\\trace.zip",
    "//server/share",
    "//server/share/",
    "//server/share/x",
    "\\\\server\\share",
    "\\\\server\\share\\",
    "\\\\server\\share\\x\\y",
    "\\\\server",
    "\\\\server\\",
    "\\recordings",
    "\\recordings\\trace.zip",
    "C:",
    "C:x",
    "C:x\\y",
    "C:\\",
    "C:/",
    "C:\\trace.zip",
    "C:\\out\\trace.zip\\"
  ]
  const platforms = [["posix", NodePath.posix], ["win32", NodePath.win32]] as const

  it("gives each sample the directory, name, and absoluteness Node does", () => {
    for (const [rules, node] of platforms) {
      for (const path of samples) {
        assert.strictEqual(Paths.dirname(path, rules), node.dirname(path), `${rules} dirname ${JSON.stringify(path)}`)
        assert.strictEqual(
          Paths.basename(path, rules),
          node.basename(path),
          `${rules} basename ${JSON.stringify(path)}`
        )
        assert.strictEqual(
          Paths.absoluteOn(path, rules),
          node.isAbsolute(path),
          `${rules} isAbsolute ${JSON.stringify(path)}`
        )
      }
    }
  })
})
