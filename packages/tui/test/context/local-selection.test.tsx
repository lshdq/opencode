import { expect, test } from "bun:test"
import { agent, model, renderLocal, session } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"
import { until } from "../fixture/turn"

test("new home drafts use the catalog default without changing existing session choices", async () => {
  await using setup = await renderLocal({
    agents: [agent("reviewer"), agent("build"), agent("plan")],
    sessions: [session("ses_first"), session("ses_second", undefined, "plan")],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.agent.resetNewSession({ directory: setup.location.ref?.directory ?? "" })
  setup.route.navigate({ type: "home" })
  expect(setup.local.agent.current()?.id).toBe("reviewer")
  setup.local.agent.set("build")
  expect(setup.local.agent.current()?.id).toBe("build")
  await setup.data.location.sync()
  expect(setup.local.agent.current()?.id).toBe("build")
  setup.local.agent.resetNewSession({ directory: setup.location.ref?.directory ?? "" })
  setup.route.navigate({ type: "home" })
  expect(setup.local.agent.current()?.id).toBe("reviewer")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(setup.local.agent.current()?.id).toBe("plan")
})

test("a home draft resolves its location default after a delayed catalog instead of retaining the previous agent", async () => {
  const catalog = Promise.withResolvers<Response>()
  const target = { directory: "/other" }
  await using setup = await renderLocal({
    agents: [agent("build"), agent("reviewer")],
    fetch: (url) => {
      if (url.pathname === "/api/agent" && url.searchParams.get("location[directory]") === target.directory)
        return catalog.promise
    },
  })
  setup.local.agent.set("build")
  setup.local.agent.resetNewSession(target)
  setup.location.set(target)
  setup.route.navigate({ type: "home", location: target })
  const loaded = setup.data.location.sync(target)
  try {
    expect(setup.local.agent.current()).toBeUndefined()
    catalog.resolve(json({ location: target, data: [agent("reviewer"), agent("build")] }))
    await loaded
    expect(setup.local.agent.current()?.id).toBe("reviewer")
    setup.local.agent.set("build")
    expect(setup.local.agent.current()?.id).toBe("build")
  } finally {
    catalog.resolve(json({ location: target, data: [] }))
    await loaded
  }
})

test("a home /cd location override uses that location's catalog default agent", async () => {
  const source = directory
  const target = { directory: "/other" }
  await using setup = await renderLocal({
    agents: [agent("build")],
    fetch: (url) => {
      if (url.pathname === "/api/agent" && url.searchParams.get("location[directory]") === target.directory)
        return json({ location: target, data: [agent("reviewer"), agent("build")] })
      if (url.pathname === "/api/agent" && url.searchParams.get("location[directory]") === source)
        return json({ location: { directory: source }, data: [agent("build")] })
    },
  })
  setup.location.set({ directory: source })
  await setup.data.location.sync({ directory: source })
  setup.route.navigate({ type: "home", location: { directory: source } })

  // This is the same boundary as Home's /cd handler after location.get succeeds:
  // LocationProvider is updated first, without changing the route location.
  setup.location.set(target)
  await setup.data.location.sync(target)

  expect(setup.local.agent.current()?.id).toBe("reviewer")
  setup.local.agent.set("build")
  expect(setup.local.agent.current()?.id).toBe("build")
})

test("a new home route does not read the previous location while its LocationProvider catches up", async () => {
  const source = directory
  const target = { directory: "/other" }
  await using setup = await renderLocal({
    agents: [agent("build")],
    fetch: (url) => {
      if (url.pathname === "/api/agent" && url.searchParams.get("location[directory]") === target.directory)
        return json({ location: target, data: [agent("reviewer")] })
    },
  })
  setup.location.set({ directory: source })
  await setup.data.location.sync({ directory: source })
  await setup.data.location.sync(target)
  setup.route.navigate({ type: "session", sessionID: "ses_previous" })
  setup.route.navigate({ type: "home", location: target })

  expect(setup.local.agent.current()?.id).toBe("reviewer")
})

test("a new location does not reuse an agent selected in the previous session", async () => {
  const target = { directory: "/other" }
  await using setup = await renderLocal({
    agents: [agent("reviewer"), agent("build")],
    sessions: [session("ses_previous", undefined, "reviewer")],
    fetch: (url) => {
      if (url.pathname === "/api/agent" && url.searchParams.get("location[directory]") === target.directory)
        return json({ location: target, data: [agent("reviewer"), agent("build")] })
    },
  })
  await setup.data.session.sync("ses_previous")
  setup.route.navigate({ type: "session", sessionID: "ses_previous" })
  setup.local.agent.set("build")
  expect(setup.local.agent.current()?.id).toBe("build")
  setup.local.agent.resetNewSession(target)
  setup.route.navigate({ type: "home", location: target })
  setup.location.set(target)
  await setup.data.location.sync(target)

  expect(setup.local.agent.current()?.id).toBe("reviewer")
})

test("cycles all recent models in a stable order in both directions", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    preferences: { recent: ["first", "second", "third"].map((modelID) => ({ providerID: "provider", modelID })) },
  })
  expect(setup.local.model.current()?.modelID).toBe("first")
  for (const id of ["second", "third", "first"]) {
    setup.local.model.cycle(1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
  for (const id of ["third", "second", "first"]) {
    setup.local.model.cycle(-1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
})

test("uses the last configured model and variant ahead of recents", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"]), model("third")],
    preferences: { recent: [{ providerID: "provider", modelID: "third" }] },
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([
          { type: "document", info: { model: "provider/first" } },
          { type: "document", info: { model: { providerID: "provider", model: "second", variant: "high" } } },
          { type: "document", info: {} },
        ])
    },
  })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
})

test("switching agents restores their model and variant within the session", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"]), model("third", ["low", "high"])],
    agents: [
      agent("build", { providerID: "provider", id: "first", variant: "high" }),
      agent("plan", { providerID: "provider", id: "second", variant: "low" }),
    ],
    sessions: [session("ses_first", { providerID: "provider", id: "first", variant: "low" })],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "low" })
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.variant.set("high")
  setup.local.agent.move(-1)
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.set("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "third", variant: "high" })
})

test("agent and model drafts are isolated across sessions and survive navigation", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [
      session("ses_first", { providerID: "provider", id: "first", variant: "low" }),
      session("ses_second", { providerID: "provider", id: "second", variant: "high" }, "plan"),
    ],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.variant.set("low")
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("high")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("low")
  setup.local.agent.set("build")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
})

test("retains an unavailable saved session model instead of selecting a fallback", async () => {
  const selected = { providerID: "provider", id: "missing", variant: "high" }
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second")],
    agents: [agent("build", { providerID: "provider", id: "first", variant: "low" })],
    sessions: [session("ses_first", selected)],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "missing", variant: "high" })
  expect(setup.local.model.available()).toBe(false)
  expect(setup.data.session.get("ses_first")?.model).toEqual(selected)
})

test.each([
  { models: [model("current", ["low"]), model("history")], expected: { modelID: "current", variant: undefined } },
  { models: [model("history"), model("target", ["low"])], expected: { modelID: "target", variant: "low" } },
  { models: [], expected: undefined },
])("resume resolves against the delayed target catalog: $expected", async ({ models, expected }) => {
  const target = { directory: "/other" }
  const catalog = Promise.withResolvers<Response>()
  const saved = { providerID: "provider", id: "history" }
  await using setup = await renderLocal({
    models: [model("first"), model("current", ["high"])],
    sessions: [{ ...session("ses_first", saved), location: target }],
    fetch: (url) => {
      if (url.searchParams.get("location[directory]") !== target.directory) return
      if (url.pathname === "/api/model") return catalog.promise
      if (url.pathname === "/api/config")
        return json([
          { type: "document", info: { model: { providerID: "provider", model: "target", variant: "low" } } },
        ])
    },
  })
  setup.local.model.set({ providerID: "provider", modelID: "current" })
  setup.local.model.variant.set("high")
  setup.local.model.resume("ses_first")
  setup.location.set(target)
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  await setup.data.session.sync("ses_first")
  const loading = setup.data.location.sync(target)
  try {
    expect(setup.local.model.selection()).toBeUndefined()
  } finally {
    catalog.resolve(json({ location: target, data: models }))
    await loading
  }
  expect(setup.local.model.selection()).toEqual(expected && { providerID: "provider", ...expected })
  expect(setup.data.session.get("ses_first")?.model).toEqual(saved)
})

test("resuming an edited tab preserves its choice before and after model acknowledgment", async () => {
  await using setup = await renderLocal({
    config: { tabs: { mode: "on" } },
    models: [model("first"), model("second"), model("history")],
    sessions: [session("ses_first", { providerID: "provider", id: "history" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  function resume() {
    setup.route.navigate({ type: "home" })
    setup.local.model.resume("ses_first")
    setup.route.navigate({ type: "session", sessionID: "ses_first" })
  }
  resume()
  expect(setup.local.model.current()?.modelID).toBe("first")
  await setup.flushTabs()
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  resume()
  expect(setup.local.model.current()?.modelID).toBe("second")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "second" }, "build")
  await publishSelection(setup, "build", "second")
  resume()
  expect(setup.local.model.current()?.modelID).toBe("second")
  setup.local.model.set({ providerID: "provider", modelID: "first" })
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "build")
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  await publishSelection(setup, "build", "first")
  expect(setup.local.model.current()?.modelID).toBe("second")
  setup.tabs.close("ses_first")
  resume()
  expect(setup.local.model.current()?.modelID).toBe("first")
})

test("a change back to the saved variant survives an earlier send registered after the edit", async () => {
  const saved = { providerID: "provider", id: "second" }
  await using setup = await renderLocal({
    models: [model("second", ["high"])],
    sessions: [session("ses_first", saved)],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.local.model.variant.set("high")
  setup.local.model.resume("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  // Prompt captures this selection before waiting for revert or an earlier admission.
  const captured = { ...saved, variant: setup.local.model.variant.current() }
  expect(captured.variant).toBe("high")
  setup.local.model.variant.cycle()
  expect(setup.local.model.variant.current()).toBeUndefined()
  setup.local.model.trackSessionCommit("ses_first", captured, "build")
  setup.events.emit({
    id: `evt_${crypto.randomUUID()}_second`,
    type: "session.model.selected",
    created: 1,
    durable: { aggregateID: "ses_first", seq: 1, version: 1 },
    data: { sessionID: "ses_first", model: captured },
  })
  await until(() => setup.data.session.get("ses_first")?.model?.variant === "high")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: undefined })
})

test("without tabs only the active page retains its manual selection on resume", async () => {
  await using setup = await renderLocal({
    config: { tabs: { mode: "off" } },
    models: [model("first"), model("second"), model("history")],
    sessions: [session("ses_first", { providerID: "provider", id: "history" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "second" }, "build")
  setup.local.model.resume("ses_first")
  expect(setup.local.model.current()?.modelID).toBe("second")
  setup.route.navigate({ type: "home" })
  setup.local.model.resume("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  await publishSelection(setup, "build", "second")
  expect(setup.local.model.current()?.modelID).toBe("first")
})

test("new tabs retain only explicit home choices, not inherited defaults or unvisited shared tabs", async () => {
  const selected = { providerID: "provider", id: "second" }
  const choice = { providerID: "provider", modelID: "second" }
  await using setup = await renderLocal({
    config: { tabs: { mode: "on" } },
    models: [model("first"), model("second", ["high"])],
    sessions: [
      session("ses_shared", selected),
      session("ses_default", selected),
      session("ses_variant", { ...selected, variant: "high" }),
      session("ses_new", selected),
    ],
  })
  async function create(id: string, variant?: string) {
    await setup.data.session.sync(id)
    setup.local.model.trackSessionCommit(id, { ...selected, variant }, "build")
    setup.route.navigate({ type: "session", sessionID: id })
    await setup.flushTabs()
    setup.route.navigate({ type: "home" })
  }
  setup.tabs.open("ses_shared")
  setup.local.model.set(choice)
  await create("ses_new")
  setup.local.model.set(choice, { inherited: true })
  await create("ses_default")
  setup.local.model.variant.set("high")
  await create("ses_variant", "high")
  setup.local.model.set({ providerID: "provider", modelID: "first" })
  await setup.data.session.sync("ses_shared")
  function resume(sessionID: string) {
    setup.route.navigate({ type: "home" })
    setup.local.model.resume(sessionID)
    setup.route.navigate({ type: "session", sessionID })
    return setup.local.model.selection()
  }
  expect(resume("ses_new")?.modelID).toBe("second")
  expect(resume("ses_variant")).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
  expect(resume("ses_default")?.modelID).toBe("first")
  expect(resume("ses_shared")?.modelID).toBe("first")
})

test("new-session fallback still skips unavailable CLI and recent models", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    args: { model: "provider/missing-cli" },
    preferences: {
      recent: [
        { providerID: "provider", modelID: "missing-recent" },
        { providerID: "provider", modelID: "second" },
      ],
    },
  })
  expect(setup.local.model.current()?.modelID).toBe("second")
  expect(setup.local.model.available()).toBe(true)
})

test("a manual agent switch supersedes the CLI agent after its commit", async () => {
  await using setup = await renderLocal({
    args: { agent: "build" },
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  await publishSelection(setup, "plan", "first")
  expect(setup.local.agent.current()?.id).toBe("plan")
  setup.route.navigate({ type: "home" })
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
})

test("a session switched to a hidden agent reports it as current without listing it", async () => {
  await using setup = await renderLocal({
    agents: [agent("build"), agent("plan"), { ...agent("helper"), hidden: true }],
    sessions: [session("ses_first", { providerID: "provider", id: "first" }, "helper")],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("helper")
  expect(setup.local.agent.list().map((item) => item.id)).toEqual(["build", "plan"])
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("build")
})

test("a late inactive-agent acknowledgment preserves its choice after the active agent commits", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "third" }, "plan")
  setup.local.agent.set("build")
  await publishSelection(setup, "plan", "third")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "build")
  await publishSelection(setup, "build", "first")
  setup.local.agent.set("plan")
  expect(setup.local.model.current()?.modelID).toBe("third")
})

test("same-model agent switches clear drafts without a model acknowledgment", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "plan")
  await publishSelection(setup, "plan", "first", false)
  await publishSelection(setup, "plan", "second")
  expect(setup.local.model.current()?.modelID).toBe("second")
})

test("focused side thread isolates model and variant changes and keeps its agent fixed", async () => {
  const main = session("ses_main", { providerID: "provider", id: "first", variant: "low" }, "build")
  const side = session("ses_side", { providerID: "provider", id: "first", variant: "low" }, "build")
  await using setup = await renderLocal({
    agents: [agent("build"), agent("plan")],
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    sessions: [main, side],
    preferences: { recent: [{ providerID: "provider", modelID: "first" }], variant: {} },
  })
  await setup.data.session.sync("ses_main")
  setup.data.session.rememberSide("ses_main", side)
  setup.route.navigate({ type: "session", sessionID: "ses_main" })
  setup.local.session.focus("ses_side")

  setup.local.agent.set("plan")
  expect(setup.local.agent.current("ses_side")?.id).toBe("build")
  expect(setup.local.agent.current("ses_main")?.id).toBe("build")

  setup.local.model.set({ providerID: "provider", modelID: "second" }, { recent: true })
  setup.local.model.variant.set("high")
  expect(setup.local.model.current("ses_side")?.modelID).toBe("second")
  expect(setup.local.model.variant.current("ses_side")).toBe("high")
  expect(setup.local.model.current("ses_main")?.modelID).toBe("first")
  expect(setup.local.model.variant.current("ses_main")).toBe("low")
  expect(setup.local.model.recent()).toEqual([{ providerID: "provider", modelID: "first" }])

  // Unfocusing returns commands to the main session without losing the side thread's draft.
  setup.local.session.focus(undefined)
  expect(setup.local.model.current()?.modelID).toBe("first")
  expect(setup.local.model.variant.current()).toBe("low")
  expect(setup.local.model.parsed("ses_side").model).toBe("second")

  // Navigating to another route clears any focused embedded session.
  setup.local.session.focus("ses_side")
  setup.route.navigate({ type: "home" })
  await setup.renderOnce()
  expect(setup.local.session.focused()).toBeUndefined()
  // Global variant preference was not overwritten by the side thread.
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  expect(setup.local.model.variant.current()).toBeUndefined()
})

async function publishSelection(
  setup: Awaited<ReturnType<typeof renderLocal>>,
  agent: string,
  modelID: string,
  changed = true,
) {
  setup.events.emit({
    id: `evt_${crypto.randomUUID()}`,
    type: "session.agent.selected",
    created: 1,
    durable: { aggregateID: "ses_first", seq: 1, version: 1 },
    data: { sessionID: "ses_first", agent },
  })
  if (changed)
    setup.events.emit({
      id: `evt_${crypto.randomUUID()}_${modelID}`,
      type: "session.model.selected",
      created: 2,
      durable: { aggregateID: "ses_first", seq: 2, version: 1 },
      data: { sessionID: "ses_first", model: { providerID: "provider", id: modelID } },
    })
  await setup.waitFor(async () => {
    await Bun.sleep(10)
    const session = setup.data.session.get("ses_first")
    return session?.agent === agent && session.model?.id === modelID
  })
}

function selectionMessage(url: URL) {
  if (!url.pathname.includes("/message/")) return
  const id = url.pathname.split("/").at(-1)!
  return json({
    data: {
      id,
      type: "model-switched",
      model: { providerID: "provider", id: id.split("_").at(-1) },
      time: { created: 2 },
    },
  })
}
