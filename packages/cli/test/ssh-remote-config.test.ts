import { expect, test } from "bun:test"
import { Context, Effect, Logger, Redacted } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { createRemote } from "../src/services/ssh-remote"
import { profiles, select } from "../src/services/ssh-remote-config"
import { tmpdir } from "./fixture/tmpdir"

const profile = { ssh: "my-server", port: 14096 }
const secret = " 工作: test password "

test("profiles share the original password without exposing it or its digest to the menu", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "remote.jsonc")
  const second = { ssh: "other-server", port: 14097 }
  const denied = Promise.withResolvers<void>()
  const states: unknown[] = []
  const password = Redacted.make(secret)
  const credentials: string[] = []
  const logs: unknown[] = []
  const logger = Logger.make((entry) => logs.push(entry.message))
  const remote = createRemote({
    context: Context.make(Logger.CurrentLoggers, new Set([logger])),
    directory: root.path,
    port: 51512,
    password,
    lease: {
      check: Effect.fail(new Error("policy detail " + secret)),
      enable: ({ passwordDigest }) => {
        credentials.push(passwordDigest)
        return Effect.void
      },
      disable: () => Effect.void,
      revoked: () => Effect.never,
    },
    notify: (state) => {
      states.push(state)
      if (state.phase === "error" && state.profile) denied.resolve()
    },
  })
  await expect(remote.list()).rejects.toThrow("remote.jsonc")
  await Bun.write(
    file,
    `\uFEFF{// global profiles\n"profiles":{"工作1":${JSON.stringify(profile)},"工作2":${JSON.stringify(second)},}}`,
  )
  expect(await remote.list()).toEqual([
    { name: "工作1", ssh: "my-server", port: 14096 },
    { name: "工作2", ssh: "other-server", port: 14097 },
  ])
  const digest = createHash("sha256").update(secret, "utf8").digest("hex")
  for (const name of ["工作1", "工作2"]) {
    const selected = await select(root.path, name, password)
    expect(selected.profile.name).toBe(name)
    expect(selected.passwordDigest).toBe(digest)
  }
  await remote.start("工作1")
  await denied.promise
  await remote.stop()
  expect(credentials).toEqual([])
  expect(logs).toEqual([["SSH remote tunnel failed", { failure: "policy" }]])
  expect(states.at(-2)).toMatchObject({ phase: "error", message: expect.stringContaining("policy") })
  expect(JSON.stringify(states)).not.toContain(secret)
  expect(JSON.stringify(states)).not.toContain(digest)
  expect(states.at(-1)).toEqual({ phase: "off" })
})

test("missing and blank passwords allow listing but fail before checking policy or starting SSH", async () => {
  await using root = await tmpdir()
  await Bun.write(path.join(root.path, "remote.jsonc"), JSON.stringify({ profiles: { test: profile } }))
  for (const password of [undefined, Redacted.make(""), Redacted.make(" \t\n ")]) {
    const remote = createRemote({
      context: Context.empty(),
      directory: root.path,
      port: 51512,
      password,
      lease: {
        check: Effect.fail(new Error("unexpected policy check")),
        enable: () => Effect.void,
        disable: () => Effect.void,
        revoked: () => Effect.never,
      },
      notify: () => {},
    })
    expect(await remote.list()).toEqual([{ name: "test", ...profile }])
    await expect(remote.start("test")).rejects.toThrow("Set OPENCODE_REMOTE_PASSWORD before starting OpenCode.")
  }
})

test("every legacy password field requires migration without echoing the value", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "remote.jsonc")
  for (const password of [secret, "{env:OPENCODE_REMOTE_PASSWORD_1}", "{env:HOME}", "", null, false]) {
    await Bun.write(file, JSON.stringify({ profiles: { test: profile, old: { ...profile, password } } }))
    const error = await profiles(root.path).catch((error: Error) => error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/Remove the password field.*OPENCODE_REMOTE_PASSWORD instead/)
    if (typeof password === "string" && password) expect(String(error)).not.toContain(password)
  }
})

test("rejects unsafe SSH aliases, invalid ports and malformed JSONC without echoing input", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "remote.jsonc")
  const invalid = [
    ...["-oProxyCommand=foo", "my-server && test", "x\n", "host;cmd", "user@host", ""].map((ssh) => ({ ssh })),
    ...[0, -1, 1.1, 65536, "4096"].map((port) => ({ port })),
  ]
  for (const text of [
    `{"profiles": {"test":{"password":"${secret}"`,
    ...invalid.map((change) => JSON.stringify({ profiles: { test: { ...profile, ...change } } })),
  ]) {
    await Bun.write(file, text)
    const error = await profiles(root.path).catch((error: Error) => error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).not.toContain(secret)
  }
})
