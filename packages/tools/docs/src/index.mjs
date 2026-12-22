// Writes INDEX.md: every exported declaration and member of the package, one line each, by entry point, module
// and @category, so the whole API reads on one page. Generated from the sources, so it can't drift. The
// browsable reference comes from the same sources (`pnpm api-reference`). Run with `pnpm index`.
import * as fs from "node:fs"
import * as path from "node:path"
import ts from "typescript"
import { categoryOrder } from "./categories.mjs"
import { readDeprecated, readLabels, stabilityOf } from "./labels.ts"

export const index = (root) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))

  // A node's source on one line: its tokens as written, literals whole, with the comments TypeScript finds between
  // them left out, whitespace collapsed to a space, none inside brackets, and no trailing comma. `skip` leaves out a
  // part, such as a method's body.
  const tokensOf = (sf, node, skip) => {
    if (node === skip) return []
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return []
    const children = node.getChildren(sf)
    if (children.length > 0) return children.flatMap((child) => tokensOf(sf, child, skip))
    return node.getStart(sf) < node.end ? [node] : []
  }
  const literalKinds = new Set([
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateHead,
    ts.SyntaxKind.TemplateMiddle,
    ts.SyntaxKind.TemplateTail
  ])
  // A literal on one line with its value kept: a `\` line continuation goes with its break, which adds nothing to the
  // value, and any other break, which a template keeps, is written as the `\n` escape it stands for
  const oneLine = (literal) =>
    literal.replace(/(?<!\\)((?:\\\\)*)\\(?:\r\n|\r|\n|\u2028|\u2029)/g, "$1").replace(/\r\n|\r|\n/g, "\\n")
  const squash = (sf, node, skip) => {
    const tokens = tokensOf(sf, node, skip)
    const textOf = (token) => token === undefined ? "" : sf.text.slice(token.getStart(sf), token.end)
    let out = ""
    tokens.forEach((token, i) => {
      const raw = textOf(token)
      const text = literalKinds.has(token.kind) ? oneLine(raw) : raw
      const previous = textOf(tokens[i - 1])
      const nextText = textOf(tokens[i + 1])
      // A trailing comma follows an element; after a `,` or `[` it ends an array hole, which counts toward its length
      const trailing = previous !== "," && previous !== "[" && previous !== ""
      if (text === "," && trailing && (nextText === ")" || nextText === "]" || nextText === "}" || nextText === "")) {
        return
      }
      const spaced = i > 0 && token.getFullStart() < token.getStart(sf) && !/[([]$/.test(out) && !/^[)\]]/.test(text)
      out += (spaced ? " " : "") + text
    })
    return out.trim()
  }
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s)
  const tagOf = (node, name) => {
    const tag = ts.getJSDocTags(node).find((t) => t.tagName.text === name)
    return tag === undefined ? undefined : ts.getTextOfJSDocComment(tag.comment)?.trim()
  }
  const tagsOf = (node, name) =>
    ts.getJSDocTags(node).filter((t) => t.tagName.text === name).map((t) =>
      // The tag's text as written, its links and code spans included
      t.getText().replace(/^@\w+\s*/, "").replace(/\n\s*\*\s?/g, " ").replace(/\s*\*?\s*$/, "").trim()
    )
  // What a declaration's or member's line ends with: its stability, deprecation and labels
  const notes = (node, moduleStability, member) => {
    const out = []
    const stability = stabilityOf({ own: tagOf(node, "stability"), module: moduleStability, member })
    if (stability !== undefined) out.push(stability)
    const deprecated = readDeprecated(tagsOf(node, "deprecated")[0])
    if (deprecated !== undefined) {
      const since = deprecated.since === undefined ? "deprecated" : `deprecated since ${deprecated.since}`
      out.push(deprecated.message === "" ? since : `${since}: ${deprecated.message}`)
    }
    const labels = readLabels(tagsOf(node, "see"))
    if (labels.openOutput !== undefined) {
      out.push(`open output${labels.openOutput === "" ? "" : `: ${labels.openOutput}`}`)
    }
    if (labels.effectTypes !== undefined) {
      out.push(`uses unstable Effect types${labels.effectTypes === "" ? "" : `: ${labels.effectTypes}`}`)
    }
    return out.length === 0 ? "" : ` (${out.join("; ")})`
  }
  const moduleTag = (sf, name) => {
    const block = sf.text.match(/^\/\*\*([\s\S]*?)\*\//)?.[1] ?? ""
    return new RegExp(`^\\s*\\*\\s*@${name}\\s+(\\S+)`, "m").exec(block)?.[1]
  }
  const moduleSummary = (sf) => {
    const block = sf.text.match(/^\/\*\*([\s\S]*?)\*\//)?.[1] ?? ""
    const lines = block.split("\n").map((l) => l.replace(/^\s*\* ?/, "").trim())
    const para = []
    for (const line of lines) {
      if (line === "" && para.length > 0) break
      if (line !== "") para.push(line)
    }
    return para.join(" ")
  }
  // Schema.Class<Self>("id")({ a, b }) and friends: the kind of schema, its tag, and its field names
  const schemaClass = (sf, heritage) => {
    const call = heritage.types[0].expression
    if (!ts.isCallExpression(call) || !ts.isCallExpression(call.expression)) {
      return cut(squash(sf, heritage), 160)
    }
    const base = squash(sf, call.expression.expression).replace(/<.*$/, "")
    const args = call.arguments
    const fields = args.find((a) => ts.isObjectLiteralExpression(a))
    const tag = args.find((a) => ts.isStringLiteral(a))
    const names = fields
      ? fields.properties.map((p) => p.name?.getText(sf)).filter((n) => n !== undefined && n !== "_tag")
      : []
    return `${base}${tag ? ` "${tag.text}"` : ""} { ${names.join(", ")} }`
  }
  // The inline options of a function's parameters, `options?: { … } | undefined`, that carry a tag of their own,
  // such as `options.trace` marked experimental, listed as members; untagged options are read in the signature. The
  // function is an arrow, or a declared type: a function type, or a type literal's call signatures.
  const signaturesOf = (node) =>
    node === undefined
      ? []
      : ts.isTypeLiteralNode(node)
      ? node.members.filter((m) => ts.isCallSignatureDeclaration(m))
      : ts.isFunctionTypeNode(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
      ? [node]
      : []
  const optionLines = (sf, node, moduleStability) =>
    signaturesOf(node).flatMap((signature) =>
      signature.parameters.flatMap((p) => {
        const types = p.type === undefined ? [] : ts.isUnionTypeNode(p.type) ? p.type.types : [p.type]
        return types.filter((t) => ts.isTypeLiteralNode(t)).flatMap((t) =>
          t.members.flatMap((m) => {
            const tagged = notes(m, moduleStability, true)
            if (tagged === "" || m.name === undefined) return []
            // The option as declared, a property's type or a method's whole signature, without its modifiers
            const text = cut(squash(sf, m).replace(/;$/, "").replace(/^readonly\s+/, ""), 160)
            return [`${p.name.getText(sf)}.${text}\`${tagged}`]
          })
        )
      })
    )
  const memberLines = (sf, members, moduleStability) =>
    members.map((m) => cut(squash(sf, m).replace(/;$/, ""), 160) + "`" + notes(m, moduleStability, true))

  const declarations = (file) => {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
    const out = []
    const moduleStability = moduleTag(sf, "stability")
    for (const st of sf.statements) {
      const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      const meta = { category: tagOf(st, "category") ?? "other", notes: notes(st, moduleStability, false) }
      if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const spec of st.exportClause.elements) {
          const local = sf.statements.flatMap((s) => (ts.isVariableStatement(s) ? s.declarationList.declarations : []))
            .find((d) => d.name.getText(sf) === (spec.propertyName ?? spec.name).getText(sf))
          out.push({
            ...meta,
            category: tagOf(spec, "category") ?? meta.category,
            notes: notes(spec, moduleStability, false),
            line: `const ${spec.name.getText(sf)}: ${local?.type ? cut(squash(sf, local.type), 160) : "…"}`,
            members: []
          })
        }
        continue
      }
      if (!exported) continue
      if (ts.isInterfaceDeclaration(st)) {
        const params = st.typeParameters ? `<${st.typeParameters.map((p) => squash(sf, p)).join(", ")}>` : ""
        const heritage = st.heritageClauses ? " " + st.heritageClauses.map((h) => squash(sf, h)).join(" ") : ""
        out.push({
          ...meta,
          line: `interface ${st.name.text}${params}${cut(heritage, 120)}`,
          members: memberLines(sf, st.members, moduleStability)
        })
      } else if (ts.isTypeAliasDeclaration(st)) {
        const params = st.typeParameters ? `<${st.typeParameters.map((p) => squash(sf, p)).join(", ")}>` : ""
        out.push({
          ...meta,
          line: `type ${st.name.text}${params} = ${cut(squash(sf, st.type), 200)}`,
          members: []
        })
      } else if (ts.isClassDeclaration(st)) {
        const own = st.members.filter((m) =>
          m.name && !ts.isComputedPropertyName(m.name) && m.name.getText(sf) !== "message"
        )
        out.push({
          ...meta,
          line: `class ${st.name.text}: ${schemaClass(sf, st.heritageClauses[0])}`,
          members: own.filter((m) => !ts.isPropertyDeclaration(m)).map((m) =>
            cut(squash(sf, m, m.body), 160) + "`" + notes(m, moduleStability, true)
          )
        })
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const name = d.name.getText(sf)
          if (d.type && ts.isTypeLiteralNode(d.type)) {
            out.push({
              ...meta,
              line: `const ${name}`,
              members: [
                ...memberLines(sf, d.type.members, moduleStability),
                ...optionLines(sf, d.type, moduleStability)
              ]
            })
          } else if (d.type) {
            out.push({
              ...meta,
              line: `const ${name}: ${cut(squash(sf, d.type), 200)}`,
              members: optionLines(sf, d.type, moduleStability)
            })
          } else if (d.initializer && ts.isArrowFunction(d.initializer) && d.initializer.type) {
            const fn = d.initializer
            const params = fn.parameters.map((p) => squash(sf, p)).join(", ")
            const generics = fn.typeParameters
              ? `<${fn.typeParameters.map((p) => squash(sf, p)).join(", ")}>`
              : ""
            out.push({
              ...meta,
              line: `const ${name}: ${generics}(${params}) => ${squash(sf, fn.type)}`,
              members: optionLines(sf, fn, moduleStability)
            })
          } else if (d.initializer) {
            out.push({
              ...meta,
              line: `const ${name} = ${cut(squash(sf, d.initializer), 200)}`,
              members: optionLines(sf, d.initializer, moduleStability)
            })
          }
        }
      }
    }
    return { summary: moduleSummary(sf), stability: moduleStability ?? "stable", declarations: out }
  }

  const entryPoints = Object.entries(pkg.exports)
    .filter(([, target]) => typeof target === "string" && target.endsWith("/index.ts"))
    .sort(([a], [b]) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)))

  let out = `# ${pkg.name} API index\n\n` +
    "Generated from `src/` by `pnpm index`; don't edit by hand. One line per declaration and member, by entry point, " +
    "module and `@category`. Each module states its stability, and each declaration its own; a member states one only " +
    "where it carries its own. Deprecations and the open-output and unstable-Effect-types labels follow, explained at " +
    "https://usestrider.dev/docs/versioning. The browsable reference is generated from the same sources " +
    "by `pnpm api-reference`.\n"
  let total = 0
  let totalMembers = 0
  for (const [key, target] of entryPoints) {
    const entry = key === "." ? pkg.name : `${pkg.name}/${key.slice(2)}`
    const barrel = path.join(root, target)
    const modules = [...fs.readFileSync(barrel, "utf8").matchAll(/export \* as (\w+) from "\.\/(\w+)\.ts"/g)].map((m) =>
      m[1]
    )
    out += `\n## \`${entry}\`\n`
    if (fs.readFileSync(path.join(path.dirname(barrel), `${modules[0]}.ts`), "utf8").includes(" * Generated from ")) {
      // generated protocol modules are listed in the API reference, not here; their stability is the family's
      const stabilities = new Map()
      for (const name of modules) {
        const sf = ts.createSourceFile(
          name,
          fs.readFileSync(path.join(path.dirname(barrel), `${name}.ts`), "utf8"),
          ts.ScriptTarget.Latest,
          true
        )
        const stability = moduleTag(sf, "stability") ?? "stable"
        stabilities.set(stability, [...(stabilities.get(stability) ?? []), name])
      }
      const stated = stabilities.size === 1
        ? ` Stability: ${[...stabilities.keys()][0]}.`
        : ` Stability: ${[...stabilities].map(([s, names]) => `${s} (${names.join(", ")})`).join("; ")}.`
      out += `\n${modules.length} generated modules: ${
        modules.join(", ")
      }. Their declarations are in the API reference.${stated}\n`
      continue
    }
    for (const name of modules) {
      const { summary, stability, declarations: decls } = declarations(path.join(path.dirname(barrel), `${name}.ts`))
      out += `\n### ${name}\n\n${summary}\n\nStability: ${stability}.\n`
      const categories = [...new Set(decls.map((d) => d.category))]
        .sort((a, b) => (categoryOrder.indexOf(a) + 1 || 99) - (categoryOrder.indexOf(b) + 1 || 99))
      for (const category of categories) {
        out += `\n*${category}*\n\n`
        for (const d of decls.filter((d) => d.category === category)) {
          out += `- \`${d.line}\`${d.notes}\n`
          for (const m of d.members) out += `  - \`${m}\n`
          total++
          totalMembers += d.members.length
        }
      }
    }
  }
  fs.writeFileSync(path.join(root, "INDEX.md"), out)
  process.stdout.write(`Wrote INDEX.md: ${total} declarations, ${totalMembers} members\n`)
}
