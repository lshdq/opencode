import { Deferred, Effect, Latch, Option, Schema, Semaphore } from "effect"
import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"

// The TUI copies these two fields into a shell command. Validate the stdout
// boundary, which is shared with arbitrary log lines, before handing them over.
const Profile = Schema.Struct({
  name: Schema.String,
  ssh: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
})
const State = Schema.Struct({
  phase: Schema.Literals(["off", "connecting", "connected", "retrying", "error"]),
  profile: Schema.optional(Profile),
  message: Schema.optional(Schema.String),
})

export type RemoteProfile = typeof Profile.Type
export type RemoteState = typeof State.Type
export type RemoteControl = {
  list(): Promise<readonly RemoteProfile[]>
  start(name: string): Promise<void>
  stop(): Promise<void>
  subscribe(notify: (state: RemoteState) => void): () => void
}

// Only profile names travel towards the server. Passwords and lease IDs never enter this protocol.
const Request = Schema.Union([
  Schema.Struct({ id: Schema.Int, method: Schema.Literals(["remote.list", "remote.stop"]) }),
  Schema.Struct({ id: Schema.Int, method: Schema.Literal("remote.start"), name: Schema.String }),
])
const Response = Schema.Union([
  Schema.Struct({ type: Schema.Literal("remote.state"), state: State }),
  Schema.Struct({ type: Schema.Literal("remote.error"), id: Schema.Int, message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("remote.result"),
    id: Schema.Int,
    profiles: Schema.optional(Schema.Array(Profile)),
  }),
])
const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request))
const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(Response))
const encodeResponse = Schema.encodeSync(Schema.fromJsonString(Response))

export const remoteClient = Effect.fnUntraced(function* (write: (line: string) => Effect.Effect<void, unknown>) {
  const run = Effect.runPromiseWith(yield* Effect.context())
  const writes = yield* Semaphore.make(1)
  const pending = new Map<number, Deferred.Deferred<readonly RemoteProfile[], Error>>()
  const listeners = new Set<(state: RemoteState) => void>()
  let state: RemoteState = { phase: "off" }
  let next = 0
  let closed = false

  function publish(update: RemoteState) {
    state = update
    listeners.forEach((notify) => notify(update))
  }

  function close() {
    if (closed) return
    closed = true
    const error = new Error("Standalone server control connection closed")
    pending.forEach((reply) => Deferred.doneUnsafe(reply, Effect.fail(error)))
    pending.clear()
    publish({ phase: "error", message: error.message })
    listeners.clear()
  }

  function receive(line: string) {
    if (closed) return
    // Plugins may also log to stdout. Only handle our own tagged messages.
    const response = decodeResponse(line)
    if (Option.isNone(response)) return
    const message = response.value
    if (message.type === "remote.state") return publish(message.state)
    const reply = pending.get(message.id)
    if (!reply) return
    Deferred.doneUnsafe(
      reply,
      message.type === "remote.error"
        ? Effect.fail(new Error(message.message))
        : Effect.succeed(message.profiles ?? []),
    )
  }

  const request = Effect.fnUntraced(function* (method: typeof Request.Type.method, name?: string) {
    if (closed) return yield* Effect.fail(new Error("Standalone server control connection closed"))
    const id = ++next
    const reply = yield* Deferred.make<readonly RemoteProfile[], Error>()
    pending.set(id, reply)
    // A full pipe may be waiting for drain when stdout closes. Let the failed reply
    // interrupt that write as well as requests that are already waiting for a response.
    yield* write(JSON.stringify({ id, method, name }) + "\n").pipe(
      writes.withPermit,
      Effect.catch(() => Effect.sync(close)),
      Effect.forkChild({ startImmediately: true }),
    )
    return yield* Deferred.await(reply).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new Error("Standalone server control request timed out")),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    )
  })
  const control: RemoteControl = {
    list: () => run(request("remote.list")),
    start: (name) => run(Effect.asVoid(request("remote.start", name))),
    stop: () => run(Effect.asVoid(request("remote.stop"))),
    subscribe: (notify) => {
      notify(state)
      if (!closed) listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
  return { control, receive, close }
})

export const serveRemote = Effect.fnUntraced(function* (input: {
  stdin: Readable
  stdout: Writable
  create: (notify: (state: RemoteState) => void) => Omit<RemoteControl, "subscribe">
}) {
  const closed = yield* Latch.make()
  const close = () => closed.openUnsafe()
  const send = (response: typeof Response.Type) => {
    if (!closed.isOpen()) input.stdout.write(encodeResponse(response) + "\n")
  }
  const remote = input.create((state) => send({ type: "remote.state", state }))

  async function handle(request: typeof Request.Type) {
    if (closed.isOpen()) return
    const id = request.id
    try {
      if (request.method === "remote.list") return send({ type: "remote.result", id, profiles: await remote.list() })
      if (request.method === "remote.start") await remote.start(request.name)
      else await remote.stop()
      send({ type: "remote.result", id })
    } catch (error) {
      send({ type: "remote.error", id, message: error instanceof Error ? error.message : "Remote command failed" })
    }
  }

  // The controller serializes start/stop, including the final stop on EOF. A slow
  // config listing must not hold up that teardown or an explicit stop.
  const receive = (line: string) => {
    const request = decodeRequest(line)
    if (Option.isSome(request)) void handle(request.value).catch(close)
  }
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const lines = createInterface({ input: input.stdin, terminal: false })
      lines.on("line", receive)
      lines.once("close", close)
      lines.once("error", close)
      input.stdin.once("end", close)
      input.stdin.once("close", close)
      input.stdout.once("error", close)
      input.stdout.once("close", close)
      if (input.stdin.readableEnded || input.stdin.destroyed || input.stdout.destroyed) close()
      return lines
    }),
    () => closed.await,
    (lines) =>
      Effect.promise(async () => {
        close()
        lines.off("line", receive)
        lines.off("close", close)
        lines.off("error", close)
        lines.close()
        input.stdin.off("end", close)
        input.stdin.off("close", close)
        input.stdout.off("error", close)
        input.stdout.off("close", close)
        await remote.stop()
      }),
  )
})
