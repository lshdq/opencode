import { createMemo, createResource, createSignal, onCleanup, Show } from "solid-js"
import { useClipboard } from "../context/clipboard"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

type RemoteProfile = { name: string; ssh: string; port: number }
export type RemoteState = {
  phase: "off" | "connecting" | "connected" | "retrying" | "error"
  profile?: RemoteProfile
  message?: string
}

export type RemoteControl = {
  list(): Promise<readonly RemoteProfile[]>
  start(name: string): Promise<void>
  stop(): Promise<void>
  subscribe(notify: (state: RemoteState) => void): () => void
}

const status = {
  off: "Off",
  connecting: "Connecting",
  connected: "Connected",
  retrying: "Reconnecting",
  error: "Error",
}

export function DialogRemote(props: { remote: RemoteControl }) {
  const clipboard = useClipboard()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [state, setState] = createSignal<RemoteState>({ phase: "off" })
  const [loadError, setLoadError] = createSignal<string>()
  onCleanup(props.remote.subscribe(setState))

  // A broken or removed config must not hide the controls for a running tunnel.
  const [profiles] = createResource(() =>
    props.remote.list().catch((error) => {
      setLoadError(errorMessage(error))
      return []
    }),
  )
  const options = createMemo(() => {
    const active = state().phase !== "off" && state().phase !== "error"
    const profile = state().profile
    const items = (profiles() ?? [])
      .filter(
        (entry) => !active || profile?.name !== entry.name || profile.ssh !== entry.ssh || profile.port !== entry.port,
      )
      .map((entry) => ({
        value: `profile:${entry.name}`,
        title: `${active ? "Switch to" : "Connect to"} ${entry.name}`,
        description: `${entry.ssh}:${entry.port}`,
        onSelect: () => void props.remote.start(entry.name).catch(toast.error),
      }))
    if (!active) return items

    const stop = {
      value: "stop",
      title: "Stop remote access",
      onSelect: () => void props.remote.stop().catch(toast.error),
    }
    if (!profile) return [stop, ...items]
    const address = `127.0.0.1:${profile.port}`
    const copy = {
      value: "copy",
      title: "Copy client SSH command",
      description: `${profile.ssh}:${profile.port}`,
      onSelect: () => {
        const command = `ssh -N -o ExitOnForwardFailure=yes -L ${address}:${address} ${profile.ssh}`
        void clipboard
          .write(command)
          .then(() => toast.show({ variant: "success", message: "SSH command copied" }), toast.error)
      },
    }
    return [stop, copy, ...items]
  })

  return (
    <DialogSelect
      title={["Remote", status[state().phase], state().profile?.name].filter(Boolean).join(" · ")}
      renderFilter={false}
      options={options()}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <Show when={!loadError()}>
            <text fg={theme.text.muted}>
              {profiles.loading ? "Loading profiles…" : "Add profiles to global remote.jsonc"}
            </text>
          </Show>
        </box>
      }
      footer={
        <Show when={loadError() || state().message}>
          <box>
            <Show when={loadError()}>{(error) => <text fg={theme.text.feedback.error.base}>{error()}</text>}</Show>
            <Show when={state().message}>{(message) => <text fg={theme.text.muted}>{message()}</text>}</Show>
          </box>
        </Show>
      }
    />
  )
}
