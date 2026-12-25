import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"
import { agent, model, session } from "./fixture/local"
import { until } from "./fixture/turn"

test.each(["/resume", "/sessions", "/continue", "/open", "palette"])("%s carries the selection", async (entry) => {
  const target = {
    ...session("ses_dc99b02a4ffewLjRLvd2CpSsmr", { providerID: "provider", id: "history" }),
    title: "Other project session",
    location: { directory: "/other" },
  }
  const mutations: unknown[] = []
  await using setup = await createAppFixture({
    config: { animations: false, keybinds: { "model.list": "f8" } },
    width: 100,
    height: 30,
    args: { model: "provider/first" },
    fetch: async (url, request) => {
      const dir = url.searchParams.get("location[directory]") ?? directory
      const location = { directory: dir, project: { id: "project", directory: dir, canonical: dir } }
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent") return json({ location, data: [agent("build")] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "other", name: "Other" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [model("first"), { ...model("second", ["high"]), providerID: "other" }, model("history")],
        })
      if (url.pathname === "/api/session") return json({ data: [target], cursor: {} })
      if (url.pathname === `/api/session/${target.id}`) return json({ data: target })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${target.id}/model`) {
        mutations.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${target.id}/prompt`) {
        mutations.push(await request.json())
        return json({ data: {} })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Build · first"))
  await selectSecond(setup, "high")
  await setup.waitForFrame((frame) => frame.includes("second Other · high"))
  if (entry === "palette") {
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
    await setup.mockInput.typeText(`@session:${target.id}`)
  } else {
    await setup.mockInput.typeText(entry)
    setup.mockInput.pressEnter()
  }
  await setup.waitForFrame(
    (frame) => frame.includes(target.title) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes(target.title) &&
      frame.includes("second Other · high") &&
      setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
  )
  expect(mutations).toEqual([])
  await setup.mockInput.typeText("NEXT")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => mutations.length >= 2)
  expect(mutations).toEqual([
    { model: { providerID: "other", id: "second", variant: "high" } },
    expect.objectContaining({ text: "NEXT" }),
  ])
})

test("custom commands commit the captured agent, model and variant before execution", async () => {
  await using state = await tmpdir()
  const agent = Promise.withResolvers<Response>()
  const model = Promise.withResolvers<Response>()
  const mutations: { type: string; body: unknown }[] = []
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Command selection fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  await using setup = await createAppFixture({
    state: state.path,
    config: {
      animations: false,
      keybinds: { "agent.cycle": "f6", "variant.cycle": "f7", "model.list": "f8" },
    },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: ["build", "plan"].map((id) => ({ id, mode: "primary", hidden: false, permissions: [] })),
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: ["first", "second"].map((id) => ({
            id,
            providerID: "demo",
            name: `${id} model`,
            variants: [{ id: "low" }, { id: "high" }],
            cost: [],
            time: { released: 0 },
          })),
        })
      if (url.pathname === "/api/command")
        return json({ location, data: [{ name: "review", description: "Review the input" }] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const type = url.pathname.match(/^\/api\/session\/[^/]+\/(agent|model|command)$/)?.[1]
      if (!type) return
      mutations.push({ type, body: await request.json() })
      return type === "agent" ? agent.promise : type === "model" ? model.promise : new Response(null, { status: 204 })
    },
  })
  try {
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Build · first model"))
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("Plan ·"))
    await selectSecond(setup, "low")
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Plan · second model Demo · low") &&
        setup.renderer.currentFocusedRenderable instanceof TextareaRenderable &&
        !(setup.renderer.currentFocusedRenderable instanceof InputRenderable),
    )
    await setup.mockInput.typeText("/review selected input")
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
    await setup.waitFor(() => mutations.length > 0)
    expect(mutations).toEqual([{ type: "agent", body: { agent: "plan" } }])

    // A later local edit must not change the in-flight command's selection.
    await waitForFrame(setup, (frame) => frame.includes("Plan · second model Demo · low"))
    setup.mockInput.pressKey("F7")
    await waitForFrame(setup, (frame) => frame.includes("high"))
    agent.resolve(new Response(null, { status: 204 }))
    await setup.waitFor(() => mutations.length === 2)
    expect(mutations[1]).toEqual({
      type: "model",
      body: { model: { providerID: "demo", id: "second", variant: "low" } },
    })
    model.resolve(new Response(null, { status: 204 }))
    await setup.waitFor(() => mutations.length === 3)
    expect(mutations[2]).toEqual({
      type: "command",
      body: { name: "review", text: "selected input", files: [], agents: [], delivery: "steer" },
    })
  } finally {
    agent.resolve(new Response(null, { status: 204 }))
    model.resolve(new Response(null, { status: 204 }))
  }
})

async function selectSecond(setup: Awaited<ReturnType<typeof createAppFixture>>, variant: string) {
  setup.mockInput.pressKey("F8")
  await setup.waitForFrame(
    (frame) => frame.includes("Select model") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  const modelInput = setup.renderer.currentFocusedEditor
  await setup.mockInput.typeText("second")
  await setup.renderOnce()
  expect(modelInput?.plainText).toBe("second")
  setup.mockInput.pressEnter()
  // DialogSelect paints before its deferred focus callback. Wait for the new dialog's real input.
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Select variant") &&
      frame.includes(variant) &&
      setup.renderer.currentFocusedEditor instanceof InputRenderable &&
      setup.renderer.currentFocusedEditor !== modelInput,
  )
  await setup.mockInput.typeText(variant)
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe(variant)
  setup.mockInput.pressEnter()
}

async function waitForFrame(setup: Awaited<ReturnType<typeof createAppFixture>>, matches: (frame: string) => boolean) {
  await until(() => matches(setup.captureCharFrame()))
}
