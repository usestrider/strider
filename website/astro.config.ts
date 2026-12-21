// As effect.website builds its site: Astro with MDX, Expressive Code, the remark processor, Tailwind and Fontsource
import { rehypeHeadingIds, unified } from "@astrojs/markdown-remark"
import mdx from "@astrojs/mdx"
import tailwindcss from "@tailwindcss/vite"
import expressiveCode from "astro-expressive-code"
import { defineConfig, fontProviders } from "astro/config"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { tableLabels } from "./src/features/docs/tableLabels.ts"
import { sitemap } from "./src/features/sitemap.ts"

// A font's Latin files from its Fontsource package, one woff2 for each weight and style, with the characters they cover.
// The packages are pinned in package.json, so the build reads the files the lockfile installed and fetches nothing
const require = createRequire(import.meta.url)
const latin = (pkg: string, file: string, [first, ...rest]: readonly [Variant, ...Array<Variant>]) => {
  const unicodeRange: [string] = [(require(`${pkg}/unicode.json`) as Record<string, string>)["latin"]!]
  const variant = ({ style, weight }: Variant) => ({
    // A variable font's file is named for its weight axis, not a weight
    src: [`${pkg}/files/${file}-latin-${weight.includes(" ") ? "wght" : weight}-${style}.woff2`] as [string],
    weight,
    style,
    unicodeRange
  })
  return {
    variants: [variant(first), ...rest.map(variant)] as [
      ReturnType<typeof variant>,
      ...Array<ReturnType<typeof variant>>
    ]
  }
}
type Variant = { readonly weight: string; readonly style: "normal" | "italic" }

const site = "https://usestrider.dev"

// The API reference dataset, which `pnpm reference` writes at the repository's root
process.env["STRIDER_REFERENCE_DATA"] ??= fileURLToPath(new URL("../.data/api-reference/", import.meta.url))

export default defineConfig({
  site,
  trailingSlash: "never",
  devToolbar: { enabled: false },
  markdown: {
    processor: unified({ rehypePlugins: [rehypeHeadingIds, tableLabels] })
  },
  integrations: [expressiveCode(), mdx(), sitemap(site)],
  // Self-hosted from Fontsource's packages, as effect.website hosts its fonts: EB Garamond for titles, Source Serif 4 for
  // reading, IBM Plex Sans for navigation and labels, and IBM Plex Mono for code
  fonts: [
    {
      provider: fontProviders.local(),
      name: "EB Garamond",
      cssVariable: "--font-garamond",
      fallbacks: ["Garamond", "Georgia", "serif"],
      options: latin("@fontsource-variable/eb-garamond", "eb-garamond", [
        { weight: "400 800", style: "normal" },
        { weight: "400 800", style: "italic" }
      ])
    },
    {
      provider: fontProviders.local(),
      name: "Source Serif 4",
      cssVariable: "--font-source-serif",
      fallbacks: ["Georgia", "serif"],
      options: latin("@fontsource/source-serif-4", "source-serif-4", [
        { weight: "400", style: "normal" },
        { weight: "600", style: "normal" },
        { weight: "400", style: "italic" },
        { weight: "600", style: "italic" }
      ])
    },
    {
      provider: fontProviders.local(),
      name: "IBM Plex Sans",
      cssVariable: "--font-plex-sans",
      fallbacks: ["ui-sans-serif", "system-ui", "sans-serif"],
      options: latin("@fontsource/ibm-plex-sans", "ibm-plex-sans", [
        { weight: "400", style: "normal" },
        { weight: "500", style: "normal" },
        { weight: "600", style: "normal" }
      ])
    },
    {
      provider: fontProviders.local(),
      name: "IBM Plex Mono",
      cssVariable: "--font-plex",
      fallbacks: ["ui-monospace", "SFMono-Regular", "monospace"],
      options: latin("@fontsource/ibm-plex-mono", "ibm-plex-mono", [
        { weight: "400", style: "normal" },
        { weight: "500", style: "normal" }
      ])
    }
  ],
  vite: {
    plugins: [tailwindcss()]
  }
})
