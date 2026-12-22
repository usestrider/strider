// The labels a declaration's JSDoc carries beyond its tags, read the same way by INDEX.md and the API reference.
// The vendored JSDoc checker accepts only its own tags, and refuses a `{@link}` to a URL but leaves a Markdown link
// alone, so the two release-policy labels are `@see` tags holding a Markdown link to their explanation on the
// Versioning guide page:
//
//   @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
//   @see [Open output](https://usestrider.dev/docs/versioning#open-outputs): `why`
//   @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/FileSystem`
//
// An open-output label with nothing after it is the declaration itself, a union; one that names fields, as `why`,
// is those literal fields of the declaration. Here they become labels, not "See" entries. `@deprecated` reads "Since <version>: <why, and what to use instead>".

/** The guide page the labels link to */
export const versioningPage = "/docs/versioning"

const label =
  /^\s*\[[^\]]*\]\(https:\/\/usestrider\.dev\/docs\/versioning#(open-outputs|unstable-effect-types)\)\s*:?\s*([\s\S]*)$/

/**
 * Splits a declaration's `@see` texts into its labels and its ordinary links.
 */
export const readLabels = (
  texts: ReadonlyArray<string>
): { openOutput: string | undefined; effectTypes: string | undefined; see: Array<string> } => {
  let openOutput: string | undefined = undefined
  let effectTypes: string | undefined = undefined
  const see: Array<string> = []
  for (const text of texts) {
    const match = label.exec(text)
    if (match === null) see.push(text)
    else if (match[1] === "open-outputs") openOutput = match[2]!.replace(/\s+/g, " ").trim()
    else effectTypes = match[2]!.replace(/\s+/g, " ").trim()
  }
  return { openOutput, effectTypes, see }
}

/**
 * Reads a `@deprecated` tag: the version that deprecated it, when it starts "Since <version>", and the rest.
 */
export const readDeprecated = (
  text: string | null | undefined
): { since: string | undefined; message: string } | undefined => {
  if (text === null || text === undefined) return undefined
  const match = /^\s*Since\s+v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\s*[:.,]?\s*([\s\S]*)$/.exec(text)
  return match === null
    ? { since: undefined, message: text.trim() }
    : { since: match[1], message: match[2]!.replace(/\s+/g, " ").trim() }
}

/**
 * The stability a declaration shows: its own `@stability`, or else the module's. A member shows one only when it
 * carries its own tag, since otherwise it has its declaration's.
 */
export const stabilityOf = ({ member, module, own }: {
  readonly own: string | null | undefined
  readonly module: string | null | undefined
  readonly member: boolean
}): string | undefined => {
  const tagged = own === null || own === undefined || own.trim() === "" ? undefined : own.trim()
  if (member) return tagged
  return tagged ?? (module === null || module === undefined ? "stable" : module)
}
