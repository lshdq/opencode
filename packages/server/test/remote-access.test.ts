import { expect } from "bun:test"
import { createHash } from "node:crypto"
import path from "node:path"
import { Context, Effect, Fiber, Layer, Option } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerAuth } from "../src/auth"
import { ServerProcess } from "../src/process"
import { createRoutes } from "../src/routes"

const deny = JSON.stringify({ policies: [{ action: "experimental.server.pair", resource: "*", effect: "deny" }] })
const message = "Blocked by configuration policy: remote access is turned off"
const password = `Basic ${btoa("opencode:secret")}`
const token = ServerAuth.issueSession({ password: Option.some("secret"), username: "opencode" })
const session = `Basic ${btoa(`opencode:${token}`)}`
const legacyCookie = `opencode_session_4096=${token}`

const routes = Effect.fnUntraced(function* (content: string) {
  const tmp = yield* tmpdirScoped("opencode-remote-access-")
  const context = yield* Layer.build(
    createRoutes({
      password: "secret",
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content },
    }).pipe(Layer.provide(HttpServer.layerServices)),
  )
  // Served from a socket, as the process serves it, so the request has a peer address.
  const handler = (peer: string) =>
    Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(
        Effect.updateService(HttpServerRequest.HttpServerRequest, (request) =>
          request.modify({ remoteAddress: Option.some(peer) }),
        ),
        HttpEffect.toWebHandlerWith(context),
      )
  return (path: string, init: { method?: string; authorization?: string; cookie?: string; peer?: string } = {}) =>
    Effect.promise(async () => {
      const response = await handler(init.peer ?? "127.0.0.1")(
        new Request(new URL(path, "http://127.0.0.1:4096"), {
          method: init.method,
          headers: {
            host: "127.0.0.1:4096",
            ...(init.authorization ? { authorization: init.authorization } : {}),
            ...(init.cookie ? { cookie: init.cookie } : {}),
          },
        }),
      )
      return { status: response.status, body: await response.json() }
    })
})

it.live("experimental.server.pair deny refuses pairing, paired devices and other machines", () =>
  Effect.gen(function* () {
    const request = yield* routes(deny)
    const forbidden = { status: 403, body: { _tag: "ForbiddenError", message } }

    expect(yield* request("/api/pair", { method: "POST", authorization: password })).toMatchObject(forbidden)
    expect(yield* request("/auth/connect/code")).toMatchObject(forbidden)
    expect(yield* request("/api/info", { authorization: session })).toMatchObject(forbidden)
    // Legacy pairing cookies are rejected as unauthenticated rather than trusted.
    expect((yield* request("/api/info", { cookie: legacyCookie })).status).toBe(401)
    expect(yield* request("/api/info", { authorization: password, peer: "192.168.1.20" })).toMatchObject(forbidden)
    // Clients on the same machine sign in with the password.
    expect((yield* request("/api/info", { authorization: password })).status).toBe(200)
    expect((yield* request("/api/info", { authorization: password, peer: "::ffff:127.0.0.1" })).status).toBe(200)
    // A leftover cookie does not interfere with explicit Basic password auth.
    expect((yield* request("/api/info", { authorization: password, cookie: legacyCookie })).status).toBe(200)
  }),
)

it.live("remote access works without the policy", () =>
  Effect.gen(function* () {
    const request = yield* routes("{}")

    expect((yield* request("/api/pair", { method: "POST", authorization: password })).status).toBe(200)
    expect((yield* request("/api/info", { authorization: session })).status).toBe(200)
    expect((yield* request("/api/info", { authorization: password, peer: "192.168.1.20" })).status).toBe(200)
  }),
)

for (const change of ["location.reload", "config.updated"]) {
  it.live(`${change} revokes existing SSH event streams before any new remote request`, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-remote-access-")
      const server = yield* ServerProcess.start<never, never>({
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: { directory: tmp.path, project: false },
      })
      const base = HttpServer.formatAddress(server.address)
      const lease = { id: "ssh", passwordDigest: createHash("sha256").update("remote").digest("hex") }
      const request = (authorization: string, route = "/api/info") =>
        Effect.promise(() => fetch(new URL(route, base), { headers: { authorization } }))
      const remote = `Basic ${btoa("opencode:remote")}`
      yield* server.remoteLease.check
      expect((yield* request(remote)).status).toBe(401)
      yield* server.remoteLease.enable(lease)
      const waiting = yield* Effect.forkChild(server.remoteLease.revoked(lease.id), { startImmediately: true })
      const stream = yield* request(remote, "/api/event")
      expect(stream.status).toBe(200)
      const reader = stream.body?.getReader()
      if (!reader) return yield* Effect.die(new Error("Missing event stream"))
      yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel().catch(() => {})))
      const received = (value: string) =>
        Effect.promise(async () => {
          const decoder = new TextDecoder()
          let data = ""
          while (true) {
            const next = await reader.read().catch(() => undefined)
            if (!next || next.done) return false
            data += decoder.decode(next.value, { stream: true })
            if (data.includes(value)) return true
          }
        })
      expect(yield* received("server.connected")).toBeTrue()

      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "opencode.json"), deny))
      const changed = yield* Effect.promise(() => {
        if (change === "location.reload")
          return fetch(new URL("/api/location/reload", base), { method: "POST", headers: { authorization: password } })
        // A real config patch reloads the edited document and publishes config.updated without rebuilding Locations.
        const url = new URL("/api/experimental/config", base)
        url.searchParams.set("location[directory]", tmp.path)
        return fetch(url, {
          method: "PATCH",
          headers: { authorization: password, "content-type": "application/json" },
          body: JSON.stringify({ experimental: { mcp_apps: true } }),
        })
      })
      expect(changed.status).toBe(204)
      // A hot update goes through the asynchronous bus. A full reload must have finished revocation by its 204.
      if (change === "config.updated") yield* Fiber.join(waiting)
      yield* server.updated("9.8.7")
      expect(yield* received("9.8.7")).toBeFalse()
      if (change === "location.reload") yield* Fiber.join(waiting)
      yield* server.remoteLease.revoked(lease.id)
      expect(yield* server.remoteAccessDenied).toBe(message)
      expect((yield* request(remote)).status).toBe(401)
      expect((yield* request(password)).status).toBe(200)
      expect((yield* server.remoteLease.check.pipe(Effect.flip)).message).toBe(message)
      expect((yield* server.remoteLease.enable(lease).pipe(Effect.flip)).message).toBe(message)
    }),
  )
}
