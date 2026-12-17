export * as RemoteLease from "./remote-lease"

import { NodeHttpServerRequest } from "@effect/platform-node"
import {
  BROWSER_TUNNEL_TICKET_HEADER,
  hasBrowserTunnelUpgrade,
} from "@opencode/protocol/groups/experimental/browser-tunnel"
import { PTY_CONNECT_TICKET_QUERY } from "@opencode/protocol/groups/pty"
import { Cache, Duration, Effect, Exit, Latch, Option, Redacted } from "effect"
import { Headers, HttpServerRequest } from "effect/http"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { ServerAuth } from "./auth"
import { credentialFromRequest } from "./middleware/authorization"

type Input = { readonly id: string; readonly passwordDigest: string }

export interface Controller {
  readonly check: Effect.Effect<void, Error>
  readonly enable: (input: Input) => Effect.Effect<void, Error>
  readonly disable: (id: string) => Effect.Effect<void>
  readonly revoked: (id: string) => Effect.Effect<void>
}

type Pending = { readonly id: string; readonly check: Controller["check"]; readonly revoked: Latch.Latch }
type Active = Pending & {
  readonly digest: Buffer
  readonly tickets: Cache.Cache<string, string>
  readonly requests: Set<ReturnType<typeof NodeHttpServerRequest.toIncomingMessage>>
}

function digest(password: string) {
  return createHash("sha256").update(password).digest()
}

/** One private controller per listener. Neither the lease nor its credential is part of ServerOptions. */
export function make(hostname: string, autoLogin: boolean | undefined, password: string) {
  let current: Pending | Active | undefined

  function revoke() {
    const previous = current
    current = undefined
    if (previous && "requests" in previous) previous.requests.forEach((request) => request.socket.destroy())
    previous?.revoked.openUnsafe()
  }

  const recheck = Effect.gen(function* () {
    const lease = current
    if (!lease) return
    // A policy read may cross a stop or switch. Only revoke the generation that started it,
    // even if that generation advanced from pending to active in the meantime.
    if (Exit.isFailure(yield* Effect.exit(lease.check)) && current?.revoked === lease.revoked) revoke()
  })

  const control = (denied: Effect.Effect<string | undefined>): Controller => {
    const check = Effect.gen(function* () {
      if (hostname !== "127.0.0.1" || autoLogin)
        return yield* Effect.fail(new Error("SSH remote access requires 127.0.0.1 with auto-login disabled"))
      const message = yield* denied.pipe(
        Effect.catchDefect(() => Effect.fail(new Error("Unable to verify remote access policy"))),
      )
      if (message !== undefined) return yield* Effect.fail(new Error(message))
    })

    const enable = Effect.fnUntraced(function* (input: Input) {
      if (!input.id || !/^[0-9a-f]{64}$/.test(input.passwordDigest))
        return yield* Effect.fail(new Error("Invalid SSH remote credential"))
      const hash = Buffer.from(input.passwordDigest, "hex")
      if (timingSafeEqual(hash, digest("")) || timingSafeEqual(hash, digest(password)))
        return yield* Effect.fail(
          new Error("SSH remote password must be non-empty and distinct from the local password"),
        )
      revoke()
      const pending = { id: input.id, check, revoked: Latch.makeUnsafe() }
      current = pending
      // Browser upgrades and media reads carry tickets instead of Basic auth. Only expose lease-local
      // aliases; the original ticket still enforces single use, its target, and its own (shorter) TTL.
      const tickets = yield* check.pipe(
        Effect.andThen(
          Cache.make<string, string>({
            capacity: 10_000,
            timeToLive: Duration.seconds(ServerAuth.FILE_TICKET_TTL_SECONDS),
            lookup: () => Effect.die(new Error("Remote tickets must be explicitly issued")),
          }),
        ),
        Effect.onError(() =>
          Effect.sync(() => {
            if (current === pending) revoke()
          }),
        ),
      )
      // Stop or a newer enable may have won while managed policy was loading.
      if (current !== pending) return yield* Effect.fail(new Error("SSH remote access was cancelled"))
      current = { ...pending, digest: hash, tickets, requests: new Set() }
    })
    return {
      check,
      enable,
      disable: (id) =>
        Effect.sync(() => {
          if (current?.id === id) revoke()
        }),
      revoked: (id) => Effect.suspend(() => (current?.id === id ? current.revoked.await : Effect.void)),
    }
  }

  const match = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, ticketURL?: URL) {
    const lease = current
    if (!lease || !("digest" in lease)) return
    const credentials = yield* credentialFromRequest(request)
    const credential =
      credentials.username === "opencode" && timingSafeEqual(lease.digest, digest(Redacted.value(credentials.password)))
    const aliases = ticketURL?.searchParams.getAll(PTY_CONNECT_TICKET_QUERY)
    const alias = hasBrowserTunnelUpgrade(request)
      ? request.headers[BROWSER_TUNNEL_TICKET_HEADER]?.trim()
      : aliases?.length === 1
        ? aliases[0]
        : undefined
    const ticket = alias ? Option.getOrUndefined(yield* Cache.getOption(lease.tickets, alias)) : undefined
    if ((!credential && !ticket) || current !== lease) return

    // Track only this request through the response write (including SSE) or upgrade, not a
    // keep-alive socket that a subsequent local request might reuse.
    const incoming = NodeHttpServerRequest.toIncomingMessage(request)
    yield* Effect.acquireRelease(
      Effect.sync(() => lease.requests.add(incoming)),
      () => Effect.sync(() => lease.requests.delete(incoming)),
    )
    const wrap = Effect.fnUntraced(function* (raw: string) {
      const alias = randomUUID()
      yield* Cache.set(lease.tickets, alias, raw)
      return alias
    })
    const identity = { source: request.source, credential, active: () => current === lease, wrap }
    if (!ticket) return { identity, request }
    if (!ticketURL)
      return {
        identity,
        request: request.modify({ headers: Headers.set(request.headers, BROWSER_TUNNEL_TICKET_HEADER, ticket) }),
      }
    ticketURL.searchParams.set(PTY_CONNECT_TICKET_QUERY, ticket)
    return { identity, request: request.modify({ url: request.url.split("?", 1)[0] + ticketURL.search }) }
  })

  return { control, match, recheck, close: Effect.sync(revoke) }
}
