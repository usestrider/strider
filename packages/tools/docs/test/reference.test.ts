import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
// oxlint-disable-next-line effect/no-js-extension-imports -- a plain JavaScript module
import { index } from "../src/index.mjs"

const repo = path.resolve(import.meta.dirname, "../../../..")
const website = path.join(repo, "website")
const fixture = path.join(import.meta.dirname, "fixtures/reference")
let root: string
let html: string
let linksHtml: string
let indexText: string
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "strider-reference-"))
  fs.mkdirSync(path.join(root, "src/pages"), { recursive: true })
  fs.mkdirSync(path.join(root, "node_modules"))
  for (
    const name of Object.keys(JSON.parse(fs.readFileSync(path.join(website, "package.json"), "utf8")).dependencies)
  ) {
    const link = path.join(root, "node_modules", name)
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(path.join(website, "node_modules", name), link, "dir")
  }
  const site = path.join(root, "website/src")
  for (const dir of ["components", "features"]) {
    fs.cpSync(path.join(website, "src", dir), path.join(site, dir), { recursive: true })
  }
  const tools = path.join(root, "packages/tools/docs/src")
  fs.mkdirSync(tools, { recursive: true })
  fs.copyFileSync(path.join(repo, "packages/tools/docs/src/labels.ts"), path.join(tools, "labels.ts"))
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "0.0.0",
      type: "module",
      exports: { ".": "./src/index.ts", "./Policy": "./src/Policy.ts" }
    })
  )
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ include: ["src/Policy.ts"] }))
  fs.copyFileSync(path.join(fixture, "Policy.ts.txt"), path.join(root, "src/Policy.ts"))
  fs.writeFileSync(path.join(root, "src/index.ts"), "// @barrel:\nexport * as Policy from \"./Policy.ts\"\n")
  index(root)
  indexText = fs.readFileSync(path.join(root, "INDEX.md"), "utf8")

  // Modules whose names collide across sections, added after the index, which reads barrels
  const links = path.join(fixture, "links")
  const sources = ["Policy"]
  for (const file of fs.readdirSync(links, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts.txt")) continue
    const target = path.join(root, "src", file.replace(/\.txt$/, ""))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(links, file), target)
    sources.push(file.replace(/\.ts\.txt$/, "").split(path.sep).join("/"))
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  for (const source of sources) pkg.exports[`./${source}`] = `./src/${source}.ts`
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg))
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ include: sources.map((source) => `src/${source}.ts`) })
  )

  // Use the production TypeDoc extractor and render the same collection and components as a module page.
  const data = path.join(root, "data")
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    "import { apiReference } from \"./packages/tools/docs/src/api-reference.mjs\"; await apiReference(...process.argv.slice(1))",
    repo,
    root,
    path.join(data, "fixture")
  ], { cwd: repo })
  fs.writeFileSync(
    path.join(root, "astro.config.mjs"),
    `
    import expressiveCode from "astro-expressive-code"
    export default {
      integrations: [expressiveCode()],
      vite: { resolve: { alias: { site: ${JSON.stringify(site)} } } }
    }
  `
  )
  fs.writeFileSync(
    path.join(root, "src/content.config.ts"),
    `
    import { defineCollection } from "astro:content"
    import { referenceLoader } from "site/features/reference/loader.ts"
    export const collections = { reference: defineCollection({ loader: referenceLoader() }) }
  `
  )
  fs.copyFileSync(path.join(fixture, "page.astro"), path.join(root, "src/pages/index.astro"))
  fs.copyFileSync(path.join(fixture, "links.astro"), path.join(root, "src/pages/links.astro"))
  execFileSync(process.execPath, [path.join(website, "node_modules/astro/bin/astro.mjs"), "build"], {
    cwd: root,
    env: { ...process.env, STRIDER_REFERENCE_DATA: data }
  })
  html = fs.readFileSync(path.join(root, "dist/index.html"), "utf8")
  linksHtml = fs.readFileSync(path.join(root, "dist/links/index.html"), "utf8")
}, 30_000)
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe("release labels in the generated reference", () => {
  it("lists a tagged inline option and its stability in INDEX.md", () => {
    expect(indexText.split("\n").filter((line) => line.includes("trace"))).toContainEqual(
      expect.stringContaining("experimental")
    )
  })

  it("gives a tagged inline option a direct anchor with its own stability", () => {
    const option = html.match(/<section\b[^>]*id="[^"]*trace"[^>]*>([\s\S]*?)<\/header>/i)
    expect(option?.[1]).toContain("experimental")
  })

  it("distinguishes the stability, deprecation and Effect label of a value from its same-named type", () => {
    const details = html.match(/<main>[\s\S]*?<details\b[^>]*>([\s\S]*?)<\/details>/)?.[1]
    expect(details).toContain("experimental")
    expect(details).toContain("1.2.0")
    expect(details).toContain("readOutcome")
    expect(details).toContain("effect/FileSystem")
  })
  it("keeps the option name beside the parameter in the index member path", () => {
    const member = indexText.split("\n").find((line) => line.startsWith("  - ") && line.includes("trace"))
    expect(member).toContain("options.trace")
  })

  it("indexes the tagged option in a function's explicit type", () => {
    const member = indexText.split("\n").find((line) =>
      line.startsWith("  - ") && line.includes("verbose") &&
      line.includes("experimental")
    )
    expect(member).toBeDefined()
  })

  it("gives a tagged option of a folded function a reference anchor", () => {
    expect(html).toContain("id=\"Reader.verbose\"")
  })

  it("keeps a folded value's deprecation when it shares the type's stability", () => {
    const details = html.match(/<section[^>]*id="Reader"[^>]*>[\s\S]*?<details\b[^>]*>([\s\S]*?)<\/details>/)?.[1]
    const summary = details?.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1]
    expect(summary).toContain("#deprecation")
    expect(summary).not.toContain("#stability")
    expect(details).toContain("Deprecated since 1.3.0")
    expect(details).toContain("Use layer instead.")
  })
})

describe("inline code links in the generated reference", () => {
  /** Where each of a module page's inline code spans links, `null` where it stays plain */
  const linksOf = (source: string) => {
    const article = linksHtml.split("<article ").find((part) => part.startsWith(`data-source="src/${source}.ts"`)) ?? ""
    return Object.fromEntries(
      [...article.matchAll(/(?:<a href="([^"]*)">)?<code>([\w.]+)<\/code>/g)].map((match) => [
        match[2],
        match[1]?.replace("/docs/api/fixture/", "") ?? null
      ])
    )
  }

  it("links a bare name to a public module, never to another section's protocol domain", () => {
    expect(linksOf("chromium/Chromium")).toMatchObject({ Browser: "Browser", FileSystem: null, Target: null })
    expect(linksOf("webkit-stock-protocol/DOM")).toMatchObject({ Target: null })
  })

  it("leaves a bare name plain on a raw protocol page where a public module and a protocol domain share it", () => {
    expect(linksOf("protocol/Raw")).toMatchObject({ Browser: null, DOM: null, FileSystem: null, Policy: "Policy" })
  })

  it("links a member's name to the one module that declares it", () => {
    expect(linksOf("chromium/Chromium")).toMatchObject({
      "Browser.open": "Browser#open",
      "Browser.createUserContext": "bidi-protocol/Browser#createUserContext",
      "Target.attachedToTarget": "cdp/Target#attachedToTarget",
      "DOM.getDocument": "cdp/DOM#getDocument",
      "DOM.hideHighlight": null
    })
    expect(linksOf("protocol/Raw")).toMatchObject({ "DOM.getDocument": "cdp/DOM#getDocument" })
  })

  it("prefers a page's own entry point, then a top-level module", () => {
    const topLevel = { Page: "Page", "Page.close": "Page#close", "Page.claim": "experimental/Page#claim" }
    expect(linksOf("Browser")).toMatchObject(topLevel)
    expect(linksOf("chromium/Chromium")).toMatchObject(topLevel)
    expect(linksOf("experimental/Claim")).toMatchObject({
      Page: "experimental/Page",
      "Page.close": "experimental/Page#close",
      "Page.claim": "experimental/Page#claim",
      Browser: "Browser"
    })
  })

  it("resolves equally ranked public modules independently of collection order", () => {
    const tied = { Claim: null, "Claim.make": null }
    expect(linksOf("Browser")).toMatchObject(tied)
    expect(linksOf("reversed/Browser")).toMatchObject(tied)
    expect(linksOf("reversed/Browser")).toEqual(linksOf("Browser"))
  })

  it("keeps linking within a protocol section", () => {
    expect(linksOf("cdp/DOM")).toMatchObject({ Target: "cdp/Target", "DOM.hideHighlight": "cdp/DOM#hideHighlight" })
  })
})
