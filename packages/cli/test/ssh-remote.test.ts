import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "../../core/test/lib/effect"
import { sshArgs, sshEvent, supervise } from "../src/services/ssh-remote"

const profile = { name: "工作1", ssh: "my-server", port: 14096 }

test("SSH runs a private noninteractive loopback forward to the actual standalone port", () => {
  const args = sshArgs(profile, 51512)
  expect(args.slice(-4)).toEqual(["-R", "127.0.0.1:14096:127.0.0.1:51512", "--", "my-server"])
  expect(args).toContain("-N")
  expect(args).toContain("-v")
  for (const setting of [
    "ControlPath=none",
    "ControlMaster=no",
    "ControlPersist=no",
    "ForkAfterAuthentication=no",
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "ExitOnForwardFailure=yes",
  ]) {
    expect(args[args.indexOf(setting) - 1]).toBe("-o")
  }
})

test("SSH requires server confirmation of both endpoints, not authentication or the forward request", () => {
  const parse = (line: string) => sshEvent(line, 14096, 51512)
  const ready = "debug1: remote forward success for: listen 127.0.0.1:14096, connect 127.0.0.1:51512"
  expect(parse('Authenticated to example.com using "publickey".')).toBeUndefined()
  expect(
    parse("debug1: Remote connections from 127.0.0.1:14096 forwarded to local address 127.0.0.1:51512"),
  ).toBeUndefined()
  expect(parse("debug1: Entering interactive session.")).toBeUndefined()
  expect(parse("debug1: Remote: " + ready)).toBeUndefined()
  expect(parse(ready.replace("14096", "14097"))).toBeUndefined()
  expect(parse(ready.replace("51512", "51513"))).toBeUndefined()
  expect(parse(ready.replace("127.0.0.1", "0.0.0.0"))).toBeUndefined()
  expect(parse(ready)).toBe("connected")
  expect(parse(ready.replace("success", "failure"))).toBe("forward")
  expect(parse("Error: remote port forwarding failed for listen port 14096")).toBe("forward")
  expect(parse('debug1: Remote: Forwarding listen address "127.0.0.1" overridden by server GatewayPorts')).toBe(
    "gateway",
  )
  expect(parse("example@server: Permission denied (publickey).")).toBe("auth")
  expect(parse("Host key verification failed.")).toBe("host")
  expect(parse("ssh: connect to host example port 22: Connection timed out")).toBe("network")
})

type Step = "connected" | "disconnect" | "network" | "forward" | "auth" | "pending"

function session(
  steps: [Step, ...Step[]],
  options: {
    check?: Effect.Effect<void, Error>
    grant?: Effect.Effect<void, Error>
    revoked?: Effect.Effect<void>
  } = {},
) {
  const enabled: string[] = []
  const disabled: string[] = []
  const watched: string[] = []
  const events: string[] = []
  const errors: string[] = []
  const run = supervise({
    profile,
    passwordDigest: "digest",
    notify: (state) => {
      events.push(state.phase)
      if (state.phase === "error") errors.push(state.message ?? "")
    },
    lease: {
      check: options.check ?? Effect.void,
      enable: ({ id }) =>
        Effect.sync(() => {
          enabled.push(id)
        }).pipe(Effect.andThen(options.grant ?? Effect.void)),
      disable: (id) =>
        Effect.sync(() => {
          disabled.push(id)
          events.push("revoke")
        }),
      revoked: (id) => {
        watched.push(id)
        return options.revoked ?? Effect.never
      },
    },
    open: () => {
      events.push("open")
      const step = steps[0]
      if (steps.length > 1) steps.shift()
      return {
        ready: step === "pending" ? Effect.never : Effect.succeed(step === "disconnect" ? "connected" : step),
        ended: step === "disconnect" ? Effect.succeed("network") : Effect.never,
        close: Effect.sync(() => {
          events.push("close")
        }),
      }
    },
  })
  return { run, enabled, disabled, watched, events, errors }
}

it.effect("policy is checked before opening SSH and again after confirmation; errors never echo policy details", () =>
  Effect.gen(function* () {
    const denied = Effect.fail(new Error("sensitive policy details"))
    const preflight = session(["connected"], { check: denied })
    yield* preflight.run
    expect(preflight.events).toEqual(["connecting", "error"])
    expect(preflight.enabled).toEqual([])
    const confirmed = session(["connected"], { grant: denied })
    yield* confirmed.run
    expect(confirmed.events).toEqual(["connecting", "open", "revoke", "close", "error"])
    expect(confirmed.disabled).toEqual(confirmed.enabled)
    for (const job of [preflight, confirmed]) {
      expect(job.errors[0]).toContain("policy")
      expect(job.errors[0]).not.toContain("sensitive")
    }
  }),
)

it.effect("initial conflict, authentication failure and missing confirmation never enable a credential or retry", () =>
  Effect.gen(function* () {
    for (const ready of ["forward", "auth", "pending"] as const) {
      const job = session([ready])
      const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(fiber)
      expect(job.events).toEqual(["connecting", "open", "close", "error"])
      expect(job.enabled).toEqual([])
    }
  }),
)

it.effect("stop while waiting for confirmation never enables a credential and cancels the timeout", () =>
  Effect.gen(function* () {
    const job = session(["pending"])
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Fiber.interrupt(fiber)
    yield* TestClock.adjust("1 minute")
    expect(job.events).toEqual(["connecting", "open", "close"])
    expect(job.enabled).toEqual([])
  }),
)

it.effect("a disconnect during the second policy check cancels the pending grant without reporting connected", () =>
  Effect.gen(function* () {
    const job = session(["disconnect", "forward"], { grant: Effect.never })
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    yield* Fiber.join(fiber)
    expect(job.events).toEqual([
      "connecting",
      "open",
      "revoke",
      "close",
      "retrying",
      "connecting",
      "open",
      "close",
      "error",
    ])
    expect(job.disabled).toEqual(job.enabled)
  }),
)

it.effect("dynamic revocation shuts down the active SSH process and does not reconnect", () =>
  Effect.gen(function* () {
    const revoked = yield* Deferred.make<void>()
    const job = session(["connected"], { revoked: Deferred.await(revoked) })
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    expect(job.events).toEqual(["connecting", "open", "connected"])
    expect(job.watched).toEqual(job.enabled)
    yield* Deferred.succeed(revoked, undefined)
    yield* Fiber.join(fiber)
    yield* TestClock.adjust("1 minute")
    expect(job.events).toEqual(["connecting", "open", "connected", "revoke", "close", "error"])
    expect(job.errors[0]).toContain("policy")
    expect(job.disabled).toEqual(job.enabled)
  }),
)

it.effect("each retry rechecks policy before reopening SSH, even during recovery", () =>
  Effect.gen(function* () {
    let checks = 0
    const job = session(["disconnect", "network", "connected"], {
      check: Effect.suspend(() => (++checks === 3 ? Effect.fail(new Error("denied")) : Effect.void)),
    })
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("3 seconds")
    yield* Fiber.join(fiber)
    expect(job.events.filter((event) => event === "open")).toHaveLength(2)
    expect(job.enabled).toHaveLength(1)
    expect(job.disabled).toEqual(job.enabled)
    expect(job.errors[0]).toContain("policy")
  }),
)

it.effect("after a disconnect, a stale listener and confirmation timeout can recover with a new lease", () =>
  Effect.gen(function* () {
    const job = session(["disconnect", "forward", "pending", "connected"])
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("36 seconds")
    expect(job.events.at(-1)).toBe("retrying")
    expect(job.enabled).toHaveLength(1)
    expect(job.disabled).toEqual(job.enabled)
    yield* TestClock.adjust("1 second")
    expect(job.events.at(-1)).toBe("connected")
    expect(new Set(job.enabled).size).toBe(2)
    yield* Fiber.interrupt(fiber)
    expect(job.disabled).toEqual(job.enabled)
    expect(job.events.slice(-2)).toEqual(["revoke", "close"])
  }),
)

it.effect("stop during port recovery cancels the backoff and leaves the old lease revoked", () =>
  Effect.gen(function* () {
    const job = session(["disconnect", "forward", "connected"])
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    yield* Fiber.interrupt(fiber)
    yield* TestClock.adjust("1 minute")
    expect(job.events.slice(-4)).toEqual(["connecting", "open", "close", "retrying"])
    expect(job.enabled).toHaveLength(1)
    expect(job.disabled).toEqual(job.enabled)
  }),
)

it.effect("port conflicts and confirmation timeouts share a bounded retry budget after disconnect", () =>
  Effect.gen(function* () {
    const job = session(["disconnect", "forward", "pending", "forward"])
    const fiber = yield* job.run.pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("5 minutes")
    yield* Fiber.join(fiber)
    expect(job.events.filter((event) => event === "open")).toHaveLength(7)
    expect(job.enabled).toHaveLength(1)
    expect(job.disabled).toEqual(job.enabled)
    expect(job.errors[0]).toContain("port")
    expect(job.errors[0]).toContain("limit")
  }),
)
