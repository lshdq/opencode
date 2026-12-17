/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { DialogRemote, type RemoteControl, type RemoteState } from "../../src/component/dialog-remote"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const first = { name: "工作1", ssh: "relay", port: 14096 }
const second = { name: "Work2", ssh: "relay", port: 14097 }

test("starts and switches profiles, copies the active tunnel and closes without stopping", async () => {
  await using fixture = await renderRemote({ phase: "off" }, async () => [first, second])
  const app = fixture.app
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Connect to 工作1")
  app.mockInput.pressEnter()
  expect(fixture.calls).toEqual(["工作1"])
  fixture.notify({ phase: "connected", profile: first })
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Connected · 工作1")
  expect(app.captureCharFrame()).toContain("Switch to Work2")
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  expect(fixture.copied).toEqual(["ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14096:127.0.0.1:14096 relay"])
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  fixture.notify({ phase: "connecting", profile: second })
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Connecting · Work2")
  app.mockInput.pressEscape()
  await app.renderOnce()
  expect(fixture.calls).toEqual(["工作1", "Work2"])
  expect(fixture.listeners.size).toBe(0)
})

test.each(["connecting", "retrying", "connected"] as const)("can stop while %s with a broken config", async (phase) => {
  await using fixture = await renderRemote(
    { phase, profile: first },
    async () => {
      throw new Error("Invalid remote.jsonc")
    },
    44,
  )
  const app = fixture.app
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Invalid remote.jsonc")
  expect(app.captureCharFrame()).toContain("Stop remote access")
  if (phase === "retrying") expect(app.captureCharFrame()).toContain("Reconnecting")
  app.mockInput.pressEnter()
  expect(fixture.calls).toEqual(["stop"])
  fixture.notify({ phase: "off" })
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("Stop remote access")
  expect(app.captureCharFrame()).toContain("Invalid remote.jsonc")
})

test("shows tunnel errors and allows retry", async () => {
  await using fixture = await renderRemote(
    { phase: "error", profile: first, message: "Forwarding failed" },
    async () => [first],
  )
  await fixture.app.renderOnce()
  expect(fixture.app.captureCharFrame()).toContain("Forwarding failed")
  fixture.app.mockInput.pressEnter()
  expect(fixture.calls).toEqual(["工作1"])
})

test("points to global remote.jsonc when no profiles exist", async () => {
  await using fixture = await renderRemote({ phase: "off" }, async () => [])
  await fixture.app.renderOnce()
  expect(fixture.app.captureCharFrame()).toContain("Add profiles to global remote.jsonc")
})

async function renderRemote(initial: RemoteState, list: RemoteControl["list"], width = 100) {
  const calls: string[] = []
  const copied: string[] = []
  const listeners = new Set<(state: RemoteState) => void>()
  const remote: RemoteControl = {
    list,
    async start(name) {
      calls.push(name)
    },
    async stop() {
      calls.push("stop")
    },
    subscribe(notify) {
      listeners.add(notify)
      notify(initial)
      return () => listeners.delete(notify)
    },
  }
  function Open() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <DialogRemote remote={remote} />))
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts clipboard={{ read: async () => undefined, write: async (text) => void copied.push(text) }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <Open />
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height: 24, kittyKeyboard: true },
  )
  return {
    app,
    calls,
    copied,
    listeners,
    notify: (state: RemoteState) => listeners.forEach((notify) => notify(state)),
    [Symbol.asyncDispose]: async () => app.renderer.destroy(),
  }
}
