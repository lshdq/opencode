import { afterEach, expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"
import { takeDraft } from "../src/component/prompt/draft-stash"

const directory = "/tmp/opencode/packages/tui"
const location = {
  directory,
  project: { id: "project", directory: "/tmp/opencode", canonical: "/tmp/opencode" },
}

afterEach(() => {
  // A rejected send keeps its draft when the session unmounts.
  takeDraft("ses_signed_out")
})

const gateway = { id: "litellm", name: "LiteLLM", experimental: { identity: "acme" } }
const demo = { id: "demo", name: "Demo" }

// A fork retains its original unavailable selection; resuming must not reselect a signed-out model.
async function launch(provider: typeof gateway | typeof demo, mode: "resume" | "fork") {
  const prompts: string[] = []
  const switches: unknown[] = []
  const session = {
    id: "ses_signed_out",
    title: "Signed out",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: provider.id, id: "chat" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const setup = await createAppFixture({
    config: { animations: false },
    width: 100,
    height: 30,
    args: mode === "fork" ? { sessionID: "ses_original", fork: true } : { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session/ses_original/fork") return json({ data: session })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [provider] })
      if (url.pathname === "/api/model") return json({ location, data: [] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/model`) {
        switches.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${session.id}/prompt` && request.method === "POST") {
        prompts.push(session.id)
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  return { setup, prompts, switches }
}

test.each([gateway, demo])("resume with an empty catalog warns instead of sending to $id", async (provider) => {
  const run = await launch(provider, "resume")
  await using setup = run.setup
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Build · No provider selected"))
  await setup.mockInput.typeText("NO_MODEL")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Connect an integration to send prompts"))
  expect(run.switches).toEqual([])
  expect(run.prompts).toEqual([])
})

test("sends the prompt when the unavailable model's provider uses an identity, so the server asks for its sign-in", async () => {
  const run = await launch(gateway, "fork")
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("chat (unavailable)"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.prompts.length === 1)
  expect(setup.captureCharFrame()).not.toContain("Model unavailable")
})

test("keeps an unavailable model's prompt when its provider uses no identity", async () => {
  const run = await launch(demo, "fork")
  await using setup = run.setup

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("chat (unavailable)"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Model unavailable"))
  expect(run.prompts).toEqual([])
})
