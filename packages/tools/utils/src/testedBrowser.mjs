// Writes src/internal/testedBrowser.ts, the version of @usestrider/browser this package is built and tested with, from
// the workspace's package.json, so the Vitest adapter can check the Browser installed beside it before it loads an
// experimental module. Run in a package directory with `pnpm codegen`, and after `pnpm changeset version` bumps
// Browser's version; `pnpm check` fails if the constant is stale.
import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"

export const testedBrowser = (root, check) => {
  const manifest = createRequire(path.join(root, "package.json")).resolve("@usestrider/browser/package.json")
  const { version } = JSON.parse(fs.readFileSync(manifest, "utf8"))
  const file = path.join(root, "src", "internal", "testedBrowser.ts")
  const out = "/**\n" +
    " * The version of `@usestrider/browser` this package was built and tested with, generated from the workspace's\n" +
    " * package.json by `pnpm codegen`.\n" +
    ` */\nexport const testedBrowserVersion = ${JSON.stringify(version)}\n`
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  if (current === out) return 0
  if (check) {
    process.stderr.write(`${path.relative(root, file)} is stale; run pnpm codegen\n`)
    return 1
  }
  fs.writeFileSync(file, out)
  process.stdout.write(`Wrote ${path.relative(root, file)}\n`)
  return 0
}
