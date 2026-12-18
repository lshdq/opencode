import { describe, expect, test } from "bun:test"
import Notifications from "../../../../src/feature-plugins/system/notifications"
import type { OpenCodeEvent, PermissionAsked, SessionInfo } from "@opencode/client"
import type { AttentionNotifyOptions, Context, Route, ToastOptions } from "@opencode/plugin/tui/context"
import { createTuiAttention, scopeTuiAttention } from "../../../../src/attention"
import type { LogTags } from "../../../../src/context/log"

type Session = Pick<SessionInfo, "id" | "title" | "parentID" | "metadata"> & { time?: { archived: number } }

async function setup(
  route: Route = { type: "session", sessionID: "session" },
  initialStatuses: Partial<Record<string, "idle" | "running">> = {},
  temporarilyHiddenSessions: string[] = [],
  withListBySession = true,
  childrenToHydrate: Record<string, string[]> = {},
  blockReconnect = false,
  diagnose = false,
) {
  const notifications: AttentionNotifyOptions[] = []
  const requests: AttentionNotifyOptions[] = []
  const logs: LogTags[] = []
  const pending = new Map<string, { id: string }[]>()
  const toasts: ToastOptions[] = []
  const handlers = new Map<OpenCodeEvent["type"], ((event: OpenCodeEvent) => void)[]>()
  const hiddenFamilies = new Set<string>()
  const hiddenSessions = new Set(temporarilyHiddenSessions)
  const session = (id: string, title?: string, parentID?: string): Session => ({
    id,
    ...(title && { title }),
    ...(parentID && { parentID }),
  })
  const sessions: Record<string, Session> = {
    session: session("session", "Demo session"),
    subagent: session("subagent", "Subagent session", "session"),
    subagent2: session("subagent2", "Second subagent session", "session"),
    nested: session("nested", "Nested subagent session", "subagent"),
    abort: session("abort", "Abort session"),
    timeout: session("timeout", "Timeout session"),
  }
  const shells: Record<
    string,
    { id: string; status: "running" | "exited"; metadata: { sessionID: string }; location: { directory: string }
  }
  > = {}
  const staleShells = new Set<string>()
  const syncLocations: { directory: string }[] = []
  const invalidatedLocations: { directory: string }[] = []
  const sessionSyncs: { sessionID: string; children?: boolean }[] = []
  const invalidatedSessions: string[] = []
  const operations: string[] = []
  const reconnectWaiters: (() => void)[] = []
  const statuses: Record<string, "idle" | "running"> = Object.fromEntries(Object.keys(sessions).map((id) => [id, "idle"]))
  Object.assign(statuses, initialStatuses)

  const listBySession = (sessionID: string) =>
    Object.values(shells).filter((shell) => shell.metadata.sessionID === sessionID)
  const shellData = {
    list: (location?: { directory: string }) =>
      Object.values(shells).filter((shell) => !location || shell.location.directory === location.directory),
    get: (id: string) => shells[id],
    sync: async (location: { directory: string }) => {
      operations.push(`shell.sync:${location.directory}`)
      syncLocations.push(location)
      for (const shellID of staleShells) {
        if (shells[shellID]?.location.directory !== location.directory) continue
        delete shells[shellID]
        staleShells.delete(shellID)
      }
    },
    invalidate: (location?: { directory: string }) => {
      if (location) {
        operations.push(`shell.invalidate:${location.directory}`)
        invalidatedLocations.push(location)
      }
    },
  }
  const shell = withListBySession ? { ...shellData, listBySession } : shellData

  const context = {
    ui: {
      router: { current: () => route },
      toast: { show: (toast: ToastOptions) => toasts.push(toast) },
    },
    location: { directory: "/current" },
    attention: {
      async notify(input: AttentionNotifyOptions) {
        requests.push(input)
        const { diagnostic, ...notification } = input
        notifications.push(notification)
        return { ok: true, notification: true, sound: true }
      },
    },
    data: {
      on: <Type extends OpenCodeEvent["type"]>(
        type: Type,
        handler: (event: Extract<OpenCodeEvent, { type: Type }>) => void,
      ) => {
        const list = handlers.get(type) ?? []
        const wrapped = handler as (event: OpenCodeEvent) => void
        list.push(wrapped)
        handlers.set(type, list)
        return () => {
          handlers.set(
            type,
            (handlers.get(type) ?? []).filter((item) => item !== wrapped),
          )
        }
      },
      session: {
        get: (sessionID: string) => hiddenSessions.has(sessionID) ? undefined : sessions[sessionID],
        family: (sessionID: string) => {
          if (hiddenFamilies.has(sessionID)) return [sessionID]
          return Object.values(sessions)
            .filter((candidate) => !hiddenSessions.has(candidate.id))
            .filter((candidate) => candidate.id === sessionID || candidate.parentID === sessionID)
            .map((candidate) => candidate.id)
        },
        list: () => Object.values(sessions).filter((candidate) => !hiddenSessions.has(candidate.id)),
        status: (sessionID: string) => statuses[sessionID],
        pending: { list: (sessionID: string) => pending.get(sessionID) ?? [] },
        form: { list: () => undefined },
        permission: { list: () => undefined },
        sync: async (sessionID: string, options?: { children?: boolean }) => {
          operations.push(`session.sync:${sessionID}`)
          sessionSyncs.push({ sessionID, children: options?.children })
          if (blockReconnect) await new Promise<void>((resolve) => reconnectWaiters.push(resolve))
          if (!options?.children) return
          for (const childID of childrenToHydrate[sessionID] ?? []) hiddenSessions.delete(childID)
        },
        invalidate: (sessionID: string) => {
          operations.push(`session.invalidate:${sessionID}`)
          invalidatedSessions.push(sessionID)
        },
      },
      shell,
    },
  } as unknown as Context
  const attention = diagnose ? createTuiAttention({
    renderer: { isDestroyed: false, on() {}, off() {}, triggerNotification: () => true },
    config: { attention: { notifications: true, sound: false, volume: 1, sound_pack: "default", sounds: {} } },
    data: context.data,
    log: (_message, tags) => logs.push(tags),
  }) : undefined
  const cleanup = await Notifications.setup(attention
    ? { ...context, attention: scopeTuiAttention(attention, "opencode.notifications") }
    : context)

  return {
    notifications,
    requests,
    logs,
    data: context.data,
    sessions,
    setPending(sessionID: string, ids: string[]) {
      pending.set(sessionID, ids.map((id) => ({ id })))
    },
    toasts,
    emit(event: OpenCodeEvent) {
      if (event.type === "session.created") {
        sessions[event.data.sessionID] = {
          ...session(event.data.sessionID, sessions[event.data.sessionID]?.title, event.data.parentID),
          metadata: event.data.metadata,
        }
      }
      if (event.type === "session.deleted") delete sessions[event.data.sessionID]
      if (event.type === "shell.created") {
        shells[event.data.info.id] = {
          id: event.data.info.id,
          status: event.data.info.status === "running" ? "running" : "exited",
          metadata: { sessionID: String(event.data.info.metadata.sessionID) },
          location: { directory: event.location?.directory ?? "/current" },
        }
      }
      if (event.type === "shell.exited" || event.type === "shell.deleted") delete shells[event.data.id]
      if (event.type === "session.execution.started") statuses[event.data.sessionID] = "running"
      if (
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.interrupted" ||
        event.type === "session.execution.failed"
      ) {
        statuses[event.data.sessionID] = "idle"
      }
      for (const handler of handlers.get(event.type) ?? []) handler(event)
    },
    setStatus(sessionID: string, status: "idle" | "running") {
      statuses[sessionID] = status
    },
    hideFamily(sessionID: string) {
      hiddenFamilies.add(sessionID)
    },
    hideSession(sessionID: string) {
      hiddenSessions.add(sessionID)
    },
    revealSession(sessionID: string) {
      hiddenSessions.delete(sessionID)
    },
    dropShell(shellID: string) {
      staleShells.add(shellID)
    },
    addShell(shellID: string, sessionID: string, directory = "/other") {
      shells[shellID] = {
        id: shellID,
        status: "running",
        metadata: { sessionID },
        location: { directory },
      }
    },
    syncLocations,
    invalidatedLocations,
    sessionSyncs,
    invalidatedSessions,
    operations,
    dispose: async () => {
      await cleanup?.()
      attention?.dispose()
    },
    releaseReconnect() {
      reconnectWaiters.splice(0).forEach((resolve) => resolve())
    },
  }
}

async function settle() {
  await Promise.resolve()
  await Promise.resolve()
}

function form(id: string, sessionID = "session"): Extract<OpenCodeEvent, { type: "form.created" }>["data"]["form"] {
  return {
    id,
    sessionID,
    title: "Input requested",
    fields: [{ key: "authorization", type: "external", url: "https://example.com" }],
  }
}

function permission(id: string, sessionID = "session"): PermissionAsked["data"] {
  return {
    id,
    sessionID,
    action: "edit",
    resources: [],
    metadata: {},
    save: [],
  }
}

let sequence = 0
function durable(sessionID: string): { aggregateID: string; seq: number; version: 1 } {
  return { aggregateID: sessionID, seq: ++sequence, version: 1 }
}

function executionStarted(id: string, sessionID = "session"): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "session.execution.started",
    durable: durable(sessionID),
    data: { sessionID },
  }
}

function executionSucceeded(id: string, sessionID = "session"): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "session.execution.succeeded",
    durable: durable(sessionID),
    data: { sessionID },
  }
}

function executionInterrupted(id: string, sessionID = "session"): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "session.execution.interrupted",
    durable: durable(sessionID),
    data: { sessionID, reason: "user" },
  }
}

function executionFailed(id: string, sessionID = "session"): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "session.execution.failed",
    durable: durable(sessionID),
    data: {
      sessionID,
      error: { type: "unknown", message: "boom" },
    },
  }
}

function sessionCreated(id: string, parentID?: string, metadata?: SessionInfo["metadata"]): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "session.created",
    durable: durable(id),
    data: {
      sessionID: id,
      projectID: "project",
      location: { directory: "/tmp/project" },
      parentID,
      metadata,
      slug: id,
      version: "1",
    },
  }
}

function sessionDeleted(id: string, sessionID: string): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "session.deleted",
    durable: { aggregateID: sessionID, seq: 0, version: 2 },
    data: { sessionID },
  }
}

function shellCreated(id: string, sessionID: string): OpenCodeEvent {
  return shellCreatedAt(id, sessionID, "/current")
}

function shellCreatedAt(id: string, sessionID: string, directory: string): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "shell.created",
    location: { directory },
    data: {
      info: {
        id,
        status: "running",
        command: "sleep 1",
        cwd: "/tmp/project",
        shell: "sh",
        file: "/tmp/shell.log",
        metadata: { sessionID },
        time: { started: 0 },
      },
    },
  }
}

function shellExited(id: string): OpenCodeEvent {
  return {
    id,
    created: 0,
    type: "shell.exited",
    data: { id, status: "exited", exit: 0 },
  }
}

const formNotification: AttentionNotifyOptions = {
  title: "Input requested",
  message: "Input needs response",
  notification: { when: "blurred" },
  sound: { name: "question", when: "always" },
}

const titledFormNotification: AttentionNotifyOptions = {
  ...formNotification,
  title: "Confirm deployment",
}

const globalFormNotification: AttentionNotifyOptions = {
  ...formNotification,
  title: "demo-mcp is requesting input",
}

const permissionNotification: AttentionNotifyOptions = {
  title: "Demo session",
  message: "Permission needs input",
  notification: { when: "blurred" },
  sound: { name: "permission", when: "always" },
}

describe("internal notifications TUI plugin", () => {
  test("shows execution failures as session-scoped toasts without needing an assistant message", async () => {
    const harness = await setup()
    harness.emit(executionStarted("started"))
    harness.emit(executionFailed("failed"))
    harness.emit(executionFailed("duplicate"))
    expect(harness.toasts).toEqual([
      { sessionID: "session", title: "Session failed", message: "boom", variant: "error" },
    ])
    harness.emit(executionStarted("retry"))
    harness.emit(executionFailed("failed-again"))
    expect(harness.toasts).toHaveLength(2)

    harness.emit(executionStarted("free-limit"))
    harness.emit({
      id: "free-limit-failed",
      created: 0,
      type: "session.execution.failed",
      data: {
        sessionID: "session",
        error: { type: "provider.free-limit", message: "Free usage limit reached." },
      },
    } as OpenCodeEvent)
    expect(harness.toasts).toHaveLength(2)
    expect(harness.notifications).toHaveLength(2)

    harness.emit(executionStarted("go-limit"))
    harness.emit({
      id: "go-limit-failed",
      created: 0,
      type: "session.execution.failed",
      data: {
        sessionID: "session",
        error: { type: "provider.go-limit", message: "OpenCode Go usage limit reached." },
      },
    } as OpenCodeEvent)
    expect(harness.toasts).toHaveLength(2)
    expect(harness.notifications).toHaveLength(2)

    harness.emit(executionStarted("go-access"))
    harness.emit({
      id: "go-access-failed",
      created: 0,
      type: "session.execution.failed",
      data: {
        sessionID: "session",
        error: { type: "provider.go-access", message: "OpenCode Go has ended." },
      },
    } as OpenCodeEvent)
    expect(harness.toasts).toHaveLength(2)
    expect(harness.notifications).toHaveLength(2)
  })

  test.each<Route>([{ type: "home" }, { type: "session", sessionID: "other" }])(
    "leaves routing of other sessions' failures to the session-scoped toast (%j)",
    async (route) => {
      const harness = await setup(route)
      harness.emit(executionFailed("failed"))
      expect(harness.toasts).toEqual([
        { sessionID: "session", title: "Session failed", message: "boom", variant: "error" },
      ])
      expect(harness.notifications).toHaveLength(1)
    },
  )

  test("notifies for form and permission requests with blurred notifications and always-on sounds", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1"), title: "Confirm deployment" } },
    })
    harness.emit({ id: "event-3", created: 0, type: "permission.asked", data: permission("permission-1") })
    await settle()

    expect(harness.notifications).toEqual([titledFormNotification, permissionNotification])
  })

  test("notifies for global forms once the TUI can render them", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1", "global"), title: "demo-mcp is requesting input" } },
    })
    await settle()

    expect(harness.notifications).toEqual([globalFormNotification])
  })

  test("dedupes pending forms and permissions until they are resolved", async () => {
    const harness = await setup()

    harness.emit({ id: "event-1", created: 0, type: "form.created", data: { form: form("form-1") } })
    harness.emit({ id: "event-2", created: 0, type: "form.created", data: { form: form("form-1") } })
    await settle()
    harness.emit({
      id: "event-3",
      created: 0,
      type: "form.cancelled",
      data: { sessionID: "session", id: "form-1" },
    })
    harness.emit({ id: "event-4", created: 0, type: "form.created", data: { form: form("form-1") } })

    harness.emit({ id: "event-9", created: 0, type: "permission.asked", data: permission("permission-1") })
    harness.emit({ id: "event-10", created: 0, type: "permission.asked", data: permission("permission-1") })
    await settle()
    harness.emit({
      id: "event-11",
      created: 0,
      type: "permission.replied",
      data: { sessionID: "session", requestID: "permission-1", reply: "once" },
    })
    harness.emit({ id: "event-12", created: 0, type: "permission.asked", data: permission("permission-1") })
    await settle()

    expect(harness.notifications).toEqual([
      formNotification,
      permissionNotification,
    ])
  })

  test("notifies for terminal lifecycle events even when attached after execution started", async () => {
    const harness = await setup()

    harness.emit(executionSucceeded("event-1"))
    harness.emit(executionStarted("event-2"))
    harness.emit(executionSucceeded("event-3"))

    expect(harness.notifications).toEqual([
      {
        title: "Demo session",
        message: "Session done",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      },
      {
        title: "Demo session",
        message: "Session done",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      },
    ])
  })

  test("suppresses only maintenance completion and records a content-free diagnostic", async () => {
    const harness = await setup({ type: "home" }, {}, [], true, {}, false, true)
    harness.sessions.session.metadata = { homeMemoryMaintenance: true, secret: "private metadata" }
    harness.emit(executionSucceeded("maintenance"))
    harness.emit(executionSucceeded("duplicate"))
    expect(harness.logs.filter((log) => log.phase === "request")).toHaveLength(0)
    expect(harness.logs.filter((log) => log.phase === "suppressed").map((log) => log.suppressionReason))
      .toEqual(["home_memory_maintenance", "duplicate_terminal"])
    expect(JSON.stringify(harness.logs)).not.toContain("private metadata")
    harness.emit({ id: "permission", created: 0, type: "permission.asked", data: permission("request") })
    await settle()
    harness.emit(executionStarted("retry"))
    harness.emit(executionFailed("error"))
    expect(harness.logs.filter((log) => log.phase === "request").map((log) => log.type))
      .toEqual(["permission", "error"])
    await harness.dispose()
  })

  test.each([false, "true", 1, null])("still notifies an archived namesake with marker %j", async (marker) => {
    const harness = await setup()
    harness.sessions.session = {
      id: "session",
      title: "Memory maintenance",
      time: { archived: 123 },
      metadata: { homeMemoryMaintenance: marker },
    }
    harness.emit(executionSucceeded("done"))
    expect(harness.notifications).toEqual([
      {
        title: "Memory maintenance",
        message: "Session done",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      },
    ])
    expect(harness.sessionSyncs).toEqual([])
  })

  test("uses creation metadata before hydration without delaying an ordinary completion", async () => {
    const harness = await setup({ type: "home" }, {}, ["maintenance", "ordinary", "child"])
    harness.emit(sessionCreated("maintenance", undefined, { homeMemoryMaintenance: true }))
    harness.emit(executionStarted("started", "maintenance"))
    harness.emit(sessionCreated("child", "session", { homeMemoryMaintenance: true }))
    harness.emit(executionSucceeded("child-done", "child"))
    harness.emit(sessionCreated("ordinary"))
    harness.emit(executionSucceeded("maintenance-done", "maintenance"))
    harness.emit(executionSucceeded("ordinary-done", "ordinary"))
    harness.emit({
      id: "update",
      created: 0,
      type: "session.metadata.updated",
      durable: durable("ordinary"),
      data: { sessionID: "ordinary", metadata: { homeMemoryMaintenance: true } },
    })
    harness.emit(executionStarted("updated", "ordinary"))
    harness.emit(executionSucceeded("updated-done", "ordinary"))
    harness.revealSession("maintenance")
    harness.emit(executionSucceeded("duplicate", "maintenance"))
    expect(harness.requests.map((request) => request.diagnostic?.eventID)).toEqual(["ordinary-done"])
    expect(harness.sessionSyncs).toEqual([])
  })

  test.each([true, false])("resolves identity once after a missed creation (maintenance=%j)", async (maintenance) => {
    const harness = await setup({ type: "home" }, {}, ["session"], true, {}, true)
    harness.sessions.session.metadata = { homeMemoryMaintenance: maintenance }
    harness.emit(executionSucceeded("cold"))
    harness.emit(shellExited("unrelated"))
    harness.emit(executionSucceeded("duplicate"))
    expect(harness.requests).toEqual([])
    expect(harness.sessionSyncs).toEqual([{ sessionID: "session" }])
    harness.revealSession("session")
    harness.releaseReconnect()
    await settle()
    harness.emit(executionSucceeded("duplicate-after-sync"))
    expect(harness.requests.map((request) => request.diagnostic?.eventID)).toEqual(maintenance ? [] : ["cold"])
  })

  test("does not guess when the missing session cannot be loaded", async () => {
    const harness = await setup({ type: "home" }, {}, ["session"], true, {}, false, true)
    harness.data.session.sync = async () => {
      throw new Error("private reason")
    }
    harness.emit(executionSucceeded("missing"))
    await settle()
    expect(harness.logs.map((log) => log.suppressionReason)).toEqual(["session_unavailable"])
    expect(JSON.stringify(harness.logs)).not.toContain("private reason")
    await harness.dispose()
  })

  test.each(["restart", "running", "delete", "reconnect", "dispose", "shell", "pending"])(
    "does not release cold success after %s during the lookup",
    async (change) => {
      const harness = await setup({ type: "home" }, {}, ["session"], true, {}, true)
      const old = executionSucceeded("old")
      harness.emit(old)
      expect(harness.sessionSyncs).toHaveLength(1)
      if (change === "restart") {
        harness.emit(executionStarted("new"))
        harness.emit(executionSucceeded("fresh"))
      }
      if (change === "delete") {
        harness.emit(sessionDeleted("deleted", "session"))
        harness.emit(sessionCreated("session"))
      }
      if (change === "reconnect") {
        harness.emit({ id: "connected", type: "server.connected", data: {} })
        harness.emit(old)
        harness.releaseReconnect()
        await settle()
      }
      if (change === "running") harness.setStatus("session", "running")
      if (change === "dispose") await harness.dispose()
      if (change === "shell") harness.emit(shellCreated("shell", "session"))
      if (change === "pending") harness.setPending("session", ["input"])
      harness.revealSession("session")
      harness.releaseReconnect()
      await settle()
      expect(harness.requests.map((request) => request.diagnostic?.eventID)).toEqual(change === "restart" ? ["fresh"] : [])
    },
  )

  test("does not revive a cold completion that was already blocked by background work", async () => {
    const harness = await setup({ type: "home" }, {}, ["session"], true, {}, true)
    harness.emit(shellCreated("shell", "session"))
    harness.emit(executionSucceeded("paused"))
    harness.emit(shellExited("shell"))
    harness.revealSession("session")
    harness.releaseReconnect()
    await settle()
    harness.emit(executionSucceeded("duplicate"))
    expect(harness.requests).toEqual([])
  })

  test("uses sound-only notifications and subagent_done sound for subagent sessions", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1", "subagent"), title: "Questions" } },
    })
    await settle()
    harness.emit(executionStarted("event-2", "subagent"))
    harness.emit(executionSucceeded("event-3", "subagent"))
    await settle()

    expect(harness.notifications).toEqual([
      {
        title: "Questions",
        message: "Input needs response",
        notification: false,
        sound: { name: "question", when: "always" },
      },
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])
  })

  test("TC-001: never releases old main success on child completion; new execution succeeds once", async () => {
    const harness = await setup()
    harness.emit(executionStarted("event-1", "subagent"))
    harness.emit(executionSucceeded("event-2"))

    expect(harness.notifications).toEqual([])

    harness.emit(executionSucceeded("event-3", "subagent"))
    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])
    harness.emit(executionSucceeded("old-main-duplicate"))
    expect(harness.notifications).toHaveLength(1)
    harness.emit(executionStarted("return-delivery"))
    harness.emit(executionSucceeded("new-main-success"))
    harness.emit(executionSucceeded("new-main-duplicate"))
    expect(harness.notifications).toHaveLength(2)
    expect(harness.requests[1]?.diagnostic).toEqual({
      type: "done", reason: "session.execution.succeeded", eventID: "new-main-success", sessionID: "session",
    })
  })

  test("does not release old main success when a background shell exits", async () => {
    const harness = await setup()
    harness.emit(shellCreated("shell-created", "session"))
    harness.emit(executionSucceeded("event-1"))

    expect(harness.notifications).toEqual([])

    harness.emit(shellExited("shell-created"))
    expect(harness.notifications).toEqual([])

    harness.emit(shellExited("shell-created"))
    expect(harness.notifications).toHaveLength(0)
  })

  test("retains observed shell ownership after its child session is deleted", async () => {
    const harness = await setup()
    harness.emit(executionStarted("child-started", "subagent"))
    harness.emit(shellCreated("shell-created", "subagent"))
    harness.emit(executionSucceeded("main-done"))

    expect(harness.notifications).toEqual([])

    harness.emit(sessionDeleted("child-deleted", "subagent"))
    expect(harness.notifications).toEqual([])

    harness.emit(shellExited("shell-created"))
    expect(harness.notifications).toEqual([])
  })

  test("waits for an observed shell in another location", async () => {
    const harness = await setup()
    harness.emit(shellCreatedAt("shell-created", "session", "/other"))
    harness.emit(executionSucceeded("main-done"))

    expect(harness.notifications).toEqual([])

    harness.emit(shellExited("shell-created"))
    expect(harness.notifications).toEqual([])
  })

  test("waits for an unobserved shell found by cross-location session lookup", async () => {
    const harness = await setup()
    harness.addShell("shell-unobserved", "session")
    harness.emit(executionSucceeded("main-done"))

    expect(harness.notifications).toEqual([])

    harness.emit(shellExited("shell-unobserved"))
    expect(harness.notifications).toEqual([])
  })

  test("falls back to the current-location shell snapshot when listBySession is unavailable", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, {}, [], false)
    harness.addShell("shell-current", "session", "/current")
    harness.emit(executionSucceeded("main-done"))

    expect(harness.notifications).toEqual([])

    harness.emit(shellExited("shell-current"))
    expect(harness.notifications).toHaveLength(0)
  })

  test("rechecks observed shells after reconnect when the exit event was missed", async () => {
    const harness = await setup()
    harness.emit(shellCreatedAt("shell-created", "session", "/other"))
    harness.emit(executionSucceeded("main-done"))

    expect(harness.notifications).toEqual([])

    harness.dropShell("shell-created")
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    await settle()
    expect(harness.syncLocations).toEqual([{ directory: "/other" }])
    expect(harness.notifications).toEqual([])
    harness.emit(executionStarted("after-reconnect"))
    harness.emit(executionSucceeded("fresh-success"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("does not notify after disposal while the reconnect barrier is pending", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, {}, [], true, {}, true)

    harness.emit({ id: "connected", type: "server.connected", data: {} })
    harness.emit(executionSucceeded("done"))
    expect(harness.notifications).toEqual([])

    await harness.dispose()
    harness.releaseReconnect()
    await settle()
    expect(harness.notifications).toEqual([])
  })

  test("a second connection expires queued success but preserves failures, input and replay barriers", async () => {
    const harness = await setup({ type: "home" }, {}, [], true, {}, true)
    harness.emit({ id: "first", type: "server.connected", data: {} })
    harness.emit(executionStarted("old-start"))
    const old = executionSucceeded("old")
    harness.emit(old)
    const failed = executionFailed("failed", "abort")
    harness.emit(failed)
    harness.emit({ id: "ask", created: 0, type: "permission.asked", data: permission("request") })
    harness.emit({ id: "second", type: "server.connected", data: {} })
    harness.emit(old)
    harness.emit({ id: "question", created: 0, type: "form.created", data: { form: form("form") } })
    await settle()
    const requests = () => harness.requests.map((item) => item.diagnostic?.eventID)
    expect(requests()).toEqual(["ask", "question"])
    harness.releaseReconnect()
    await settle()
    expect(requests()).toEqual(["ask", "question", "failed"])
    harness.emit(old)
    harness.emit(failed)
    harness.emit(executionSucceeded("duplicate"))
    expect(requests()).toEqual(["ask", "question", "failed"])
    expect(harness.toasts).toHaveLength(1)
    harness.emit(executionStarted("new-start"))
    harness.emit(old)
    harness.emit(executionSucceeded("new"))
    harness.emit(executionSucceeded("new-duplicate"))
    expect(requests()).toEqual(["ask", "question", "failed", "new"])
  })

  test("a superseded cold success stays stale when a later connection replays it after hydration", async () => {
    const harness = await setup({ type: "home" }, {}, ["session"], true, {}, true)
    harness.emit({ id: "first", type: "server.connected", data: {} })
    const old = executionSucceeded("cold")
    harness.emit(old)
    harness.emit({ id: "second", type: "server.connected", data: {} })
    harness.releaseReconnect()
    await settle()
    harness.emit(shellExited("unrelated"))
    harness.revealSession("session")
    harness.emit({ ...old })
    harness.emit(executionStarted("new-start"))
    harness.emit(executionSucceeded("fresh"))
    expect(harness.requests.map((request) => request.diagnostic?.eventID)).toEqual(["fresh"])
  })

  test.each([
    { outcome: "succeeded", started: true },
    { outcome: "failed", started: true },
    { outcome: "succeeded", started: false },
    { outcome: "failed", started: false },
  ])("only the new connection's queued execution may notify (%j)", async ({ outcome, started }) => {
    const harness = await setup({ type: "home" }, {}, [], true, {}, true)
    harness.emit({ id: "first", type: "server.connected", data: {} })
    const old = executionSucceeded("old")
    harness.emit(old)
    harness.emit({ id: "second", type: "server.connected", data: {} })
    if (started) harness.emit(executionStarted("new-start"))
    const fresh = outcome === "succeeded" ? executionSucceeded("new") : executionFailed("new")
    harness.emit(fresh)
    harness.releaseReconnect()
    await settle()
    harness.emit(old)
    harness.emit(fresh)
    expect(harness.requests.map((request) => request.diagnostic?.eventID)).toEqual(["new"])
    expect(harness.toasts).toHaveLength(outcome === "failed" ? 1 : 0)
  })

  test("queues every execution lifecycle event across reconnect and defers the parent behind its child", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, {}, [], true, {}, true)
    harness.emit(shellCreated("shell-created", "session"))
    harness.dropShell("shell-created")
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    harness.emit(executionStarted("child-started", "subagent"))
    harness.emit(executionSucceeded("parent-done", "session"))
    harness.emit(executionSucceeded("child-done", "subagent"))
    await settle()

    expect(harness.notifications).toEqual([])
    const firstSync = harness.operations.findIndex((operation) => operation.includes(".sync:"))
    expect(firstSync).toBeGreaterThanOrEqual(0)
    expect(harness.operations.slice(0, firstSync).every((operation) => operation.includes(".invalidate:"))).toBe(true)

    harness.releaseReconnect()
    await settle()
    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])

    harness.emit(executionSucceeded("parent-duplicate", "session"))
    harness.emit(executionSucceeded("child-duplicate", "subagent"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("hydrates known children without reconnect releasing old parent success", async () => {
    const harness = await setup(
      { type: "session", sessionID: "session" },
      { subagent: "running" },
      ["subagent"],
      true,
      { session: ["subagent"] },
    )
    harness.emit(sessionCreated("subagent", "session"))
    harness.emit(shellCreated("shell-created", "subagent"))
    harness.emit(executionSucceeded("main-done"))
    expect(harness.notifications).toEqual([])

    harness.dropShell("shell-created")
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    await settle()
    expect(harness.sessionSyncs).toContainEqual({ sessionID: "session", children: true })
    expect(harness.notifications).toEqual([])

    harness.setStatus("subagent", "idle")
    harness.emit(executionSucceeded("subagent-done", "subagent"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("refreshes observed shell ancestors after delayed session hydration", async () => {
    const harness = await setup()
    harness.emit(shellCreatedAt("shell-created", "late-nested", "/other"))
    harness.emit(sessionCreated("late-nested", "late-parent"))
    harness.emit(sessionCreated("late-parent", "session"))
    harness.emit(executionSucceeded("main-done"))

    expect(harness.notifications).toEqual([])

    harness.dropShell("shell-created")
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    await settle()
    expect(harness.notifications).toHaveLength(0)
  })

  test("TC-006: restores a subagent after reconnect when its next execution has no started event", async () => {
    const harness = await setup()
    harness.emit(executionSucceeded("event-1", "subagent"))
    harness.setStatus("subagent", "running")
    harness.emit(executionSucceeded("event-2"))

    expect(harness.notifications).toHaveLength(1)
    expect(harness.notifications[0]).toEqual({
      title: "Subagent session",
      message: "Session done",
      notification: false,
      sound: { name: "subagent_done", when: "always" },
    })

    harness.emit(executionSucceeded("event-3", "subagent"))
    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])
  })

  test("clears a deferred completion when reconnect restores the session as running", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, { subagent: "running" })
    harness.emit(executionSucceeded("old-main-done"))
    expect(harness.notifications).toEqual([])

    harness.setStatus("subagent", "idle")
    harness.setStatus("session", "running")
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    await settle()
    expect(harness.notifications).toEqual([])

    harness.emit(executionSucceeded("new-main-done"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("notifies the main session only on new success after multiple subagents finish", async () => {
    const harness = await setup()
    harness.emit(executionStarted("event-1", "subagent"))
    harness.emit(executionStarted("event-2", "subagent2"))
    harness.emit(executionSucceeded("event-3"))

    harness.emit(executionSucceeded("event-4", "subagent"))
    expect(harness.notifications).toHaveLength(1)
    harness.emit(executionSucceeded("event-5", "subagent2"))
    harness.emit(executionSucceeded("event-6", "subagent2"))
    expect(harness.notifications).toHaveLength(2)
    harness.emit(executionStarted("return-delivery"))
    harness.emit(executionSucceeded("final-success"))

    expect(
      harness.notifications.filter(
        (item) => item.sound && typeof item.sound === "object" && item.sound.name === "done",
      ),
    ).toHaveLength(1)
  })

  test("does not notify main success after the last subagent fails", async () => {
    const harness = await setup()
    harness.emit(executionStarted("event-1", "subagent"))
    harness.emit(executionSucceeded("event-2"))

    harness.emit(executionFailed("event-3", "subagent"))

    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "boom",
        notification: false,
        sound: { name: "error", when: "always" },
      },
    ])
  })

  test("waits for a running subagent before its family information is loaded", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, {}, ["late-subagent"])
    harness.emit(sessionCreated("late-subagent", "session"))
    harness.emit(executionStarted("event-1", "late-subagent"))
    harness.emit(executionSucceeded("event-2"))

    expect(harness.notifications).toEqual([])

    harness.emit(executionSucceeded("event-3", "late-subagent"))
    expect(harness.notifications).toEqual([
      {
        title: undefined,
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])
    harness.revealSession("late-subagent")
  })

  test("restores running descendants after setup without deletion releasing old success", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, { subagent: "running" })

    harness.emit(executionSucceeded("event-1"))
    expect(harness.notifications).toEqual([])

    harness.emit(sessionDeleted("event-2", "subagent"))
    expect(harness.notifications).toEqual([])

    harness.emit(sessionDeleted("event-3", "subagent"))
    expect(harness.notifications).toHaveLength(0)
  })

  test("suppresses late terminal events for a deleted subagent without releasing its parent", async () => {
    const harness = await setup({ type: "session", sessionID: "session" }, { subagent: "running" })

    harness.emit(executionSucceeded("event-1"))
    harness.emit(sessionDeleted("event-2", "subagent"))
    expect(harness.notifications).toHaveLength(0)

    harness.emit(sessionDeleted("event-3", "subagent"))
    harness.emit(executionSucceeded("event-4", "subagent"))
    harness.emit(executionFailed("event-5", "subagent"))
    harness.emit(executionInterrupted("event-6", "subagent"))

    expect(harness.notifications).toHaveLength(0)
    expect(harness.toasts).toHaveLength(0)
  })

  test("waits for nested descendants before notifying the main session", async () => {
    const harness = await setup()
    harness.emit(sessionCreated("subagent", "session"))
    harness.emit(executionStarted("event-1", "subagent"))
    harness.emit(sessionCreated("nested", "subagent"))
    harness.emit(executionStarted("event-2", "nested"))
    harness.emit(executionSucceeded("event-3"))

    expect(harness.notifications).toEqual([])

    harness.emit(executionSucceeded("event-4", "subagent"))
    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])

    harness.emit(executionSucceeded("event-5", "nested"))
    expect(harness.notifications).toHaveLength(2)
  })

  test("TC-003: interruption never masquerades as success or releases old parent success", async () => {
    const harness = await setup()
    harness.emit(sessionCreated("subagent", "session"))
    harness.emit(executionStarted("event-1", "subagent"))
    harness.emit(sessionCreated("nested", "subagent"))
    harness.emit(executionStarted("event-2", "nested"))
    harness.emit(executionSucceeded("event-3"))

    harness.emit(executionInterrupted("event-4", "subagent"))
    harness.emit(executionInterrupted("event-4-duplicate", "subagent"))
    expect(harness.notifications).toEqual([])

    harness.emit(executionSucceeded("event-5", "nested"))
    expect(harness.notifications).toHaveLength(1)
    harness.emit(executionStarted("main-resumed"))
    harness.emit(executionInterrupted("main-interrupted"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("notifies session errors once and suppresses the following idle done notification", async () => {
    const harness = await setup()

    harness.emit(executionStarted("event-1"))
    harness.emit(executionFailed("event-2"))
    harness.emit(executionSucceeded("event-3"))

    expect(harness.notifications).toEqual([
      {
        title: "Demo session",
        message: "boom",
        notification: { when: "blurred" },
        sound: { name: "error", when: "always" },
      },
    ])
  })

  test("TC-007: pending input suppresses success until a fresh execution consumes it", async () => {
    const harness = await setup()
    harness.setPending("session", ["synthetic-return"])
    harness.emit(executionSucceeded("paused"))
    expect(harness.notifications).toEqual([])
    harness.setPending("session", [])
    harness.emit(executionSucceeded("duplicate-idle"))
    expect(harness.notifications).toEqual([])
    harness.emit(executionStarted("consume-return"))
    harness.emit(executionSucceeded("real-success"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("TC-007: an old durable terminal event cannot finish a resumed execution", async () => {
    const harness = await setup()
    const old = executionSucceeded("old")
    harness.emit(executionStarted("new-start"))
    harness.emit(old)
    expect(harness.notifications).toEqual([])
    harness.emit(executionSucceeded("new-success"))
    expect(harness.notifications).toHaveLength(1)
  })

  test("TC-003: same-batch automatic settlement and disposal cancel input attention", async () => {
    const harness = await setup()
    harness.emit({ id: "form-created", created: 0, type: "form.created", data: { form: form("auto-form") } })
    harness.emit({ id: "form-replied", created: 0, type: "form.replied", data: { id: "auto-form", sessionID: "session", answer: {} } })
    harness.emit({ id: "asked", created: 0, type: "permission.asked", data: permission("auto-permission") })
    harness.emit({ id: "replied", created: 0, type: "permission.replied", data: { requestID: "auto-permission", sessionID: "session", reply: "once" } })
    await settle()
    expect(harness.notifications).toEqual([])
    harness.emit({ id: "last", created: 0, type: "form.created", data: { form: form("disposed-form") } })
    await harness.dispose()
    await settle()
    expect(harness.notifications).toEqual([])
  })

  test("input requests absent from the current projection do not notify", async () => {
    const harness = await setup()
    harness.data.session.form.list = () => []
    harness.data.session.permission.list = () => []
    harness.emit({ id: "form", created: 0, type: "form.created", data: { form: form("no-longer-pending") } })
    harness.emit({ id: "permission", created: 0, type: "permission.asked", data: permission("no-longer-pending") })
    await settle()
    expect(harness.notifications).toEqual([])
  })

  test("TC-007: reconnect does not replay success for an already running main session", async () => {
    const harness = await setup({ type: "home" }, {}, [], true, {}, true, true)
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    harness.emit(executionSucceeded("old-success"))
    harness.setStatus("session", "running")
    harness.releaseReconnect()
    await settle()
    expect(harness.logs).toContainEqual(expect.objectContaining({ phase: "suppressed", suppressionReason: "session_running", eventID: "old-success" }))
    expect(harness.logs.filter((log) => log.phase === "request")).toHaveLength(0)
    harness.emit(executionSucceeded("new-success"))
    expect(harness.logs.filter((log) => log.phase === "request")).toHaveLength(1)
    await harness.dispose()
  })

  test.each([false, true])("reconnect coalesces duplicate terminal events by durable order (reversed=%s)", async (reversed) => {
    const harness = await setup({ type: "home" }, {}, [], true, {}, true, true)
    const old = executionSucceeded("older")
    const current = executionSucceeded("current")
    harness.emit({ id: "connected", type: "server.connected", data: {} })
    for (const event of reversed ? [current, old] : [old, current]) harness.emit(event)
    harness.releaseReconnect()
    await settle()
    expect(harness.logs.filter((log) => log.phase === "request").map((log) => log.eventID)).toEqual(["current"])
    expect(harness.logs).toContainEqual(expect.objectContaining({ phase: "suppressed", suppressionReason: "reconnect_coalesced", eventID: "older" }))
    await harness.dispose()
  })

  test("TC-001/007: suppression diagnostics distinguish background, pending, interruption and duplicates", async () => {
    const harness = await setup({ type: "home" }, {}, [], true, {}, false, true)
    harness.emit(executionStarted("child-running", "nested"))
    harness.emit(shellCreatedAt("cross-location-shell", "subagent", "/other"))
    harness.emit(executionSucceeded("paused-main"))
    expect(harness.logs).toContainEqual(expect.objectContaining({
      component: "attention", phase: "suppressed", suppressionReason: "background_work",
      pluginID: "opencode.notifications", type: "done", reason: "session.execution.succeeded",
      eventID: "paused-main", sessionID: "session", rootSessionID: "session",
      runningSubagents: 1, runningShells: 1, statisticsComplete: false,
    }))
    harness.emit(executionSucceeded("nested-finished", "nested"))
    harness.emit(shellExited("cross-location-shell"))
    expect(harness.logs.filter((log) => log.phase === "request" && log.type === "done")).toHaveLength(0)
    harness.emit(executionStarted("consume"))
    harness.setPending("session", ["input"])
    harness.emit(executionSucceeded("pending-success"))
    harness.emit(executionSucceeded("duplicate"))
    harness.setPending("session", [])
    harness.emit(executionStarted("interrupt-start"))
    harness.emit(executionInterrupted("interrupted"))
    expect(harness.logs.filter((log) => log.phase === "suppressed").map((log) => log.suppressionReason))
      .toEqual(["background_work", "pending_input", "duplicate_terminal", "execution_interrupted"])
    harness.emit(executionStarted("final"))
    harness.emit(executionSucceeded("final-success"))
    await settle()
    expect(harness.logs.filter((log) => log.phase === "request" && log.type === "done")).toHaveLength(1)
    await harness.dispose()
  })
})
