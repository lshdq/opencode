import { expect, test } from "bun:test"
import { createAppFixture } from "../../fixture/app"
import { tmpdir } from "../../fixture/fixture"
import { directory, json } from "../../fixture/tui-client"

const parentID = "ses_prompt_parent"
const childID = "ses_prompt_child"
// The narrow footer can truncate the subagent label beside its activity count.
const childLabel = /Suba(?:gent working|[a-z]*\.{3}[a-z]*king)/

test.each([
  { width: 100, animations: true },
  { width: 36, animations: false },
])("prompt footer shows session, subagent, and shell activity at width $width with animations=$animations", async (options) => {
  await using state = await tmpdir()
  const session = (id: string, parentID?: string) => ({
    id, parentID, title: id, projectID: "proj_test", location: { directory },
    agent: "build", model: { providerID: "provider", id: "model" }, cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  })
  const app = await createAppFixture({
    state: state.path,
    width: options.width,
    height: 30,
    args: { sessionID: parentID },
    config: { animations: options.animations, tabs: { mode: "off" } },
    fetch(url) {
      if (url.pathname === `/api/session/${parentID}`) return json({ data: session(parentID) })
      if (url.pathname === `/api/session/${childID}`) return json({ data: session(childID, parentID) })
      if (url.pathname === "/api/session" && url.searchParams.get("parentID") === parentID)
        return json({ data: [session(childID, parentID)], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
    },
  })

  try {
    await app.ready
    await app.waitForFrame((frame) => frame.includes("packages/tui"))
    const emit = (id: string, type: "session.execution.started" | "session.execution.succeeded") => {
      app.events.emit({
        id: `evt_${id}_${type}_${Date.now()}`,
        type,
        created: Date.now(),
        durable: { aggregateID: id, seq: type === "session.execution.started" ? 1 : 2, version: 1 },
        data: { sessionID: id },
        location: { directory },
      })
    }
    const startShell = (id: string, sessionID: string) => {
      app.events.emit({
        id: `evt_${id}_created`,
        type: "shell.created",
        created: Date.now(),
        location: { directory },
        data: {
          info: {
            id,
            status: "running",
            command: "example",
            cwd: directory,
            shell: "sh",
            file: `${directory}/${id}.out`,
            metadata: { sessionID },
            time: { started: Date.now() },
          },
        },
      })
    }
    const endShell = (id: string, status: "exited" | "killed") => {
      app.events.emit({
        id: `evt_${id}_exited`,
        type: "shell.exited",
        created: Date.now(),
        location: { directory },
        data: { id, status },
      })
    }

    startShell("sh_prompt_other", "ses_prompt_other")
    startShell("sh_prompt_first", parentID)
    const shell = await app.waitForFrame((frame) => frame.includes("Shell running"))
    const shellRow = shell.split("\n").find((line) => line.includes("Shell running"))
    expect(shellRow).toMatch(options.animations ? /^\s*[■⬝]{8}[ \t]+Shell running/ : /\[⋯\] Shell running/)
    expect(shell).not.toContain("esc interrupt")
    expect(shell).not.toContain("esc again to interrupt")

    // The other session's shell is still running, but the current session is idle again.
    endShell("sh_prompt_first", "exited")
    await app.waitForFrame((frame) => frame.includes("packages/tui") && !frame.includes("Shell running"))

    emit(childID, "session.execution.started")
    const child = await app.waitForFrame((frame) => childLabel.test(frame))
    expect(child).not.toContain("Shell running")
    const footerRow = child.split("\n").findIndex((line) => childLabel.test(line))
    expect(child).not.toContain("esc interrupt")
    expect(child).not.toContain("esc again to interrupt")
    if (!options.animations) expect(child).toContain("[⋯]")
    else {
      expect(child).not.toContain("[⋯]")
      // Keep the marker and label on the same footer row, not an unrelated animated row.
      expect(child.split("\n")[footerRow]).toMatch(
        /^\s*[■⬝]{8}[ \t]+Subagent working/,
      )
    }

    // The narrow case checks the Shell and subagent labels individually. At wide widths both
    // counters fit alongside the status label, so we can also check their order during overlap.
    if (options.width >= 80) {
      startShell("sh_prompt_second", parentID)
      await app.waitForFrame((frame) => frame.includes("Subagent working") && frame.includes("1 shell"))
    }
    emit(parentID, "session.execution.started")
    const parent = await app.waitForFrame((frame) => frame.includes("esc interrupt") && !childLabel.test(frame))
    expect(parent).not.toContain("Shell running")

    emit(parentID, "session.execution.succeeded")
    await app.waitForFrame((frame) => childLabel.test(frame) && !frame.includes("esc interrupt"))
    emit(childID, "session.execution.succeeded")
    if (options.width >= 80) {
      await app.waitForFrame((frame) => frame.includes("Shell running") && !frame.includes("esc interrupt"))
      startShell("sh_prompt_third", parentID)
      await app.waitForFrame((frame) => frame.includes("Shell running") && frame.includes("2 shells"))
      endShell("sh_prompt_second", "killed")
      await app.waitForFrame((frame) => frame.includes("Shell running") && frame.includes("1 shell"))
      endShell("sh_prompt_third", "exited")
    }

    const idle = await app.waitForFrame(
      (frame) => frame.includes("packages/tui") && !childLabel.test(frame) && !frame.includes("Shell running"),
    )
    expect(idle.split("\n")[footerRow]).not.toMatch(/[■⬝]{8}|\[⋯\]/)
  } finally {
    await app[Symbol.asyncDispose]()
  }
})
