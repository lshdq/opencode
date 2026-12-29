import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Duration, Effect, Redacted, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomBytes } from "node:crypto"
import { Env } from "../env"
import { selfCommand } from "../util/process"
import { remoteClient } from "./remote-control"

const Ready = Schema.Struct({ url: Schema.String })
const decodeReady = Schema.decodeUnknownPromise(Schema.fromJsonString(Ready))

type Options = {
  readonly command?: ReadonlyArray<string>
  readonly remote?: Env.Remote
  /** How long to wait for the server's ready line before giving up. */
  readonly readyTimeout?: Duration.Input
}

const startupDirectory = process.cwd()

function command(password: string, options: Options) {
  const [executable, ...args] = options.command ?? [...selfCommand(), "serve"]
  if (!executable) throw new Error("Failed to resolve standalone server command")
  return ChildProcess.make(executable, [...args, "--stdio", "--port", "0"], {
    cwd: startupDirectory,
    // Don't merge the caller's credentials back in, including case variants on Windows.
    env: {
      ...Env.session(),
      OPENCODE_PASSWORD: Redacted.make(password),
      OPENCODE_REMOTE_PASSWORD: options.remote?.password,
    },
    extendEnv: false,
    // The server treats EOF on this pipe as the end of its ownership lease.
    // The OS closes it even when the TUI is killed before Effect finalizers run.
    stdin: { stream: "pipe", endOnDone: false },
    stderr: process.env.OPENCODE_PRINT_LOGS === "1" ? "inherit" : "ignore",
    killSignal: "SIGTERM",
    forceKillAfter: "3 seconds",
  })
}

const makeEndpoint = Effect.fn("cli.standalone.endpoint")(
  function* (options: Options) {
    const password = randomBytes(32).toString("base64url")
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const proc = yield* spawner.spawn(command(password, options))
    const remote = options.remote
      ? yield* remoteClient((line) => Stream.make(line).pipe(Stream.encodeText, Stream.run(proc.stdin)))
      : undefined
    const readyLine = yield* Deferred.make<string, Error>()
    // Keep draining stdout after readiness so later server writes cannot hit EPIPE.
    yield* proc.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.zipWithIndex,
      Stream.runForEach(([line, index]) =>
        index === 0 ? Effect.asVoid(Deferred.succeed(readyLine, line)) : Effect.sync(() => remote?.receive(line)),
      ),
      Effect.ensuring(Deferred.fail(readyLine, new Error("Standalone server exited before reporting readiness"))),
      Effect.ensuring(Effect.sync(() => remote?.close())),
      Effect.forkScoped,
    )
    // A child that stalls without exiting would otherwise leave the caller waiting forever.
    const timeout = Duration.fromInputUnsafe(options.readyTimeout ?? "60 seconds")
    const output = yield* Deferred.await(readyLine).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new Error(
              `Standalone server did not report readiness within ${Duration.format(timeout)}; ` +
                "set OPENCODE_PRINT_LOGS=1 to see its logs",
            ),
          ),
      }),
    )
    const ready = yield* Effect.tryPromise(() => decodeReady(output))
    // Registered last so the reader is still live for the stop acknowledgement. On Windows
    // releasing the spawner immediately terminates the process tree rather than delivering SIGTERM.
    if (remote)
      yield* Effect.addFinalizer(() =>
        Effect.tryPromise(() => remote.control.stop()).pipe(Effect.timeoutOption("5 seconds"), Effect.ignore),
      )
    return {
      url: ready.url,
      remote: remote?.control,
      auth: { type: "basic" as const, username: "opencode", password },
      pid: proc.pid,
      exited: proc.exitCode,
    }
  },
  Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)),
)

export function start(options: Options = {}) {
  return makeEndpoint(options)
}

export * as Standalone from "./standalone"
