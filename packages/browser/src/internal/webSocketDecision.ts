/**
 * What a `WebSocketRoute.Decision` is at run time: a receipt under the public TypeId. Which connection it decided is
 * read from the connection itself, so a receipt carries nothing else.
 */
import type * as WebSocketRoute from "../WebSocketRoute.ts"

export const TypeId = "~@usestrider/browser/WebSocketRoute/Decision"

/** The receipt `open` and `fail` return; `connectToServer` puts the same key on its `Server`. */
export const decision: WebSocketRoute.Decision = { [TypeId]: TypeId } as WebSocketRoute.Decision
