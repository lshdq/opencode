/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { Show } from "solid-js"
import { RGBA } from "@opentui/core"
import { ConfigProvider, resolve, useConfig, type Info, type Interface } from "../src/config"
import { ThemeProvider, useTheme } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { PromptMetadataRow } from "../src/component/prompt/metadata"
import { DialogConfig } from "../src/component/dialog-config"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { Locale } from "../src/util/locale"
import { createAppFixture } from "./fixture/app"
import { emptyThemeSource } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"
import { TestTuiContexts } from "./fixture/tui-environment"

test("creation timestamps distinguish today, previous day and previous year", () => {
  const now = new Date(2026, 8, 22, 0, 1).getTime()
  expect(Locale.messageTime(new Date(2026, 8, 22, 0, 0, 59).getTime(), now)).toBe("00:00:59")
  expect(Locale.messageTime(new Date(2026, 8, 21, 23, 59, 59).getTime(), now)).toBe("2026-09-21 23:59:59")
  expect(Locale.messageTime(new Date(2026, 8, 21, 23, 59, 59).getTime(), now, 16)).toBe("09-21 23:59")
  const previousYear = new Date(2025, 8, 21, 23, 59, 59).getTime()
  expect(Locale.messageTime(previousYear, now, 16)).toBe("2025-09-21 23:59")
  expect(Locale.messageTime(previousYear, now, 15)).toBe("25-09-21 23:59")
  expect(Locale.messageTime(previousYear, now, 12)).toBe("250921 23:59")
})

test("the transcript timestamps delivered prompts and streaming replies once each", async () => {
  const model = { providerID: "fixture", id: "model" }
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const sessionID = "ses_timestamps"
  const pendingID = "msg_timestamp_pending"
  const assistantMessageID = "msg_timestamp_stream"
  const admitted = new Date(2025, 1, 3, 4, 5, 6).getTime()
  const delivered = new Date(2025, 1, 3, 5, 6, 7).getTime()
  const started = new Date(2025, 1, 3, 6, 7, 8).getTime()
  await using app = await createAppFixture({
    width: 80,
    height: 32,
    args: { sessionID },
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: { sidebar: "hide" },
      keybinds: { "session.toggle.timestamps": "f9" },
    },
    fetch: (url) => {
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            title: "Timestamp fixture",
            location: { directory },
            agent: "build",
            model,
            cost: 0,
            tokens,
            time: { created: 1, updated: 2 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`)
        return json({
          data: [{ id: "msg_historical", type: "user", text: "Previous prompt", time: { created: admitted - 1000 } }],
          cursor: {},
        })
      if (url.pathname === `/api/session/${sessionID}/inbox`)
        return json({
          data: [
            {
              id: pendingID,
              sessionID,
              type: "user",
              delivery: "steer",
              payload: { text: "Waiting prompt" },
              time: { created: admitted },
            },
          ],
        })
      return undefined
    },
  })

  const pending = await app.waitForFrame(
    (frame) => frame.includes("Previous prompt") && frame.includes("Waiting prompt"),
  )
  expect(pending).toContain("2025-02-03 04:05:05")
  expect(pending).not.toContain("04:05:06")

  app.events.emit({
    id: "evt_timestamp_delivery",
    created: delivered,
    type: "session.inbox.delivered",
    durable: { aggregateID: sessionID, seq: 1, version: 1 },
    data: { sessionID, inboxID: pendingID },
  })
  app.events.emit({
    id: "evt_timestamp_start",
    created: started + 1000,
    type: "session.step.started",
    durable: { aggregateID: sessionID, seq: 2, version: 1 },
    data: { sessionID, assistantMessageID, agent: "build", model, started },
  })
  app.events.emit({
    id: "evt_timestamp_text_started_1",
    created: started + 1001,
    type: "session.text.started",
    durable: { aggregateID: sessionID, seq: 3, version: 1 },
    data: { sessionID, assistantMessageID, ordinal: 0 },
  })
  app.events.emit({
    id: "evt_timestamp_text_1",
    created: started + 2000,
    type: "session.text.delta",
    data: { sessionID, assistantMessageID, ordinal: 0, delta: "First reply" },
  })
  const streaming = await waitForHighlightedFrame(app, (frame) => frame.includes("First reply"))
  expect(streaming).toContain("2025-02-03 05:06:07")
  expect(streaming).toContain("2025-02-03 06:07:08")

  app.events.emit({
    id: "evt_timestamp_text_ended_1",
    created: started + 2001,
    type: "session.text.ended",
    durable: { aggregateID: sessionID, seq: 4, version: 1 },
    data: { sessionID, assistantMessageID, ordinal: 0, text: "First reply" },
  })
  app.events.emit({
    id: "evt_timestamp_text_started_2",
    created: started + 2002,
    type: "session.text.started",
    durable: { aggregateID: sessionID, seq: 5, version: 1 },
    data: { sessionID, assistantMessageID, ordinal: 1 },
  })
  app.events.emit({
    id: "evt_timestamp_text_2",
    created: started + 3000,
    type: "session.text.ended",
    durable: { aggregateID: sessionID, seq: 6, version: 1 },
    data: { sessionID, assistantMessageID, ordinal: 1, text: "Continued reply" },
  })
  app.events.emit({
    id: "evt_timestamp_end",
    created: started + 5000,
    type: "session.step.ended",
    durable: { aggregateID: sessionID, seq: 7, version: 1 },
    data: { sessionID, assistantMessageID, cost: 0, tokens, finish: "stop" },
  })
  const completed = await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Continued reply") && frame.includes("Build · fixture/model"),
  )
  expect(completed.match(/06:07:08/g)).toHaveLength(1)

  app.resize(25, 32)
  const compact = await app.waitForFrame((frame) => frame.includes("2025-02-03 06:07") && !frame.includes("06:07:08"))
  expect(compact).toContain("2025-02-03 05:06")

  app.resize(22, 32)
  const narrow = await app.waitForFrame((frame) => frame.includes("25-02-03 06:07") && !frame.includes("2025-02-03"))
  expect(narrow).toContain("25-02-03 05:06")

  app.mockInput.pressKey("F9")
  const hidden = await app.waitForFrame((frame) => !frame.includes("25-02-03"))
  expect(hidden).toContain("Waiting prompt")
  expect(hidden).toContain("Continued reply")
  expect(app.config().session?.timestamps).toBe(false)
})

test.each(["dark", "light"] as const)("auto metadata renders the semantic token in %s without changing muted text", async (mode) => {
  let expected = RGBA.fromHex("#000000")
  let muted = expected
  function Metadata() {
    const theme = useTheme()
    expected = theme.text.permission.autoaccept
    muted = theme.text.muted
    return <PromptMetadataRow mode="normal" agent="Build" auto model="Model" provider="Provider" muted={false}
      highlight={theme.text.base} agentAlpha={1} modelAlpha={1} variantAlpha={1} />
  }
  const app = await testRender(() => (
    <ConfigProvider config={resolve({ theme: { mode } }, { terminalSuspend: true })}>
      <ThemeProvider mode={mode} source={emptyThemeSource}><Metadata /></ThemeProvider>
    </ConfigProvider>
  ), { width: 100, height: 2 })
  try {
    await app.waitForFrame((frame) => frame.includes("auto"))
    const spans = app.renderer.currentRenderBuffer.getSpanLines().flatMap((line) => line.spans)
    expect(spans.find((span) => span.text.includes("auto"))?.fg.toInts()).toEqual(expected.toInts())
    expect(spans.find((span) => span.text.includes("Provider"))?.fg.toInts()).toEqual(muted.toInts())
    expect(expected.toInts()).not.toEqual(muted.toInts())
  } finally { app.renderer.destroy() }
})

test("Settings key presses save the timestamp preference and a remount uses it", async () => {
  const persisted: { value: Info; writes: number } = { value: {}, writes: 0 }
  const service: Interface = {
    get: async () => persisted.value,
    update: async (change) => {
      const draft = structuredClone(persisted.value)
      change(draft)
      persisted.value = draft
      persisted.writes++
      return draft
    },
  }
  let enabled = () => false
  function Harness() {
    const config = useConfig()
    const dialog = useDialog()
    enabled = () => !!config.data.session.timestamps
    Keymap.createLayer(() => ({ commands: [{ bind: "f9", run: () => dialog.replace(() => <DialogConfig current="session.timestamps" />) }] }))
    return (
      <box>
        <text>Ready</text>
        <Show when={config.data.session.timestamps}>
          <text>Timestamps enabled</text>
        </Show>
      </box>
    )
  }
  const mount = () => testRender(() => (
    <ConfigProvider config={resolve(persisted.value, { terminalSuspend: true })} service={service}>
      <Keymap.Provider><ThemeProvider mode="dark" source={emptyThemeSource}>
        <TestTuiContexts><ToastProvider><DialogProvider><Harness /></DialogProvider></ToastProvider></TestTuiContexts>
      </ThemeProvider></Keymap.Provider>
    </ConfigProvider>
  ), { width: 90, height: 30 })
  const first = await mount()
  try {
    await first.waitForFrame((frame) => frame.includes("Timestamps enabled"))
    first.mockInput.pressKey("F9")
    await first.waitForFrame((frame) => frame.includes("Message timestamps"))
    first.mockInput.pressEnter()
    await first.waitFor(() => !enabled())
    expect(persisted.value.session?.timestamps).toBe(false)
    expect(persisted.writes).toBe(1)
  } finally { first.renderer.destroy() }
  const second = await mount()
  try {
    await second.waitForFrame((frame) => frame.includes("Ready"))
    expect(second.captureCharFrame()).not.toContain("Timestamps enabled")
    second.mockInput.pressKey("F9")
    await second.waitForFrame((frame) => frame.includes("Message timestamps"))
    second.mockInput.pressEnter()
    await second.waitFor(() => enabled())
    expect(persisted.value.session?.timestamps).toBe(true)
  } finally { second.renderer.destroy() }
})
