/**
 * Chromium's refusal of a command while a page swaps documents, shared by the commands that are sent again.
 */
import * as Effect from "effect/Effect"
import type * as Protocol from "../../protocol/Protocol.ts"

// Chromium says a page isn't attached for a moment while it swaps documents, as just after a navigation commits
// (recorded 2026-10-20); a command refused for that never ran, so it is sent again as the refusal comes back, with
// no delay of ours: the browser's answers pace it. After a commit the moment is a fraction of a millisecond; a
// back/forward-cache restore's is longer (QUIRKS.md, Q6)
export const whileSwapping = <A>(effect: Effect.Effect<A, Protocol.ProtocolError>) =>
  effect.pipe(Effect.retry({
    while: (error) =>
      error.reason._tag === "Rejected" && error.reason.reason === "Unrecognized" &&
      error.reason.description === "Not attached to an active page",
    times: 10_000
  }))
