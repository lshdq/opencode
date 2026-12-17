import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"
import { it } from "../../core/test/lib/effect"
import { remoteClient, serveRemote, type RemoteState } from "../src/services/remote-control"

it.live("standalone control keeps logs and credentials off the wire and waits for cleanup on stop and EOF", () =>
  Effect.gen(function* () {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const wire: string[] = []
    const client = yield* remoteClient((line) =>
      Effect.sync(() => {
        wire.push(line)
        const bytes = Buffer.from(line)
        const split = bytes.indexOf("工") + 1
        stdin.write(bytes.subarray(0, split))
        stdin.write(bytes.subarray(split))
      }),
    )
    const lines = createInterface({ input: stdout, terminal: false })
    lines.on("line", (line) => {
      wire.push(line)
      client.receive(line)
    })
    const profile = { name: "工作1", ssh: "relay", port: 14096 }
    const privateProfile = { ...profile, password: "not-on-the-wire" }
    const actions: string[] = []
    const stopping = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const server = yield* serveRemote({
      stdin,
      stdout,
      create: (notify) => ({
        list: async () => [privateProfile],
        async start(name) {
          if (name !== profile.name) throw new Error("Profile not found")
          notify({ phase: "connected", profile: privateProfile })
        },
        async stop() {
          actions.push("stopping")
          stopping.resolve()
          await release.promise
          actions.push("stopped")
          notify({ phase: "off" })
        },
      }),
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        release.resolve()
        lines.close()
        client.close()
        stdin.destroy()
        stdout.destroy()
      }),
    )

    const states: RemoteState[] = []
    const unsubscribe = client.control.subscribe((state) => states.push(state))
    stdin.write('not JSON\n{"id":1,"method":"unknown"}\n')
    stdout.write('plugin log\n{"type":"other","id":1}\n')
    stdout.write(
      JSON.stringify({ type: "remote.state", state: { phase: "connected", profile: { ...profile, ssh: "-bad" } } }) +
        "\n",
    )
    yield* Effect.promise(async () => {
      await expect(client.control.start("missing")).rejects.toThrow("Profile not found")
      await client.control.start(profile.name)
      unsubscribe()
      expect(states).toEqual([{ phase: "off" }, { phase: "connected", profile }])
      const replay: RemoteState[] = []
      client.control.subscribe((state) => replay.push(state))
      expect(replay).toEqual([{ phase: "connected", profile }])
      const stop = client.control.stop().then(() => actions.push("acknowledged"))
      await stopping.promise
      // An unrelated response must not resolve the pending stop.
      expect(await client.control.list()).toEqual([profile])
      expect(actions).toEqual(["stopping"])
      release.resolve()
      await stop
      expect(actions).toEqual(["stopping", "stopped", "acknowledged"])
      expect(replay.at(-1)).toEqual({ phase: "off" })
      expect(states).toHaveLength(2)
      await client.control.start(profile.name)
    })
    stdin.end()
    yield* Fiber.join(server)
    expect(actions.slice(3)).toEqual(["stopping", "stopped"])
    expect(wire.join("")).not.toContain("not-on-the-wire")
  }),
)

it.effect("losing the control pipe rejects queued, blocked and future requests", () =>
  Effect.gen(function* () {
    const client = yield* remoteClient(() => Effect.never)
    const pending = Promise.allSettled([client.control.list(), client.control.stop()])
    client.close()
    const closed = yield* Effect.promise(() => pending)
    const message = "Standalone server control connection closed"
    expectRejected(closed[0], message)
    expectRejected(closed[1], message)
    const broken = yield* remoteClient(() => Effect.fail(new Error("EPIPE")))
    const later = yield* Effect.promise(() =>
      Promise.allSettled([client.control.start("profile"), broken.control.list()]),
    )
    expectRejected(later[0], message)
    expectRejected(later[1], message)
  }),
)

it.effect("a missing control reply times out and its late response cannot resolve the next request", () =>
  Effect.gen(function* () {
    const ids: number[] = []
    const client = yield* remoteClient((line) =>
      Effect.sync(() => {
        ids.push(JSON.parse(line).id)
      }),
    )
    // Bun's rejects.toThrow can wait synchronously before TestClock gets a chance to advance.
    const pending = Promise.allSettled([client.control.list()])
    yield* Effect.yieldNow
    expect(ids).toHaveLength(1)
    yield* TestClock.adjust("31 seconds")
    const timeout = yield* Effect.promise(() => pending)
    expectRejected(timeout[0], "Standalone server control request timed out")

    const next = client.control.list()
    yield* Effect.yieldNow
    expect(ids).toHaveLength(2)
    client.receive(JSON.stringify({ type: "remote.result", id: ids[0], profiles: [] }))
    const profiles = [{ name: "工作1", ssh: "relay", port: 14096 }]
    client.receive(JSON.stringify({ type: "remote.result", id: ids[1], profiles }))
    expect(yield* Effect.promise(() => next)).toEqual(profiles)
    client.close()
  }),
)

function expectRejected(result: PromiseSettledResult<unknown>, message: string) {
  expect(result.status).toBe("rejected")
  if (result.status !== "rejected") return
  expect(result.reason).toBeInstanceOf(Error)
  expect(result.reason.message).toBe(message)
}
