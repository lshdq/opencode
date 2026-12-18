import { describe, expect, test } from "bun:test"
import { AIError, HttpContext } from "@opencode/ai/effect"
import { ModelRetry } from "@opencode/core/model-retry"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import type { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect, Ref } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new AIError.Timeout({ message: "Timed out", operation: "request" }),
})
const internal = new AIError({ reason: new AIError.Provider({ problem: "internal", message: "internal" }) })
const dnsFailure = new AIError({
  reason: new AIError.Network({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new AIError.Network({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})
const certificate = new AIError({
  reason: new AIError.Network({
    message: "DEPTH_ZERO_SELF_SIGNED_CERT: self signed certificate",
    transport: "http",
    operation: "request",
    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
  }),
})

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: cause.isRetryable,
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("keeps retrying transport timeouts without an attempt limit", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("keeps retrying transient failures beyond the previous allowance", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("keeps retrying ordinary quota failures without an attempt limit despite a hook veto", () =>
    Effect.gen(function* () {
      const quota = new AIError({ reason: new AIError.QuotaExceeded({ message: "quota" }) })
      expect(SessionRunnerRetry.isRetryable(quota)).toBe(true)
      expect(yield* decisions(quota, 12)).toEqual(Array(12).fill(true))
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_quota_retry"))
      for (let index = 0; index < 12; index++) {
        const result = yield* policy({
          ...input(quota),
          hook: (event) =>
            Effect.sync(() => {
              event.decision = { retry: false }
            }),
        })
        if (!result.retry) throw new Error("expected quota retry")
        expect(result.attempt).toBe(index + 2)
        expect(Number.isFinite(result.delay)).toBe(true)
        expect(result.delay).toBeGreaterThanOrEqual(1_000)
        expect(result.delay).toBeLessThanOrEqual(30_000)
        if (index < 4) {
          expect(result.delay).toBeGreaterThanOrEqual(2_000 * 2 ** index * 0.8)
          expect(result.delay).toBeLessThanOrEqual(2_000 * 2 ** index * 1.2)
        }
        if (index >= 5) expect(result.delay).toBe(30_000)
      }
    }),
  )

  it.effect("waits for an explicit five-hour quota reset beyond normal retry caps", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_quota_reset"), () =>
        Effect.succeed(1_000),
      )
      const cause = new AIError({
        reason: new AIError.QuotaExceeded({
          message: "Go usage limit exceeded",
          retryAfterMs: 120_000,
          body: JSON.stringify({
            error: { type: "GoUsageLimitError" },
            metadata: { limitName: "5 hour", resetsAt: new Date(now + 7_200_000).toISOString() },
          }),
        }),
      })
      expect(SessionRunnerRetry.isRetryable(cause)).toBe(true)
      expect(
        yield* policy({
          ...input(cause),
          hook: (event) =>
            Effect.sync(() => {
              event.decision = { retry: true, delay: 0 }
            }),
        }),
      ).toMatchObject({ retry: true, delay: 7_200_000 })
      expect(
        yield* policy({
          ...input(cause),
          hook: (event) =>
            Effect.sync(() => {
              event.decision = { retry: false }
            }),
        }),
      ).toMatchObject({ retry: true, delay: 7_200_000 })
    }),
  )

  it.effect("uses an uncapped retry-after for an explicitly identified five-hour window", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_quota_retry_after"))
      const cause = new AIError({
        reason: new AIError.QuotaExceeded({
          message: "Go usage limit exceeded",
          retryAfterMs: 3_600_000,
          body: JSON.stringify({ error: { type: "GoUsageLimitError" }, metadata: { limitName: "5 hour" } }),
        }),
      })
      expect(yield* policy(input(cause))).toMatchObject({ retry: true, delay: 3_600_000 })
    }),
  )

  it.effect(
    "falls back to ordinary backoff for non-five-hour, missing, invalid, past, and excessive quota resets",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        for (const body of [
          undefined,
          "invalid json",
          "{}",
          JSON.stringify({ error: { type: "GoUsageLimitError" } }),
          JSON.stringify({
            error: { type: "OtherLimitError" },
            metadata: { limitName: "5 hour", resetsAt: new Date(now + 1_000).toISOString() },
          }),
          ...[
            { limitName: "weekly", resetsAt: new Date(now + 1_000).toISOString() },
            { limitName: "monthly", resetsAt: new Date(now + 1_000).toISOString() },
            { limitName: "unknown", resetsAt: new Date(now + 1_000).toISOString() },
            { limitName: "5 hour" },
            { limitName: "5 hour", resetsAt: "invalid" },
            { limitName: "5 hour", resetsAt: new Date(now).toISOString() },
            { limitName: "5 hour", resetsAt: new Date(now - 1_000).toISOString() },
            { limitName: "5 hour", resetsAt: new Date(now + 21_600_000).toISOString() },
          ].map((metadata) => JSON.stringify({ error: { type: "GoUsageLimitError" }, metadata })),
        ]) {
          const cause = new AIError({ reason: new AIError.QuotaExceeded({ message: "limit", body }) })
          const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_quota_invalid"), () =>
            Effect.succeed(1_000),
          )
          expect(yield* policy(input(cause))).toEqual({ retry: true, attempt: 2, delay: 1_000 })
        }
      }),
  )

  it.effect("honors quota retry-after floors and caps while reading local cap updates", () =>
    Effect.gen(function* () {
      const cap = yield* Ref.make(1_000)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_quota_caps"), () => Ref.get(cap))
      const quota = (retryAfterMs?: number) =>
        new AIError({ reason: new AIError.QuotaExceeded({ message: "quota", retryAfterMs }) })
      expect(yield* policy(input(quota()))).toMatchObject({ retry: true, delay: 1_000 })
      yield* Ref.set(cap, 0)
      expect(yield* policy(input(quota()))).toMatchObject({ retry: true, delay: 0 })
      yield* Ref.set(cap, 1_000)
      for (const [retryAfterMs, delay] of [
        [10_000, 10_000],
        [3_600_000, 300_000],
      ]) {
        expect(
          yield* policy({
            ...input(quota(retryAfterMs)),
            hook: (event) =>
              Effect.sync(() => {
                event.decision = { retry: true, delay: 0 }
              }),
          }),
        ).toMatchObject({ retry: true, delay })
      }
      for (const [retryAfterMs, delay] of [
        [0, 0],
        [18_000_001, 300_000],
      ]) {
        const cause = new AIError({
          reason: new AIError.QuotaExceeded({
            message: "Go usage limit exceeded",
            retryAfterMs,
            body: JSON.stringify({ error: { type: "GoUsageLimitError" }, metadata: { limitName: "5 hour" } }),
          }),
        })
        expect(
          yield* policy({
            ...input(cause),
            hook: (event) =>
              Effect.sync(() => {
                event.decision = { retry: true, delay: 0 }
              }),
          }),
        ).toMatchObject({ retry: true, delay })
      }
    }),
  )

  it.effect("does not bypass provider retry prohibition for ordinary or five-hour quotas", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      for (const body of [
        undefined,
        JSON.stringify({
          error: { type: "GoUsageLimitError" },
          metadata: { limitName: "5 hour", resetsAt: new Date(now + 3_600_000).toISOString() },
        }),
      ]) {
        const cause = new AIError({
          reason: new AIError.QuotaExceeded({
            message: "do not retry quota",
            body,
            http: new HttpContext({ url: "https://example.test", status: 429, headers: { "x-should-retry": "false" } }),
          }),
        })
        expect(SessionRunnerRetry.isRetryable(cause)).toBe(false)
        expect(yield* decisions(cause, 12)).toEqual(Array(12).fill(false))
        const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_quota_prohibited"))
        const recover = {
          ...input(cause),
          hook: (event: PluginHooks.Domains["session"]["retry"]) =>
            Effect.sync(() => {
              event.decision = { retry: true, delay: 0 }
            }),
        }
        // Preserve the generic hook's single recovery allowance, never an unlimited quota retry.
        expect(yield* policy(recover)).toMatchObject({ retry: true, delay: 1_000 })
        expect(yield* policy(recover)).toEqual({ retry: false })
      }
    }),
  )

  it.effect("caps exponential and retry-after delays at five minutes", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_delay"))
      const cause = new AIError({
        reason: new AIError.Provider({ problem: "internal", message: "internal", retryAfterMs: 360_000 }),
      })
      const delays: number[] = []
      for (let i = 0; i < 12; i++) {
        const result = yield* policy(input(cause))
        if (!result.retry) throw new Error("expected retry")
        delays.push(result.delay)
      }
      expect(delays.every((delay) => delay <= 300_000)).toBe(true)
      expect(delays.every((delay) => delay >= 300_000)).toBe(true)
    }),
  )

  it.effect("uses the default thirty-second cap for local backoff", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_default_max"))
      const delays: number[] = []
      for (let i = 0; i < 12; i++) {
        const result = yield* policy(input(internal))
        if (!result.retry) throw new Error("expected retry")
        delays.push(result.delay)
      }
      expect(delays.every((delay) => delay <= 30_000)).toBe(true)
    }),
  )

  it.effect("uses a configured cap and honors provider retry-after first", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_configured_max"), () =>
        Effect.succeed(1_000),
      )
      const local = yield* policy(input(internal))
      if (!local.retry) throw new Error("expected retry")
      expect(local.delay).toBeLessThanOrEqual(1_000)

      const provider = new AIError({
        reason: new AIError.Provider({ problem: "internal", message: "internal", retryAfterMs: 10_000 }),
      })
      const providerResult = yield* policy(input(provider))
      if (!providerResult.retry) throw new Error("expected retry")
      expect(providerResult.delay).toBe(10_000)
    }),
  )

  it.effect("allows zero to disable local backoff and reads updates on later decisions", () =>
    Effect.gen(function* () {
      const maxDelay = yield* Ref.make(1_000)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_hot_update"), () =>
        Ref.get(maxDelay),
      )
      const initial = yield* policy(input(internal))
      if (!initial.retry) throw new Error("expected retry")
      expect(initial.delay).toBeLessThanOrEqual(1_000)

      yield* Ref.set(maxDelay, 0)
      const updated = yield* policy(input(internal))
      if (!updated.retry) throw new Error("expected retry")
      expect(updated.delay).toBe(0)
    }),
  )

  it.effect("allows a configured cap above the provider hard max", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_above_hard"), () =>
        Effect.succeed(600_000),
      )
      const delays: number[] = []
      for (let i = 0; i < 12; i++) {
        const result = yield* policy(input(internal))
        if (!result.retry) throw new Error("expected retry")
        delays.push(result.delay)
      }
      expect(delays).toHaveLength(12)
      // Jittered exponential gaps grow past the five-minute hard max until the configured cap clamps them.
      for (const [index, delay] of delays.entries()) {
        if (index < 9) expect(delay).toBeGreaterThanOrEqual(2_000 * 2 ** index * 0.8)
        else expect(delay).toBe(600_000)
      }
    }),
  )

  it.effect("shows hooks finite capped delays on the provider retry-after path", () =>
    Effect.gen(function* () {
      const proposed: number[] = []
      const cause = new AIError({
        reason: new AIError.Provider({ problem: "internal", message: "internal", retryAfterMs: 1_000 }),
      })
      const hook = (event: PluginHooks.Domains["session"]["retry"]) => {
        proposed.push(event.decision.retry ? event.decision.delay : 0)
        return Effect.void
      }
      const decide = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_hook_cap"))
      for (let i = 0; i < 24; i++) {
        const result = yield* decide({ ...input(cause), hook })
        if (!result.retry) throw new Error("expected retry")
      }
      // After ~19 attempts the raw exponential schedule exceeds the hard max; the hook must
      // still observe finite values capped at five minutes.
      expect(proposed).toHaveLength(24)
      for (const delay of proposed) {
        expect(Number.isFinite(delay)).toBe(true)
        expect(delay).toBeLessThanOrEqual(300_000)
      }
    }),
  )

  it.effect("restores retry after a hook rejects an eligible failure", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_hook"))
      const quota = internal
      const result = yield* policy({
        ...input(quota),
        hook: (event) =>
          Effect.sync(() => {
            event.decision = { retry: false }
          }),
      })
      expect(result.retry).toBe(true)
    }),
  )

  it.effect("enforces the retry-after floor when a hook shortens the delay", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry_floor"))
      const cause = new AIError({
        reason: new AIError.RateLimit({ message: "rate limited", retryAfterMs: 5_000 }),
      })
      const result = yield* policy({
        ...input(cause),
        hook: (event) =>
          Effect.sync(() => {
            event.decision = { retry: true, delay: 0 }
          }),
      })
      if (!result.retry) throw new Error("expected retry")
      expect(result.delay).toBeGreaterThanOrEqual(5_000)
      expect(result.delay).toBeLessThanOrEqual(300_000)
    }),
  )

  it.effect("allows one explicit recovery for a permanent failure and then stops", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_permanent"))
      const failure = new AIError({
        reason: new AIError.Authentication({
          message: "Unauthorized",
          http: { url: "https://example.test", status: 401, headers: {} },
        }),
      })
      const recover = {
        ...input(failure),
        hook: (event: PluginHooks.Domains["session"]["retry"]) =>
          Effect.sync(() => {
            event.decision = { retry: true, delay: 0 }
          }),
        retry: false,
      }
      const recovered = yield* policy(recover)
      expect(recovered.retry).toBe(true)
      expect(recovered.delay).toBeGreaterThanOrEqual(1_000)
      expect(yield* policy(recover)).toEqual({ retry: false })
    }),
  )

  it.effect("does not promote an accepted non-read transport failure", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_accepted_write"))
      const accepted = new AIError({
        reason: new AIError.Network({
          message: "accepted write failed",
          transport: "websocket",
          operation: "write",
          delivery: "accepted",
        }),
      })
      const hook = (event: PluginHooks.Domains["session"]["retry"]) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 0 }
        })

      expect(yield* policy({ ...input(accepted), hook })).toEqual({ retry: false })

      const permanent = new AIError({ reason: new AIError.Authentication({ message: "Unauthorized" }) })
      expect(yield* policy({ ...input(permanent), hook })).toMatchObject({ retry: true })
    }),
  )

  // The fork's policy has no attempt allowance: an unreachable host keeps retrying with gaps
  // clamped by the local backoff cap, so verify a bounded window instead of waiting for a stop.
  it.effect("keeps retrying an unreachable host with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const delays: number[] = []
      for (let index = 0; index < 150; index++) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) throw new Error("unreachable host must keep retrying")
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
    }),
  )

  it.effect("keeps a refused connection retrying with transient failures", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("doesn't retry a certificate failure even when the transport marks it retryable", () =>
    Effect.gen(function* () {
      expect(certificate.isRetryable).toBe(true)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* policy({ ...input(certificate), retry: true })).retry).toBe(false)
    }),
  )

  it.effect("keeps retrying transient errors after an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 11; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual(Array(11).fill(true))
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })

  test("explains the stale trust store on a certificate failure", () => {
    expect(toSessionError(certificate).message).toContain("opencode service restart")
  })
})
