import { Config, Context, Redacted } from "effect"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// The opencode server password: sent by clients connecting to an explicit
// --server, and adopted by a manually run or standalone server. The legacy
// name is still honored.
export const password = Config.Redacted("OPENCODE_PASSWORD").pipe(
  Config.orElse(() => Config.Redacted("OPENCODE_SERVER_PASSWORD")),
  Config.withDefault(undefined),
)

export type Remote = { readonly password: Redacted.Redacted | undefined }
export const Remote = Context.Reference<Remote | undefined>("@opencode/cli/Env/Remote", {
  defaultValue: () => undefined,
})

const remoteKey = "OPENCODE_REMOTE_PASSWORD"

export function isRemotePassword(key: string) {
  const name = key.toUpperCase()
  return name === remoteKey || name.startsWith(remoteKey + "_")
}

let guardPending =
  process.platform === "win32" && typeof Bun !== "undefined" && Object.keys(process.env).some(isRemotePassword)

// Never consult the retired per-profile variables, but keep them out of all child processes.
export function captureRemote(): Remote {
  const keys = Object.keys(process.env).filter(isRemotePassword)
  const key = process.platform === "win32" ? keys.find((key) => key.toUpperCase() === remoteKey) : remoteKey
  const value = key === undefined ? undefined : process.env[key]
  for (const name of keys) delete process.env[name]
  if (guardPending) {
    guardImplicitSpawns()
    guardPending = false
  }
  return { password: value === undefined ? undefined : Redacted.make(value) }
}

// Bun 1.4.4 on Windows implicitly inherits the original environment, even after
// deletion from process.env. Plugins can call either overload of either API.
function guardImplicitSpawns() {
  const inherited = Object.entries(session()).filter(([key]) => !/^(OSC7577_TOKEN|OPENCODE_PTY_HANDOFF)$/i.test(key))
  const handler = {
    apply(target: typeof Bun.spawn | typeof Bun.spawnSync, receiver: unknown, args: unknown[]) {
      const index = Array.isArray(args[0]) ? 1 : 0
      const options = args[index]
      if (options == null || (typeof options === "object" && (!("env" in options) || options.env == null))) {
        // Don't restore cleared secrets or start exporting values added after startup.
        const env = Object.fromEntries(inherited.filter(([key, value]) => process.env[key] === value))
        args[index] = { ...options, env }
      }
      // oxlint-disable-next-line no-restricted-globals -- Forward both Bun spawn overloads with the proxy's original receiver.
      return Reflect.apply(target, receiver, args)
    },
  }
  Object.assign(Bun, {
    spawn: new Proxy(Bun.spawn, handler),
    spawnSync: new Proxy(Bun.spawnSync, handler),
  })
}

export function session() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        entry[0].toUpperCase() !== "OPENCODE_PASSWORD" &&
        entry[0].toUpperCase() !== "OPENCODE_SERVER_PASSWORD" &&
        !isRemotePassword(entry[0]),
    ),
  )
}

export * as Env from "./env"
