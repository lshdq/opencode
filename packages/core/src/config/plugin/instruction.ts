export * as ConfigInstructionPlugin from "./instruction.js"

import { define } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Document } from "@opencode/schema/config"
import { dirname, isAbsolute, join, resolve, sep } from "path"
import { containsDirectory } from "@opencode/util/path"
import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import { Effect, FiberMap, PlatformError, PubSub, Result, Semaphore, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

import { Environment } from "../../environment/index.js"
import { Watcher } from "../../filesystem/watcher.js"
import { Config } from "../../config.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Instructions } from "../../instructions/index.js"
import { Location } from "../../location.js"
import { SessionInstructions } from "../../session/instructions.js"

const decoder = new TextDecoder()

type Loaded =
  | { readonly type: "available"; readonly files: InstructionDiscovery.File[] }
  | { readonly type: "unavailable" }

export const Plugin = define({
  id: "opencode.config.instruction",
  effect: Effect.fn(function* (ctx) {
    const discovery = yield* InstructionDiscovery.Service
    yield* Effect.gen(function* () {
      const config = yield* Config.Service
      const environment = yield* Environment.Service
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const location = yield* Location.Service
      const watcher = yield* Watcher.Service
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const changes = yield* PubSub.sliding<string>(1)
      const lock = Semaphore.makeUnsafe(1)
      const rules = environment.path
      const start = environment.local ? yield* fs.resolve(location.directory) : location.directory
      const root = environment.local ? yield* fs.resolve(location.project.directory) : location.project.directory
      const home = environment.available ? yield* fs.resolve(global.home) : undefined
      // Non-local locations (remote workspaces, bare workerd) skip the eager project walk and host
      // watchers here; SessionCwdInstructions loads remote workspace instructions lazily per step.
      const project = environment.local && discovery.project && containsDirectory(root, start)
      const stop = home !== undefined && containsDirectory(home, start) ? home : root
      const names = InstructionDiscovery.filenames(discovery)
      // ~/.claude/CLAUDE.md stands in for the global AGENTS.md when it is missing.
      const globalFiles =
        home !== undefined
          ? [
              yield* fs.resolve(join(global.config, "AGENTS.md")),
              ...(discovery.claude ? [yield* fs.resolve(join(home, ".claude", "CLAUDE.md"))] : []),
            ]
          : []
      const loaded: { current: Loaded; configured: boolean } = {
        current: { type: "available", files: [] },
        configured: false,
      }
      const fixed = yield* FiberMap.make<string>()
      const configured = yield* FiberMap.make<string>()
      const remote = new Map<string, InstructionDiscovery.File>()
      let matched = new Map<string, string[]>()

      const publish = (update: Watcher.Update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid)
      const watch = (path: string, type: "file" | "directory", fibers: typeof fixed) =>
        watcher
          .subscribe({ path, type })
          .pipe(
            Effect.flatMap(Stream.runForEach(publish)),
            FiberMap.run(fibers, `${type}:${path}`, { onlyIfMissing: true, startImmediately: true }),
          )
      // The ancestor walk can reach the global file when the location sits
      // beneath the global config dir; global: false excludes it there too.
      const candidates = environment.local
        ? [
            ...(discovery.global ? globalFiles : []),
            ...(project
              ? SessionInstructions.ancestors(start, stop, rules)
                  .flatMap((directory) => names.map((name) => rules.join(directory, name)))
                  .filter((file) => discovery.global || !globalFiles.includes(file))
              : []),
          ]
        : []
      for (const path of new Set(candidates)) {
        yield* watch(path, "file", fixed)
      }

      // Host-local global and configured files live on this server, never inside a remote workspace sandbox.
      const readHost = (filepath: string) =>
        environment.local ? SessionInstructions.readFile(environment, filepath) : readHostFile(fs, filepath)

      const globalSource = Effect.fn("ConfigInstructionPlugin.globalSource")(function* () {
        if (!discovery.global || globalFiles.length === 0) return []
        const outcomes = yield* Effect.forEach(globalFiles, readHost, { concurrency: "unbounded" })
        const found = outcomes.find((outcome) => outcome !== undefined)
        return found instanceof InstructionDiscovery.File ? [found] : found === undefined ? [] : found
      })

      const projectSource = Effect.fn("ConfigInstructionPlugin.projectSource")(function* () {
        if (!project) return []
        const discovered = yield* SessionInstructions.discoverUp({
          environment,
          start,
          stop,
          names,
          exclude: discovery.global ? undefined : new Set(globalFiles),
        })
        return discovered.unavailable ? Instructions.unavailable : discovered.files
      })

      const configSource = Effect.fn("ConfigInstructionPlugin.configSource")(function* () {
        const entries = (yield* config.entries()).filter(
          (entry): entry is Document =>
            entry.type === "document" &&
            (discovery.project ||
              !entry.path ||
              !FSUtil.contains(root, entry.path) ||
              FSUtil.contains(global.config, entry.path)),
        )
        const patterns = [...new Set(entries.flatMap((entry) => entry.info.instructions ?? []))].map((pattern) => {
          if (pattern.startsWith("https://") || pattern.startsWith("http://"))
            return { type: "remote" as const, pattern }
          const input = pattern.startsWith("~/") ? join(global.home, pattern.slice(2)) : pattern
          const absolute = isAbsolute(input)
          // Absolute directory globs start from their literal ancestor; relative patterns walk upward.
          const parts = absolute ? dirname(input).split(/[/\\]/) : []
          const wildcard = parts.findIndex((part) => /[*?\[\]{}]/.test(part))
          const directory = wildcard < 0 ? dirname(input) : resolve(parts.slice(0, wildcard).join("/") + "/")
          const directories = !environment.available
            ? []
            : absolute
              ? [directory]
              : project
                ? SessionInstructions.ancestors(start, root, rules)
                : !discovery.project || (!environment.local && discovery.global)
                  ? [global.config]
                  : []
          return {
            type: "local" as const,
            pattern,
            glob: (absolute ? input.slice(directory.length).replace(/^[/\\]+/, "") : input).replaceAll(sep, "/"),
            directories,
          }
        })
        loaded.configured = patterns.length > 0
        const urls = new Set(patterns.filter((source) => source.type === "remote").map((source) => source.pattern))
        for (const key of remote.keys()) if (!urls.has(key)) remote.delete(key)
        const files: InstructionDiscovery.File[] = []
        const plan = new Map<string, { path: string; type: "file" | "directory" }>()
        for (const source of patterns) {
          if (!environment.local || source.type !== "local") continue
          for (const directory of source.directories) {
            const target = resolve(directory, source.glob)
            const wildcard = /[*?\[\]{}]/.test(source.glob)
            // File watches handle literal creation; recursive watches handle new wildcard matches.
            let parent = wildcard ? directory : dirname(target)
            while (FSUtil.contains(directory, parent) && parent !== directory && !(yield* fs.isDir(parent))) {
              parent = dirname(parent)
            }
            if (yield* fs.isDir(parent)) {
              const path = parent === dirname(target) && !wildcard ? target : parent
              const type = parent === dirname(target) && !wildcard ? "file" : "directory"
              plan.set(`${type}:${path}`, { path, type })
            }
          }
        }
        for (const key of Array.from(configured, ([key]) => key)) {
          if (!plan.has(key)) yield* FiberMap.remove(configured, key)
        }
        for (const target of plan.values()) yield* watch(target.path, target.type, configured)

        const nextMatched = new Map<string, string[]>()
        for (const source of patterns) {
          if (source.type === "remote") {
            const url = URL.canParse(source.pattern) ? new URL(source.pattern) : undefined
            if (!url) return Instructions.unavailable
            url.username = ""
            url.password = ""
            const request = url.toString()
            url.search = ""
            url.hash = ""
            const label = url.toString()
            const content = yield* http.execute(HttpClientRequest.get(request)).pipe(
              Effect.flatMap((response) => response.text),
              Effect.timeout("5 seconds"),
              Effect.catchCause(() =>
                Effect.logWarning("failed to fetch configured instructions", { source: label }).pipe(
                  Effect.as(undefined),
                ),
              ),
            )
            const file =
              content === undefined
                ? remote.get(source.pattern)
                : new InstructionDiscovery.File({
                    path: `instruction-url:sha256:${createHash("sha256").update(source.pattern).digest("hex")}`,
                    label,
                    content,
                  })
            // A known URL can retain its last good copy while local sources change. An unknown
            // unavailable URL still preserves previously admitted rules instead of silently dropping them.
            if (!file) return Instructions.unavailable
            remote.set(source.pattern, file)
            files.push(file)
            continue
          }

          for (const directory of source.directories) {
            const matches = yield* fs.scanChecked(source.glob, {
              cwd: directory,
              absolute: true,
              include: "file",
              dot: true,
            })
            const bucket = `${source.pattern}\u0000${directory}`
            const paths = yield* Effect.forEach(matches.toSorted(), fs.resolve)
            // npm glob suppresses readdir errors. A missing former match is not a deletion
            // unless the file is absent AND its containing directory is traversable (or gone).
            for (const previous of matched.get(bucket) ?? []) {
              if (paths.includes(previous)) continue
              const exists = yield* fs.stat(previous).pipe(
                Effect.as(true),
                Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
              )
              if (exists) return Instructions.unavailable
              const directoryExists = yield* fs.stat(dirname(previous)).pipe(
                Effect.as(true),
                Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
              )
              if (directoryExists) yield* fs.scanChecked("*", { cwd: dirname(previous), include: "all", dot: true })
            }
            nextMatched.set(bucket, paths)
            for (const path of paths) {
              const file = yield* readHost(path)
              if (file === Instructions.unavailable) return Instructions.unavailable
              if (file instanceof InstructionDiscovery.File) {
                files.push(file)
                continue
              }
              // A vanished or unreadable match might be mid-save; only skip known oversized files.
              const info = yield* Effect.result(fs.stat(path))
              if (Result.isFailure(info) || info.success.size <= BigInt(SessionInstructions.MAX_BYTES))
                return Instructions.unavailable
            }
          }
        }
        matched = nextMatched
        return files
      })

      const isolate = <A, E, R>(source: string, effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.catchCause(() =>
            Effect.logWarning("failed to load instruction source", { source }).pipe(
              Effect.as(Instructions.unavailable),
            ),
          ),
        )

      const refresh = Effect.fn("ConfigInstructionPlugin.refresh")(
        function* (file?: string) {
          const sources = yield* Effect.all({
            global: isolate("global", globalSource()),
            project: isolate("project", projectSource()),
            config: isolate("config", configSource()),
          })
          const next: Loaded =
            Array.isArray(sources.global) && Array.isArray(sources.project) && Array.isArray(sources.config)
              ? {
                  type: "available",
                  files: Array.from(
                    new Map(
                      [...sources.global, ...sources.project, ...sources.config].map((item) => [item.path, item]),
                    ).values(),
                  ),
                }
              : { type: "unavailable" }
          if (!isDeepStrictEqual(next, loaded.current)) {
            loaded.current = next
            yield* discovery.reload()
          }
          if (!file) return
          yield* Effect.logDebug("instructions rescanned", {
            file,
            instructions:
              loaded.current.type === "available" ? loaded.current.files.map((item) => item.path) : "unavailable",
          })
        },
        (effect, ..._args: [file?: string]) => lock.withPermit(effect),
      )

      // Editor saves arrive as bursts of watcher events; settle before rescanning once. Subscribe
      // before debouncing so no update slips through while the debounce starts its pull.
      const updates = yield* PubSub.subscribe(changes)
      yield* Stream.fromSubscription(updates).pipe(
        Stream.debounce("100 millis"),
        Stream.runForEach((file) => refresh(file)),
        Effect.forkScoped({ startImmediately: true }),
      )
      // Subscribe before the first config read so an update in between still triggers a reload.
      yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
        Stream.runForEach(() => refresh("config.updated")),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* refresh()
      yield* discovery.transform((editor) => {
        if (loaded.current.type === "unavailable") {
          editor.unavailable()
          return
        }
        for (const file of loaded.current.files) editor.add(file)
      })
      yield* discovery.onLoad(() => (loaded.configured ? refresh() : Effect.void))
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to activate instruction source", { cause }).pipe(
          Effect.andThen(discovery.transform((editor) => editor.unavailable())),
          Effect.asVoid,
        ),
      ),
    )
  }),
})

const readHostFile = Effect.fn("ConfigInstructionPlugin.readHostFile")(function* (
  fs: FSUtil.Interface,
  filepath: string,
) {
  const info = yield* Effect.result(fs.stat(filepath))
  if (Result.isFailure(info)) return isMissingOrDenied(info.failure) ? undefined : Instructions.unavailable
  if (info.success.type !== "File" || info.success.size > BigInt(SessionInstructions.MAX_BYTES)) return undefined
  const bytes = yield* Effect.result(
    Stream.mkUint8Array(fs.stream(filepath, { bytesToRead: SessionInstructions.MAX_BYTES + 1 })),
  )
  if (Result.isFailure(bytes)) return isMissingOrDenied(bytes.failure) ? undefined : Instructions.unavailable
  if (bytes.success.byteLength > SessionInstructions.MAX_BYTES) return undefined
  return new InstructionDiscovery.File({ path: filepath, content: decoder.decode(bytes.success) })
})

function isMissingOrDenied(error: PlatformError.PlatformError) {
  if (error.reason._tag === "NotFound" || FSUtil.isAccessDenied(error)) return true
  const cause = error.reason.cause
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause.code === "ENOTDIR" || cause.code === "EISDIR")
  )
}
