import { Option, Schema } from "effect"
import { getNodeValue, parseTree, type ParseError } from "jsonc-parser"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import type { RemoteProfile } from "./remote-control"

const prefix = "OPENCODE_REMOTE_PASSWORD_"

// Called once, before the stdio server and any of its tools can inherit these credentials.
export function capturePasswords(): ReadonlyMap<string, string> {
  const passwords = new Map<string, string>()
  for (const key of Object.keys(process.env)) {
    if (!key.toUpperCase().startsWith(prefix)) continue
    const value = process.env[key]
    if (value !== undefined) passwords.set(key, value)
    delete process.env[key]
  }
  return passwords
}

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    profiles: Schema.Record(
      Schema.String,
      Schema.Struct({
        ssh: Schema.String,
        port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65_535)),
        password: Schema.String,
      }),
    ),
  }),
)

export async function profiles(directory: string) {
  const text = await readFile(path.join(directory, "remote.jsonc"), "utf8").catch(() => {
    throw new Error("Cannot read remote.jsonc. Create it in the global OpenCode config directory.")
  })
  const errors: ParseError[] = []
  const tree = parseTree(text.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true })
  if (!tree || errors.length) throw new Error("Invalid JSONC in remote.jsonc.")
  // Parser and schema diagnostics may contain a mistakenly pasted password.
  const config = decode(getNodeValue(tree))
  if (Option.isNone(config)) throw new Error("Expected profiles with ssh, port (1–65535) and password in remote.jsonc.")
  return Object.entries(config.value.profiles).map(([name, entry]) => {
    if (!name.trim() || name !== name.trim() || /[\p{Cc}\p{Cf}]/u.test(name))
      throw new Error("Invalid profile name in remote.jsonc.")
    // Also used verbatim in the command copied by the TUI. Accept aliases, not SSH options or shell syntax.
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(entry.ssh))
      throw new Error("Invalid SSH alias in remote.jsonc. Use a Host alias from your SSH config.")
    const reference = /^\{env:(OPENCODE_REMOTE_PASSWORD_[A-Za-z0-9_]+)\}$/.exec(entry.password)
    if (!reference)
      throw new Error("Use a password reference such as {env:OPENCODE_REMOTE_PASSWORD_1} in remote.jsonc.")
    const profile: RemoteProfile = { name, ssh: entry.ssh, port: entry.port }
    return { profile, key: reference[1] }
  })
}

export async function select(directory: string, name: string, passwords: ReadonlyMap<string, string>) {
  const entry = (await profiles(directory)).find((item) => item.profile.name === name)
  if (!entry) throw new Error("Profile not found in remote.jsonc.")
  const password = passwords.get(entry.key)
  if (!password?.trim())
    throw new Error("Set the profile's OPENCODE_REMOTE_PASSWORD_… variable before starting OpenCode.")
  return { profile: entry.profile, passwordDigest: createHash("sha256").update(password, "utf8").digest("hex") }
}
