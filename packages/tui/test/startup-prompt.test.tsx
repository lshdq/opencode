import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"
import type { TuiInput } from "../src/app"
import { takeDraft } from "../src/component/prompt/draft-stash"

type SessionInput = { id?: string; location?: { directory: string }; model?: { providerID: string; id: string } }

const location = {
  directory: "/tmp/opencode/packages/tui",
  project: { id: "project", directory: "/tmp/opencode", canonical: "/tmp/opencode" },
}

function sessionInfo(record: SessionInput) {
  return {
    ...record,
    location: record.location ?? { directory: location.directory },
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

async function launch(args: TuiInput["args"], catalog?: () => Response | Promise<Response>) {
  // Other app tests can leave a home draft in the process-wide stash, which a later home view would restore.
  takeDraft(undefined)
  const sessions: SessionInput[] = [{ id: "ses_resume", model: { providerID: "demo", id: "history" } }]
  const switches: unknown[] = []
  const prompts: { sessionID: string; text: string }[] = []
  const setup = await createAppFixture({
    args,
    width: 100,
    height: 30,
    config: { animations: false, keybinds: { "session.new": "f6" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/config")
        return json([{ type: "document", info: { model: { providerID: "demo", model: "model", variant: "high" } } }])
      if (url.pathname === "/api/model" && catalog) return catalog()
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "history", providerID: "demo", name: "History", variants: [] },
            { id: "model", providerID: "demo", name: "Demo Model", variants: [{ id: "high" }] },
          ],
        })
      if (url.pathname === "/api/session" && request.method === "GET")
        return json({ data: sessions.map(sessionInfo), cursor: {} })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record: SessionInput = await request.json()
        sessions.push(record)
        return json({ data: sessionInfo(record) })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        const body: { text: string } = await request.json()
        prompts.push({ sessionID: url.pathname.split("/")[3] ?? "", text: body.text })
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_resume/model") switches.push(await request.json())
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) {
        const record = sessions.find((item) => item.id === url.pathname.split("/")[3])
        if (!record) return json({ message: "not found" }, { status: 404 })
        return json({ data: sessionInfo(record) })
      }
      return undefined
    },
  })
  return { setup, prompts, switches }
}

test("a --session startup prompt waits for the catalog when the saved model has gone offline", async () => {
  const release = Promise.withResolvers<void>()
  const run = await launch({ sessionID: "ses_resume", prompt: "WAIT_FOR_CATALOG" }, async () => {
    await release.promise
    return json({
      location,
      data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [{ id: "high" }] }],
    })
  })
  await using setup = run.setup
  try {
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("WAIT_FOR_CATALOG"))
    expect(run.switches).toEqual([])
    expect(run.prompts).toEqual([])
  } finally {
    release.resolve()
  }
  await setup.waitForFrame((frame) => frame.includes("Demo Model") && frame.includes("high"))
  await setup.waitFor(() => run.prompts.length > 0)
  expect(run.switches).toEqual([{ model: { providerID: "demo", id: "model", variant: "high" } }])
  expect(run.prompts).toEqual([{ sessionID: "ses_resume", text: "WAIT_FOR_CATALOG" }])
})

test("OPENCODE_ROUTE opens a saved session without writing until the first prompt", async () => {
  const previous = process.env.OPENCODE_ROUTE
  const story = process.env.OPENCODE_STORY
  process.env.OPENCODE_ROUTE = JSON.stringify({ type: "session", sessionID: "ses_resume" })
  delete process.env.OPENCODE_STORY
  const run = await launch({}).finally(() => {
    if (previous === undefined) delete process.env.OPENCODE_ROUTE
    else process.env.OPENCODE_ROUTE = previous
    if (story !== undefined) process.env.OPENCODE_STORY = story
  })
  await using setup = run.setup
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Demo Model Demo · high"))
  expect(run.switches).toEqual([])
  expect(run.prompts).toEqual([])
  await setup.mockInput.typeText("ROUTE_FIRST")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => run.prompts.length > 0)
  expect(run.switches).toEqual([{ model: { providerID: "demo", id: "model", variant: "high" } }])
  expect(run.prompts).toEqual([{ sessionID: "ses_resume", text: "ROUTE_FIRST" }])
})

test("a --continue startup prompt commits the configured model and variant instead of the saved model", async () => {
  const run = await launch({ continue: true, prompt: "CONTINUE_ONCE" })
  await using setup = run.setup
  await setup.ready
  await setup.waitFor(() => run.prompts.length > 0)
  expect(run.switches).toEqual([{ model: { providerID: "demo", id: "model", variant: "high" } }])
  expect(run.prompts).toEqual([{ sessionID: "ses_resume", text: "CONTINUE_ONCE" }])
})

test("a startup prompt sent to --session is not resubmitted by a later home view", async () => {
  const run = await launch({ sessionID: "ses_resume", prompt: "STARTUP_ONCE" })
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame(() => run.prompts.length === 1, { maxPasses: 120 })
  expect(run.switches).toEqual([{ model: { providerID: "demo", id: "model", variant: "high" } }])
  expect(run.prompts[0]).toEqual({ sessionID: "ses_resume", text: "STARTUP_ONCE" })

  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("Demo Model") && !frame.includes("STARTUP_ONCE"))
  await setup.mockInput.typeText("NEXT_PROMPT")
  await setup.waitForFrame((frame) => frame.includes("NEXT_PROMPT"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.prompts.length === 2)
  expect(run.prompts[1]?.text).toBe("NEXT_PROMPT")
  expect(run.prompts[1]?.sessionID).not.toBe("ses_resume")
})

test("a home startup prompt is submitted once and not refilled by a later home view", async () => {
  const run = await launch({ prompt: "HOME_ONCE" })
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame(() => run.prompts.length === 1, { maxPasses: 120 })
  expect(run.prompts[0]?.text).toBe("HOME_ONCE")

  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("Demo Model") && !frame.includes("HOME_ONCE"))
  await setup.mockInput.typeText("NEXT_PROMPT")
  await setup.waitForFrame((frame) => frame.includes("NEXT_PROMPT"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.prompts.length === 2)
  expect(run.prompts.map((item) => item.text)).toEqual(["HOME_ONCE", "NEXT_PROMPT"])
})

test("explicit newSessionID takes precedence over --continue for a startup prompt", async () => {
  const run = await launch({ continue: true, newSessionID: "ses_requested", prompt: "EXPLICIT_NEW" })
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame(() => run.prompts.length === 1, { maxPasses: 120 })
  expect(run.prompts).toEqual([{ sessionID: "ses_requested", text: "EXPLICIT_NEW" }])
})
