import { Option, Redacted, Schema } from "effect"
import { getNodeValue, parseTree, type ParseError } from "jsonc-parser"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import type { RemoteProfile } from "./remote-control"

const decode = Schema.decodeUnknownOption(
  Schema.Struct({ profiles: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)) }),
)
const decodeProfile = Schema.decodeUnknownOption(
  Schema.Struct({
    ssh: Schema.String,
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  }),
)

export async function profiles(directory: string): Promise<RemoteProfile[]> {
  const text = await readFile(path.join(directory, "remote.jsonc"), "utf8").catch(() => {
    throw new Error("Cannot read remote.jsonc. Create it in the global OpenCode config directory.")
  })
  const errors: ParseError[] = []
  const tree = parseTree(text.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true })
  if (!tree || errors.length) throw new Error("Invalid JSONC in remote.jsonc.")
  // Parser and schema diagnostics may contain a mistakenly pasted password.
  const config = decode(getNodeValue(tree))
  if (Option.isNone(config)) throw new Error("Expected a profiles object in remote.jsonc.")
  const entries = Object.entries(config.value.profiles)
  // Check presence before decoding strips extra fields. Even a null password needs migration.
  if (entries.some(([, entry]) => Object.hasOwn(entry, "password")))
    throw new Error("Remove the password field from remote.jsonc profiles and set OPENCODE_REMOTE_PASSWORD instead.")
  return entries.map(([name, entry]) => {
    if (!name.trim() || name !== name.trim() || /[\p{Cc}\p{Cf}]/u.test(name))
      throw new Error("Invalid profile name in remote.jsonc.")
    const profile = decodeProfile(entry)
    if (Option.isNone(profile)) throw new Error("Expected ssh and port (1–65535) in remote.jsonc.")
    // Also used verbatim in the command copied by the TUI. Accept aliases, not SSH options or shell syntax.
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(profile.value.ssh))
      throw new Error("Invalid SSH alias in remote.jsonc. Use a Host alias from your SSH config.")
    return { name, ssh: profile.value.ssh, port: profile.value.port }
  })
}

export async function select(directory: string, name: string, credential: Redacted.Redacted | undefined) {
  const profile = (await profiles(directory)).find((item) => item.name === name)
  if (!profile) throw new Error("Profile not found in remote.jsonc.")
  const password = credential && Redacted.value(credential)
  if (!password?.trim()) throw new Error("Set OPENCODE_REMOTE_PASSWORD before starting OpenCode.")
  return { profile, passwordDigest: createHash("sha256").update(password, "utf8").digest("hex") }
}
