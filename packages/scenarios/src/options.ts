/**
 * The command's arguments. This module imports nothing, so that they can be checked without loading either library.
 */
export const parseOptions = (argv: ReadonlyArray<string>) => {
  const option = (name: string) => {
    const prefix = `${name}=`
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!
      if (arg === name) return argv[i + 1]
      if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    }
    return undefined
  }
  const runs = Number(option("--runs") ?? "10")
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer")
  const engine = option("--browser") ?? "chromium"
  if (engine !== "chromium" && engine !== "firefox") throw new Error("--browser must be chromium or firefox")
  const output = option("--output")
  const patchedFirefox = option("--playwright-firefox")
  if (engine === "firefox" && patchedFirefox === undefined) {
    throw new Error("Firefox requires --playwright-firefox pointing to the provisioned patched executable")
  }
  const only = option("--only")
  let onlyCount = 0
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    let value: string | undefined
    if (arg === "--only") {
      onlyCount++
      value = argv[i + 1]
      if (value !== undefined && !value.startsWith("--")) i++
    } else if (arg.startsWith("--only=")) {
      onlyCount++
      value = arg.slice("--only=".length)
    } else {
      continue
    }
    if (onlyCount > 1) {
      throw new Error("--only may only be passed once")
    }
    if (value === undefined || value.startsWith("--") || value.split(",").every((name) => name.trim() === "")) {
      throw new Error("--only requires one or more comma-separated scenario names")
    }
  }
  return { option, runs, engine, output, patchedFirefox, only } as const
}
