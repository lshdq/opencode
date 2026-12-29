import { Cause, type Context, Effect, Fiber, type Redacted } from "effect"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import type { RemoteProfile, RemoteState } from "./remote-control"
import { profiles, select } from "./ssh-remote-config"

type Options = {
  context: Context.Context<never>
  directory: string
  port: number
  password: Redacted.Redacted | undefined
  lease: {
    readonly check: Effect.Effect<void, Error>
    enable(input: { id: string; passwordDigest: string }): Effect.Effect<void, Error>
    disable(id: string): Effect.Effect<void>
    revoked(id: string): Effect.Effect<void>
  }
  notify: (state: RemoteState) => void
}

export function createRemote(input: Options) {
  // Control requests arrive outside Effect. Keep the server logger and clock across the handoff.
  const runFork = Effect.runForkWith(input.context)
  const runPromise = Effect.runPromiseWith(input.context)
  let active: Fiber.Fiber<void> | undefined
  let pending = Promise.resolve()

  // Serialize just the handoff. DNS, authentication, confirmation and reconnects run in the interruptible fiber.
  function change(name?: string) {
    const next = pending.then(async () => {
      if (active) await runPromise(Fiber.interrupt(active))
      active = undefined
      if (name === undefined) return input.notify({ phase: "off" })
      const selected = await select(input.directory, name, input.password).catch((error: Error) => {
        input.notify({ phase: "error", message: error.message })
        throw error
      })
      active = runFork(
        supervise({
          ...selected,
          lease: input.lease,
          notify: input.notify,
          open: () => openSSH(input.directory, selected.profile, input.port),
        }),
      )
    })
    pending = next.catch(() => {})
    return next
  }

  return {
    list: () => profiles(input.directory),
    start: (name: string) => change(name),
    stop: () => change(),
  }
}

const messages = {
  policy: "Remote access denied. Check the server's remote access policy.",
  launch: "Cannot start SSH. Install OpenSSH and check your PATH.",
  config: "SSH failed before confirming the forward. Check the SSH alias and OpenSSH configuration.",
  host: "SSH host key verification failed. Verify the host and its known_hosts entry.",
  auth: "SSH authentication failed. Check the SSH key and agent for this alias.",
  forward: "Remote SSH port unavailable. The port is already in use or forwarding is denied.",
  gateway: "SSH server overrides the loopback address. Set GatewayPorts to no or clientspecified.",
  timeout: "SSH did not confirm the requested remote forward in time.",
  network: "SSH network error.",
}
type Failure = keyof typeof messages

type Session = Pick<Options, "lease" | "notify"> & {
  profile: RemoteProfile
  passwordDigest: string
  open: () => {
    ready: Effect.Effect<"connected" | Failure>
    ended: Effect.Effect<Failure>
    close: Effect.Effect<void>
  }
}

const backoff = [1, 2, 4, 8, 16]

export const supervise = Effect.fnUntraced(function* (session: Session) {
  const profile = session.profile
  let retries = 0
  let recovering = false
  while (true) {
    session.notify({ phase: "connecting", profile })
    const result = yield* attempt(session, recovering).pipe(
      Effect.scoped,
      Effect.catch((failure) => Effect.succeed({ connected: false, failure })),
    )
    if (result.connected) {
      recovering = true
      retries = 0
    }
    const message = messages[result.failure]
    if (!recovering && result.failure !== "network") {
      yield* Effect.logWarning("SSH remote tunnel failed", { failure: result.failure })
      return session.notify({ phase: "error", profile, message })
    }
    const seconds = backoff[retries++] ?? (recovering ? 60 : 30)
    yield* Effect.logWarning("SSH remote tunnel retrying", { failure: result.failure, retrySeconds: seconds })
    session.notify({ phase: "retrying", profile, message: `${message} Retrying in ${seconds}s…` })
    yield* Effect.sleep(seconds * 1000)
  }
})

// Fail closed even if the server cannot load its managed policy.
const policy = Effect.catchCause((cause: Cause.Cause<Error>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail("policy" as const),
)

const attempt = Effect.fnUntraced(function* (session: Session, recovering: boolean) {
  yield* session.lease.check.pipe(policy)
  const ssh = yield* Effect.acquireRelease(
    Effect.try({ try: session.open, catch: () => "launch" as const }),
    (child) => child.close,
  )
  const ready = yield* ssh.ready.pipe(
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.succeed("timeout" as const) }),
  )
  if (ready !== "connected") return { connected: false, failure: ready }

  // The post-confirmation policy check may itself be interrupted by a disconnect. Revoke before
  // closing SSH, even when enable was still running; no credential exists during SSH setup or backoff.
  const id = randomUUID()
  let connected = false
  const access = Effect.gen(function* () {
    yield* session.lease.enable({ id, passwordDigest: session.passwordDigest }).pipe(policy)
    connected = true
    session.notify({ phase: "connected", profile: session.profile })
    if (recovering) yield* Effect.logInfo("SSH remote tunnel recovered")
    yield* session.lease.revoked(id)
    return "policy" as const
  })
  const failure = yield* Effect.raceFirst(access, ssh.ended).pipe(Effect.ensuring(session.lease.disable(id)))
  return { connected, failure }
})

export function sshArgs(profile: RemoteProfile, port: number) {
  const options = [
    "ControlMaster=no",
    "ControlPath=none",
    "ControlPersist=no",
    "ForkAfterAuthentication=no",
    "PermitLocalCommand=no",
    "BatchMode=yes",
    "PreferredAuthentications=publickey",
    "NoHostAuthenticationForLocalhost=no",
    "StrictHostKeyChecking=yes",
    "ExitOnForwardFailure=yes",
    "ConnectTimeout=15",
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
  ]
  return [
    "-v",
    "-N",
    "-T",
    "-a",
    "-x",
    ...options.flatMap((option) => ["-o", option]),
    "-R",
    `127.0.0.1:${profile.port}:127.0.0.1:${port}`,
    "--",
    profile.ssh,
  ]
}

// OpenSSH logs the request before the server has accepted it. Only the reply for this exact pair is proof.
// Never forward stderr to the user or the logs: it can contain banners, SSH config and local identity paths.
export function sshEvent(line: string, remote: number, local: number): "connected" | Failure | undefined {
  if (line === `debug1: remote forward success for: listen 127.0.0.1:${remote}, connect 127.0.0.1:${local}`)
    return "connected"
  if (/overridden by server GatewayPorts/i.test(line)) return "gateway"
  if (/remote (?:port forwarding failed|forward failure)|address already in use/i.test(line)) return "forward"
  if (/host key verification failed|remote host identification has changed/i.test(line)) return "host"
  if (/permission denied \(|authentication failed|too many authentication failures/i.test(line)) return "auth"
  if (
    /could not resolve hostname|connection (?:timed out|refused|closed|reset)|network is unreachable|no route to host|broken pipe|timeout, server/i.test(
      line,
    )
  )
    return "network"
}

function openSSH(directory: string, profile: RemoteProfile, port: number): ReturnType<Session["open"]> {
  const child = spawn("ssh", sshArgs(profile, port), {
    cwd: directory,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OPENCODE_/i.test(key))),
      SSH_ASKPASS_REQUIRE: "never",
      LC_ALL: "C",
    },
  })
  const ready = Promise.withResolvers<"connected" | Failure>()
  const ended = Promise.withResolvers<Failure>()
  const exited = Promise.withResolvers<void>()
  const finish = (reason: Failure) => {
    ready.resolve(reason)
    ended.resolve(reason)
  }
  const running = () => child.pid !== undefined && child.pid > 0 && child.exitCode === null && child.signalCode === null
  let reason: Failure = "config"
  child.on("error", () => {
    if (!child.pid) exited.resolve()
    finish("launch")
  })
  child.once("exit", () => {
    exited.resolve()
    // A proxy can keep stderr open after SSH exits. A confirmed tunnel is already gone at this point.
    ended.resolve("network")
  })
  child.once("close", () => {
    exited.resolve()
    finish(reason)
  })
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity })
  lines.on("error", () => finish("config"))
  lines.on("line", (line) => {
    const event = sshEvent(line, profile.port, port)
    if (!event) return
    // A failed address can be followed by a successful one. Wait for exit before treating it as a disconnect.
    if (event === "network") {
      reason = event
      return
    }
    if (event !== "connected") return finish(event)
    reason = "network"
    if (running()) ready.resolve(event)
  })
  return {
    ready: Effect.promise(() => ready.promise),
    ended: Effect.promise(() => ended.promise),
    close: Effect.promise(async () => {
      // Only signal the process handle this attempt owns. Never use a PID, process group or SSH control socket.
      if (running() && !child.killed) child.kill("SIGKILL")
      await exited.promise
      lines.close()
      child.stderr.destroy()
    }),
  }
}
