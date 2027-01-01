import { assert, describe, it } from "@effect/vitest"
import * as HeaderFields from "../src/internal/headerFields.ts"

const field = (name: string, value: string) => ({ name, value })

describe("HeaderFields", () => {
  it("keeps header names that also name Object prototype properties", () => {
    const headers = HeaderFields.headersOf([
      field("constructor", "first"),
      field("Constructor", "second"),
      field("__proto__", "ordinary value")
    ])
    assert.deepStrictEqual(Object.entries(headers), [["constructor", "first, second"], ["__proto__", "ordinary value"]])
  })

  it("joins a name's repeats, in any case, in order: Set-Cookie with a newline, others with commas", () => {
    const headers = HeaderFields.headersOf([
      field("X-Dup", "v1"),
      field("Set-Cookie", "a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT"),
      field("x-dup", "v2"),
      field("set-cookie", "c=d"),
      field("X-DUP", "v3"),
      field("Content-Type", "text/html")
    ])
    assert.deepStrictEqual(
      { ...headers },
      {
        "x-dup": "v1, v2, v3",
        "set-cookie": "a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT\nc=d",
        "content-type": "text/html"
      }
    )
  })

  it("reads a record's newline-joined value as a field per line, in the case reported", () => {
    assert.deepStrictEqual(
      HeaderFields.fieldsOf({ "Set-Cookie": "a=b\nc=d", Accept: "*/*" }).map((each) => ({ ...each })),
      [field("Set-Cookie", "a=b"), field("Set-Cookie", "c=d"), field("Accept", "*/*")]
    )
  })

  it("reads an HTTP/1 header block's fields in order, after its status line", () => {
    assert.deepStrictEqual(
      HeaderFields.fieldsOfText("HTTP/1.1 200 OK\r\nX-Dup: v1\r\nx-dup: v2\r\nX-DUP:v3\r\n\r\n").map((each) => ({
        ...each
      })),
      [field("X-Dup", "v1"), field("x-dup", "v2"), field("X-DUP", "v3")]
    )
  })

  it("splits a comma-joined Set-Cookie into a field per cookie, keeping an Expires date's comma", () => {
    assert.deepStrictEqual(
      HeaderFields.fieldsOfJoined({
        "Set-Cookie": "a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT, c=d",
        "X-Dup": "v1, v2"
      }).map((each) => ({ ...each })),
      [
        field("Set-Cookie", "a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT"),
        field("Set-Cookie", "c=d"),
        field("X-Dup", "v1, v2")
      ]
    )
  })
})
