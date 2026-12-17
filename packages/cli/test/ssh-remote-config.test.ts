import { expect, test } from "bun:test"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { createRemote } from "../src/services/ssh-remote"
import { capturePasswords, profiles, select } from "../src/services/ssh-remote-config"
import { tmpdir } from "./fixture/tmpdir"

const key = "OPENCODE_REMOTE_PASSWORD_TEST1"
const profile = { ssh: "my-server", port: 14096, password: `{env:${key}}` }
const secret = "工作: test password "

test("capture removes the reserved variables from the server environment", () => {
  const saved = Object.entries(process.env).filter(([name]) =>
    name.toUpperCase().startsWith("OPENCODE_REMOTE_PASSWORD_"),
  )
  try {
    process.env[key] = secret
    const passwords = capturePasswords()
    expect(passwords.get(key)).toBe(secret)
    expect(process.env[key]).toBeUndefined()
  } finally {
    delete process.env[key]
    Object.assign(process.env, Object.fromEntries(saved))
  }
})

test("the menu never receives credentials; only the selected profile needs a password at start", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "remote.jsonc")
  const second = { ...profile, port: 14097, password: "{env:OPENCODE_REMOTE_PASSWORD_TEST2}" }
  const denied = Promise.withResolvers<void>()
  const states: unknown[] = []
  const passwords = new Map([[key, secret]])
  const credentials: string[] = []
  const remote = createRemote({
    directory: root.path,
    port: 51512,
    passwords,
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
    { name: "工作2", ssh: "my-server", port: 14097 },
  ])
  await expect(remote.start("工作2")).rejects.toThrow("OPENCODE_REMOTE_PASSWORD_")
  await expect(select(root.path, "工作1", new Map([[key, "  "]]))).rejects.toThrow("OPENCODE_REMOTE_PASSWORD_")
  const selected = await select(root.path, "工作1", passwords)
  expect(selected.passwordDigest).toBe(createHash("sha256").update(secret, "utf8").digest("hex"))
  await remote.start("工作1")
  await denied.promise
  await remote.stop()
  expect(credentials).toEqual([])
  expect(states.at(-2)).toMatchObject({ phase: "error", message: expect.stringContaining("policy") })
  expect(JSON.stringify(states)).not.toContain(secret)
  expect(JSON.stringify(states)).not.toContain(selected.passwordDigest)
  expect(states.at(-1)).toEqual({ phase: "off" })
})

test("rejects unsafe SSH aliases, invalid ports, malformed JSONC and non-reserved password references without echoing input", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "remote.jsonc")
  const invalid = [
    ...["-oProxyCommand=foo", "my-server && test", "x\n", "host;cmd", "user@host", ""].map((ssh) => ({ ssh })),
    ...[0, -1, 1.1, 65536, "4096"].map((port) => ({ port })),
    ...[secret, "{env:HOME}", "{env:OPENCODE_REMOTE_PASSWORD_}", "", null].map((password) => ({ password })),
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
