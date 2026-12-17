import { expect, test } from "bun:test"
import { Effect, Redacted } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { withEnv } from "../../core/test/fixture/env"
import { it } from "../../core/test/lib/effect"
import { Env } from "../src/env"
import { Standalone } from "../src/services/standalone"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

it.effect("session environments omit server and remote credentials", () =>
  withEnv(
    {
      OPENCODE_PASSWORD: "password",
      OPENCODE_SERVER_PASSWORD: "legacy",
      OPENCODE_REMOTE_PASSWORD: "fixed",
      opencode_remote_password_2: "retired",
      OPENCODE_REMOTE_PASSWORDLESS: "included",
    },
    () =>
      Effect.sync(() => {
        const environment = Env.session()
        expect(environment.OPENCODE_PASSWORD).toBeUndefined()
        expect(environment.OPENCODE_SERVER_PASSWORD).toBeUndefined()
        expect(environment.OPENCODE_REMOTE_PASSWORDLESS).toBe("included")
        expect(Object.keys(environment).filter((name) => /^OPENCODE_REMOTE_PASSWORD(?:_|$)/i.test(name))).toEqual([])
      }),
  ),
)

it.live("only a TUI standalone child receives the captured remote credential, never inherited overrides", () =>
  withEnv(
    {
      OPENCODE_PASSWORD: "caller",
      OPENCODE_SERVER_PASSWORD: "legacy",
      OPENCODE_REMOTE_PASSWORD: "changed after capture",
      OPENCODE_REMOTE_PASSWORD_1: "retired",
    },
    () =>
      Effect.gen(function* () {
        // Report only an exit code, never the inherited values. Exercise the actual spawner, not its options.
        const probe = `
          const env = process.env
          console.log(JSON.stringify({ url: "http://127.0.0.1" }))
          if (!env.OPENCODE_PASSWORD || env.OPENCODE_PASSWORD === "caller" || env.OPENCODE_SERVER_PASSWORD) process.exitCode = 1
          if (Object.keys(env).some(key => /^OPENCODE_REMOTE_PASSWORD_/i.test(key))) process.exitCode = 2
          const expected = process.argv[1] === "tui" ? " captured " : undefined
          if (env.OPENCODE_REMOTE_PASSWORD !== expected) process.exitCode = 3
        `
        for (const mode of ["tui", "other"]) {
          const child = yield* Standalone.start({
            command: [process.execPath, "-e", probe, "--", mode],
            remote: mode === "tui" ? { password: Redacted.make(" captured ") } : undefined,
          })
          expect(yield* child.exited).toBe(ChildProcessSpawner.ExitCode(0))
        }
      }),
  ),
)

test("only the fixed startup value is captured and implicit Bun spawns cannot recover credentials", async () => {
  // The stale environment belongs to the Bun process itself. Exercise both generations
  // outside the test runner, using exit codes rather than printing any environment values.
  await using root = await tmpdir()
  const tool = `
    const env = process.env
    if (env.EXPLICIT) {
      if (env.OPENCODE_REMOTE_PASSWORD !== "explicit" || env.KEEP) process.exitCode = 1
    } else if (env.KEEP !== "ok" || env.ADDED || env.REMOVED || env.OPENCODE_PASSWORD || env.OPENCODE_SERVER_PASSWORD ||
      Object.keys(env).some(key => /^OPENCODE_REMOTE_PASSWORD(?:_|$)/i.test(key))) process.exitCode = 2
  `
  const probe = `
    import { Redacted } from "effect"
    import { Env } from "./src/env"
    const mode = process.argv[1]
    const original = [Bun.spawn, Bun.spawnSync]
    const remote = Env.captureRemote()
    const secret = " fixed test password "
    if ((remote.password && Redacted.value(remote.password)) !== (mode === "fixed" ? secret : undefined))
      throw new Error("wrong credential")
    if (JSON.stringify(remote).includes(secret)) throw new Error("not redacted")
    if (Object.keys(process.env).some(key => /^OPENCODE_REMOTE_PASSWORD(?:_|$)/i.test(key))) throw new Error("not cleared")
    const guarded = [Bun.spawn, Bun.spawnSync]
    process.env.OPENCODE_REMOTE_PASSWORD = "later"
    Env.captureRemote()
    if (guarded[0] !== Bun.spawn || guarded[1] !== Bun.spawnSync) throw new Error("reinstalled")
    if (mode === "clean" || process.platform !== "win32") {
      if (original[0] !== Bun.spawn || original[1] !== Bun.spawnSync) throw new Error("unexpected hook")
    } else {
      process.env.ADDED = "private"
      delete process.env.REMOVED
      const cmd = [process.execPath, "-e", ${JSON.stringify(tool)}]
      const options = Object.freeze({ cmd, env: undefined })
      const env = { EXPLICIT: "yes", OPENCODE_REMOTE_PASSWORD: "explicit" }
      const codes = [Bun.spawnSync(cmd).exitCode]
      if (mode === "fixed") codes.push(
        Bun.spawnSync(options).exitCode,
        await Bun.spawn(cmd, {}).exited,
        await Bun.spawn({ cmd }).exited,
        Bun.spawnSync(cmd, { env }).exitCode,
        await Bun.spawn({ cmd, env }).exited,
      )
      if (codes.some(code => code !== 0)) throw new Error("child statuses: " + codes)
    }
  `
  for (const mode of ["clean", "retired", "fixed"]) {
    const child = Bun.spawn([process.execPath, "-e", probe, "--", mode], {
      env: isolatedEnv(root.path, {
        KEEP: "ok",
        REMOVED: "private",
        OPENCODE_PASSWORD: "lease",
        OPENCODE_SERVER_PASSWORD: "legacy",
        [process.platform === "win32" ? "Opencode_Remote_Password" : "OPENCODE_REMOTE_PASSWORD"]:
          mode === "fixed" ? " fixed test password " : undefined,
        opencode_remote_password_old: mode === "retired" ? "retired" : undefined,
      }),
      stderr: "pipe",
    })
    expect(await new Response(child.stderr).text()).toBe("")
    expect(await child.exited).toBe(0)
  }
})
