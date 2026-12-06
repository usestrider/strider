/**
 * A request's or response's header fields, in order, and the `Headers` record they make: one value per name, the
 * repeats of a name joined.
 */
import * as Headers from "effect/http/Headers"
import * as NetworkRequest from "../NetworkRequest.ts"

/** A field's name and value. */
export interface Field {
  readonly name: string
  readonly value: string
}

/**
 * The record of `fields`: names lower-cased, and the values of a name sent more than once, in any case, joined in
 * order, `Set-Cookie`'s with a newline, as its values can hold commas, and every other name's with `, `.
 */
export const headersOf = (fields: ReadonlyArray<Field>): Headers.Headers => {
  // No prototype, so a name such as `constructor` or `__proto__` is a field like any other
  const record: Record<string, string> = Object.create(null)
  for (const { name, value } of fields) {
    const key = name.toLowerCase()
    const joined = record[key]
    record[key] = joined === undefined ? value : `${joined}${key === "set-cookie" ? "\n" : ", "}${value}`
  }
  return Headers.fromInput(record)
}

/**
 * The fields of a protocol's record of headers, in its order. A value with a newline is several fields of that
 * name, as a field's value can't hold one: Chromium and Firefox join a repeated field's values with it.
 */
export const fieldsOf = (headers: unknown): Array<NetworkRequest.HeaderField> => {
  const fields: Array<NetworkRequest.HeaderField> = []
  if (typeof headers === "object" && headers !== null) {
    for (const [name, value] of Object.entries(headers)) {
      for (const line of String(value).split("\n")) fields.push(new NetworkRequest.HeaderField({ name, value: line }))
    }
  }
  return fields
}

/** The fields of a protocol's list of headers, in its order, a value with a newline several fields as above. */
export const fieldsOfList = (headers: ReadonlyArray<Field>): Array<NetworkRequest.HeaderField> =>
  headers.flatMap(({ name, value }) =>
    value.split("\n").map((line) => new NetworkRequest.HeaderField({ name, value: line }))
  )

/** The fields of a raw HTTP/1 header block, as sent, after its status or request line. */
export const fieldsOfText = (text: string): Array<NetworkRequest.HeaderField> =>
  text.split(/\r?\n/).slice(1).flatMap((line) => {
    const colon = line.indexOf(":")
    return colon <= 0
      ? []
      : [new NetworkRequest.HeaderField({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() })]
  })

/**
 * `fields` in the order of the HTTP/1 header block `text`, where it has the same fields, names in any case; otherwise
 * `fields` as they are.
 */
export const ordered = (
  fields: ReadonlyArray<NetworkRequest.HeaderField>,
  text: string | undefined
): ReadonlyArray<NetworkRequest.HeaderField> => {
  if (text === undefined) return fields
  const fromText = fieldsOfText(text)
  const key = ({ name, value }: Field) => `${name.toLowerCase()}:${value}`
  const sorted = (each: ReadonlyArray<Field>) => each.map(key).sort().join("\n")
  return fromText.length === fields.length && sorted(fromText) === sorted(fields) ? fromText : fields
}

/**
 * Several cookies in one `Set-Cookie` value, joined with a newline or with `, `, a cookie each: a `, ` starts a
 * cookie only where a `name=` follows it, so an `Expires` date's comma stays in its cookie.
 */
export const splitCookies = (value: string): Array<string> => value.split(/\r?\n|, (?=[^;=,]+=)/)

/**
 * The fields of a record that joins a repeated field's values with `, `, as WebKit's inspector reports them: a
 * `Set-Cookie` value is split into a field per cookie; any other name stays one field, its values joined.
 */
export const fieldsOfJoined = (headers: unknown): Array<NetworkRequest.HeaderField> =>
  fieldsOf(headers).flatMap((field) =>
    field.name.toLowerCase() === "set-cookie"
      ? splitCookies(field.value).map((value) => new NetworkRequest.HeaderField({ name: field.name, value }))
      : [field]
  )

/** `headerFields`, and the `headers` they make, for a request or response. */
export const of = (
  headerFields: ReadonlyArray<NetworkRequest.HeaderField>
): { readonly headerFields: ReadonlyArray<NetworkRequest.HeaderField>; readonly headers: Headers.Headers } => ({
  headerFields,
  headers: headersOf(headerFields)
})
