import { createStore } from "solid-js/store"
import { dedupeWith } from "effect/Array"
import { createSimpleContext } from "./helper"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, useContext } from "solid-js"
import { useEvent } from "./event"
import path from "path"
import { useTuiPaths } from "./runtime"
import { useArgs } from "./args"
import { RGBA } from "@opentui/core"
import { readJson, writeJsonAtomic } from "../util/persistence"
import {
  createModelPreferenceRepository,
  cycleModelVariant,
  favoriteModels,
  modelPreferenceKey,
  normalizeModelVariant,
  recentModels,
  type ModelPreference,
  type ModelPreferenceModel,
} from "../model-preference"
import { useTheme } from "./theme"
import { useConfig, useNewDesigns } from "../config"
import { useToast } from "../ui/toast"
import { useRoute } from "./route"
import { SessionTabsContext } from "./session-tabs"
import { useClient } from "./client"
import { locationKey, useData } from "./data"
import { usePermission } from "./permission"
import { useLocation } from "./location"
import { parse } from "../util/model"
import type { LocationRef } from "@opencode/client"

export const {
  use: useLocal,
  provider: LocalProvider,
  context: LocalContext,
} = createSimpleContext({
  name: "Local",
  init: () => {
    const client = useClient()
    const config = useConfig().data
    const data = useData()
    const toast = useToast()
    const theme = useTheme()
    const newDesigns = useNewDesigns()
    const route = useRoute()
    const tabs = useContext(SessionTabsContext)
    const paths = useTuiPaths()
    const args = useArgs()
    const event = useEvent()
    const permission = usePermission()
    const location = useLocation()
    // A focused embedded session (such as a /btw side panel) receives model and variant changes instead of the route.
    const [focusedSession, setFocusedSession] = createSignal<string>()
    const routedSessionID = () => (route.data.type === "session" ? route.data.sessionID : undefined)
    const activeSessionID = () => focusedSession() ?? routedSessionID()
    const isSide = (sessionID: string | undefined) =>
      sessionID !== undefined && data.session.sideParent(sessionID) !== undefined
    createEffect(
      on(
        routedSessionID,
        () => setFocusedSession(undefined),
        { defer: true },
      ),
    )

    const models = () => data.location.model.list(location.ref)
    const providers = () => data.location.provider.list(location.ref)

    // Indexed because the model picker looks up every model, and catalogs such as OpenRouter's hold thousands.
    const modelIndex = createMemo(
      () =>
        new Map(
          (models() ?? []).map((item) => [modelPreferenceKey({ providerID: item.providerID, modelID: item.id }), item]),
        ),
    )

    function findModel(model: ModelPreferenceModel) {
      return modelIndex().get(modelPreferenceKey(model))
    }

    function isModelValid(model: ModelPreferenceModel) {
      return !!findModel(model)
    }

    function getFirstValidModel(...modelFns: (() => ModelPreferenceModel | undefined)[]) {
      for (const modelFn of modelFns) {
        const model = modelFn()
        if (model && isModelValid(model)) return model
      }
    }

    function createAgent() {
      const locationRouteKey = (value: LocationRef) => JSON.stringify([value.directory, value.workspaceID])
      const homeLocation = createMemo(() =>
        route.data.type === "home" ? (route.data.location ?? data.location.default()) : undefined,
      )
      const homeRouteKey = createMemo(() => {
        const value = homeLocation()
        return value ? locationRouteKey(value) : undefined
      })
      const [homeLocationReady, setHomeLocationReady] = createSignal(false)
      const [agentStore, setAgentStore] = createStore({
        current: undefined as string | undefined,
        draftBySession: {} as Record<string, { agent?: string } | undefined>,
        newSession: undefined as { location: LocationRef; routeKey: string; agent?: string } | undefined,
      })
      const routeLocation = createMemo(() =>
        route.data.type === "home"
          ? agentStore.newSession?.routeKey === homeRouteKey()
            ? (agentStore.newSession?.location ?? homeLocation() ?? data.location.default())
            : (homeLocation() ?? data.location.default())
          : location.ref,
      )
      const primaryAgents = createMemo(() =>
        (data.location.agent.list(routeLocation()) ?? []).filter((agent) => agent.mode !== "subagent"),
      )
      const agents = createMemo(() => primaryAgents().filter((agent) => !agent.hidden))
      const visibleAgents = createMemo(() =>
        (data.location.agent.list(routeLocation()) ?? []).filter((agent) => !agent.hidden),
      )
      createEffect(
        on(
          homeRouteKey,
          () => {
            setHomeLocationReady(false)
            const target = homeLocation()
            const routeKey = homeRouteKey()
            if (target && routeKey)
              setAgentStore("newSession", {
                location: target,
                routeKey,
                agent: args.agent,
              })
          },
          { defer: true },
        ),
      )
      createEffect(
        on(
          () => JSON.stringify(location.ref),
          () => {
            const ref = location.ref
            if (route.data.type !== "home" || !ref) return
            const routeKey = homeRouteKey()
            if (!routeKey) return
            // Ignore a stale session location until Home has applied its route location;
            // subsequent changes are explicit Home overrides such as /cd.
            if (!homeLocationReady()) {
              if (routeKey !== locationRouteKey(ref)) return
              setHomeLocationReady(true)
            }
            setAgentStore("newSession", {
              location: ref,
              routeKey,
              agent: agentStore.newSession?.agent ?? args.agent,
            })
          },
          { defer: true },
        ),
      )
      onCleanup(event.on("session.deleted", (evt) => setAgentStore("draftBySession", evt.data.sessionID, undefined)))
      onCleanup(
        event.on("session.agent.selected", (evt) => {
          // Keep an entry after acknowledgment: CLI defaults must not override a user's later choice.
          if (agentStore.draftBySession[evt.data.sessionID]?.agent === evt.data.agent)
            setAgentStore("draftBySession", evt.data.sessionID, { agent: undefined })
        }),
      )
      const colors = createMemo(() => {
        // The new designs palette keeps its vivid accent at 400; 200 there is a muted tint.
        const step = newDesigns() ? 400 : 200
        return dedupeWith(
          theme.categorical.map((scale) => scale[step]),
          (first, second) => first.equals(second),
        )
      })
      return {
        list() {
          return agents()
        },
        current(sessionID = activeSessionID()) {
          const draft = sessionID ? agentStore.draftBySession[sessionID] : undefined
          const selected = sessionID
            ? (draft?.agent ??
              (draft ? undefined : args.agent) ??
              data.session.get(sessionID)?.agent ??
              agentStore.current)
            : agentStore.newSession
              ? agentStore.newSession.agent
              : agentStore.current
          // A command can switch the session to a hidden agent, which stays out of the list but is still in use.
          return primaryAgents().find((agent) => agent.id === selected) ?? agents().at(0)
        },
        set(id: string) {
          const sessionID = activeSessionID()
          // A /btw side thread keeps the agent it inherited from its main session.
          if (isSide(sessionID)) return
          if (!agents().some((agent) => agent.id === id))
            return toast.show({
              variant: "warning",
              message: `Agent not found: ${id}`,
              duration: 3000,
            })
          batch(() => {
            const changed = this.current()?.id !== id
            if (changed) model.remember()
            setAgentStore("current", id)
            if (sessionID) setAgentStore("draftBySession", sessionID, { agent: id })
            if (route.data.type === "home" && agentStore.newSession) setAgentStore("newSession", "agent", id)
            // Retain both selections while agent and model commits arrive separately.
            const selected = changed && sessionID ? model.current() : undefined
            if (selected) model.set(selected)
          })
        },
        resetNewSession(target: LocationRef) {
          setAgentStore("newSession", {
            location: target,
            routeKey: locationRouteKey(target),
            agent: args.agent,
          })
        },
        move(direction: 1 | -1) {
          batch(() => {
            const current = this.current()
            if (!current) return
            let next = agents().findIndex((agent) => agent.id === current.id) + direction
            if (next < 0) next = agents().length - 1
            if (next >= agents().length) next = 0
            const value = agents()[next]
            this.set(value.id)
          })
        },
        color(id: string) {
          const index = visibleAgents().findIndex((agent) => agent.id === id)
          if (index === -1) return colors()[0]
          const agent = visibleAgents()[index]

          if (agent?.color) return RGBA.fromHex(agent.color)
          return colors()[index % colors().length]
        },
      }
    }

    const agent = createAgent()

    function createModel() {
      type ModelSelection = ModelPreferenceModel & { variant?: string }
      const [preferences, setPreferences] = createStore<ModelPreference & { ready: boolean }>({
        ready: false,
        recent: [],
        favorite: [],
        variant: {},
      })
      const [selectionState, setSelectionState] = createStore<{
        newSessionModelByLocationAgent: Record<string, ModelPreferenceModel | undefined>
        selectionBySessionAgent: Record<string, Record<string, ModelSelection | undefined> | undefined>
        resumeBySession: Record<string, { selection?: ModelSelection } | undefined>
      }>({
        newSessionModelByLocationAgent: {},
        selectionBySessionAgent: {},
        resumeBySession: {},
      })

      const repository = createModelPreferenceRepository(path.join(paths.state, "model.json"))
      const homeEdits = new Map<string, string>()
      const pendingSelectionCommits = new Map<string, { agentID: string; selection: string }>()
      const selectionKey = (value: ModelSelection) =>
        `${modelPreferenceKey(value)}:${normalizeModelVariant(value.variant) ?? "default"}`

      function applyPreferences(value: ModelPreference) {
        batch(() => {
          setPreferences("recent", value.recent)
          setPreferences("favorite", value.favorite)
          setPreferences("variant", value.variant)
          setPreferences("ready", true)
        })
      }

      onCleanup(repository.subscribe(applyPreferences))

      const configuredModel = createMemo(() => {
        const entry = data.location.config
          .list(location.ref)
          ?.findLast((entry) => entry.type === "document" && entry.info.model !== undefined)
        const configured = entry?.type === "document" ? entry.info.model : undefined
        if (!configured) return
        return typeof configured === "string"
          ? { ...parse(configured), variant: undefined }
          : { providerID: configured.providerID, modelID: configured.model, variant: configured.variant }
      })

      const fallbackModel = createMemo(() => {
        if (args.model) {
          const { providerID, modelID } = parse(args.model)
          if (isModelValid({ providerID, modelID })) {
            return {
              providerID,
              modelID,
            }
          }
        }

        const configured = configuredModel()
        if (configured && isModelValid(configured)) return configured

        for (const item of preferences.recent) {
          if (isModelValid(item)) {
            return item
          }
        }

        const model = models()?.[0]
        if (!model) return undefined
        return {
          providerID: model.providerID,
          modelID: model.id,
        }
      })

      const newSessionSelection = createMemo(() => {
        const a = agent.current()
        const model = getFirstValidModel(
          () => a && selectionState.newSessionModelByLocationAgent[locationAgentKey(a.id)],
          () => a?.model && { providerID: a.model.providerID, modelID: a.model.id },
          fallbackModel,
        )
        return model && preferredSelection(model)
      })

      const currentSelection = createMemo<ModelSelection | undefined>(() => {
        const sessionID = activeSessionID()
        return sessionID ? sessionSelection(sessionID) : newSessionSelection()
      })

      const currentModel = createMemo(() => {
        const selection = currentSelection()
        if (!selection) return
        return { providerID: selection.providerID, modelID: selection.modelID }
      })

      function locationAgentKey(agentID: string) {
        const ref = location.ref ?? data.location.default()
        return `${JSON.stringify([ref.directory, ref.workspaceID])}:${agentID}`
      }

      function preferredSelection(model: ModelPreferenceModel): ModelSelection {
        const configured = agent.current()?.model
        const fallback = configuredModel()
        const preferred = preferences.variant[modelPreferenceKey(model)]
        const variant = normalizeModelVariant(
          preferred ??
            (configured?.providerID === model.providerID && configured.id === model.modelID
              ? configured.variant
              : undefined) ??
            (fallback?.providerID === model.providerID && fallback.modelID === model.modelID
              ? fallback.variant
              : undefined),
        )
        const info = findModel(model)
        return { ...model, variant: info?.variants.some((item) => item.id === variant) ? variant : undefined }
      }

      function durableSelection(sessionID: string): ModelSelection | undefined {
        const model = data.session.get(sessionID)?.model
        if (!model) return
        return {
          providerID: model.providerID,
          modelID: model.id,
          variant: normalizeModelVariant(model.variant),
        }
      }

      function sessionSelection(sessionID: string) {
        const current = agent.current(sessionID)
        if (!current) return
        const session = data.session.get(sessionID)
        const resume = selectionState.resumeBySession[sessionID]
        if (resume) {
          // Session metadata, the target catalog and its configured default can arrive in any order.
          const ref = location.ref ?? data.location.default()
          if (!session || locationKey(session.location) !== locationKey(ref)) return
          if (resume.selection && isModelValid(resume.selection)) return supportedSelection(resume.selection)
          if (data.location.config.list(ref) === undefined && !data.location.config.error(ref)) return
          return newSessionSelection()
        }
        const selected =
          selectionState.selectionBySessionAgent[sessionID]?.[current.id] ??
          (!session?.agent || session.agent === current.id ? durableSelection(sessionID) : undefined)
        return selected ? supportedSelection(selected) : newSessionSelection()
      }

      function supportedSelection(selected: ModelSelection) {
        const info = findModel(selected)
        return {
          ...selected,
          variant:
            !info || info.variants.some((variant) => variant.id === selected.variant) ? selected.variant : undefined,
        }
      }

      function setSessionSelection(sessionID: string, agentID: string, selection: ModelSelection | undefined) {
        batch(() => {
          setSelectionState("resumeBySession", sessionID, undefined)
          setSelectionState("selectionBySessionAgent", sessionID, {
            ...selectionState.selectionBySessionAgent[sessionID],
            [agentID]: selection,
          })
        })
      }

      function setSessionDraft(sessionID: string, selection: ModelSelection) {
        const current = agent.current(sessionID)
        if (!current) return
        // An earlier send can be queued before trackSessionCommit runs. Even a return
        // to the saved value is a new choice until its own commit is acknowledged.
        setSessionSelection(sessionID, current.id, selection)
      }

      function selectModel(model: ModelPreferenceModel, inherited = false) {
        const sessionID = activeSessionID()
        if (sessionID) {
          const current = sessionSelection(sessionID)
          setSessionDraft(
            sessionID,
            current?.providerID === model.providerID && current.modelID === model.modelID
              ? current
              : preferredSelection(model),
          )
          return true
        }
        const current = agent.current()
        if (!current) return false
        const key = locationAgentKey(current.id)
        if (inherited) homeEdits.delete(key)
        else homeEdits.set(key, modelPreferenceKey(model))
        setSelectionState("newSessionModelByLocationAgent", key, model)
        return true
      }

      function reconcileSessionSelection(sessionID: string) {
        const expected = pendingSelectionCommits.get(sessionID)
        const durable = durableSelection(sessionID)
        if (!expected || !durable || data.session.get(sessionID)?.agent !== expected.agentID) return
        if (selectionKey(durable) !== expected.selection) return
        pendingSelectionCommits.delete(sessionID)
        setSelectionState("resumeBySession", sessionID, undefined)
        // Inactive agents keep their remembered choices after another agent commits.
        if (agent.current(sessionID)?.id !== expected.agentID) return
        const draft = selectionState.selectionBySessionAgent[sessionID]?.[expected.agentID]
        if (draft && selectionKey(draft) === expected.selection)
          setSessionSelection(sessionID, expected.agentID, undefined)
      }

      onCleanup(event.on("session.model.selected", (evt) => reconcileSessionSelection(evt.data.sessionID)))
      onCleanup(event.on("session.agent.selected", (evt) => reconcileSessionSelection(evt.data.sessionID)))

      onCleanup(
        event.on("session.deleted", (evt) => {
          pendingSelectionCommits.delete(evt.data.sessionID)
          setSelectionState("resumeBySession", evt.data.sessionID, undefined)
          setSelectionState("selectionBySessionAgent", evt.data.sessionID, undefined)
        }),
      )

      function parseSelection(value: ModelSelection | undefined) {
        if (!value) {
          return {
            provider: "Connect a provider",
            model: "No provider selected",
            reasoning: false,
          }
        }
        const provider = providers()?.find((item) => item.id === value.providerID)
        const info = findModel(value)
        return {
          provider: provider?.name ?? value.providerID,
          model: info?.name ?? `${value.modelID} (unavailable)`,
          reasoning: (info?.variants?.length ?? 0) !== 0,
        }
      }
      const parsedCurrent = createMemo(() => parseSelection(currentSelection()))

      return {
        current(sessionID?: string) {
          if (!sessionID) return currentModel()
          const selection = sessionSelection(sessionID)
          if (!selection) return
          return { providerID: selection.providerID, modelID: selection.modelID }
        },
        selection(sessionID?: string) {
          return sessionID ? sessionSelection(sessionID) : currentSelection()
        },
        resume(sessionID: string, source: "current" | "startup" = "current") {
          if (source === "current" && route.data.type === "session" && route.data.sessionID === sessionID) return
          if (tabs?.visited(sessionID) && selectionState.selectionBySessionAgent[sessionID]) return
          // Capture before switching locations. A late acknowledgment from a closed tab
          // must not clear the new resume selection.
          const selection = source === "current" ? currentSelection() : undefined
          pendingSelectionCommits.delete(sessionID)
          setSelectionState("selectionBySessionAgent", sessionID, undefined)
          setSelectionState("resumeBySession", sessionID, { selection })
        },
        remember() {
          const sessionID = activeSessionID()
          const current = agent.current()
          const selection = currentSelection()
          if (!sessionID || !current || !selection) return
          setSessionSelection(sessionID, current.id, { ...selection })
        },
        available(model = currentModel()) {
          return model ? isModelValid(model) : false
        },
        trackSessionCommit(
          sessionID: string,
          value: {
            providerID: string
            id: string
            variant?: string
          },
          agentID: string,
        ) {
          const model = { providerID: value.providerID, modelID: value.id, variant: value.variant }
          // Creation already recorded the first choice, so it may never emit a model event.
          if (route.data.type === "home" && homeEdits.get(locationAgentKey(agentID)) === modelPreferenceKey(model))
            setSessionSelection(sessionID, agentID, undefined)
          const committed = {
            agentID,
            selection: selectionKey(model),
          }
          pendingSelectionCommits.set(sessionID, committed)
          // An unchanged model emits no event; the agent may be the only durable change.
          reconcileSessionSelection(sessionID)
          return () => {
            if (pendingSelectionCommits.get(sessionID) === committed) pendingSelectionCommits.delete(sessionID)
          }
        },
        get ready() {
          return preferences.ready
        },
        get catalogReady() {
          return models() !== undefined
        },
        recent() {
          return preferences.recent
        },
        favorite() {
          return preferences.favorite
        },
        parsed(sessionID?: string) {
          return sessionID ? parseSelection(sessionSelection(sessionID)) : parsedCurrent()
        },
        cycle(direction: 1 | -1) {
          const current = currentSelection()
          if (!current) return
          const recent = preferences.recent.filter(isModelValid)
          const index = recent.findIndex((x) => x.providerID === current.providerID && x.modelID === current.modelID)
          let next = index === -1 ? (direction === 1 ? 0 : recent.length - 1) : index + direction
          if (next < 0) next = recent.length - 1
          if (next >= recent.length) next = 0
          const val = recent[next]
          if (!val) return
          selectModel({ ...val })
        },
        cycleFavorite(direction: 1 | -1) {
          const favorites = preferences.favorite.filter((item) => isModelValid(item))
          if (!favorites.length) {
            toast.show({
              variant: "info",
              message: "Add a favorite model to use this shortcut",
              duration: 3000,
            })
            return
          }
          const current = currentSelection()
          let index = -1
          if (current) {
            index = favorites.findIndex((x) => x.providerID === current.providerID && x.modelID === current.modelID)
          }
          if (index === -1) {
            index = direction === 1 ? 0 : favorites.length - 1
          } else {
            index += direction
            if (index < 0) index = favorites.length - 1
            if (index >= favorites.length) index = 0
          }
          const next = favorites[index]
          if (!next) return
          if (!selectModel({ ...next })) return
          if (isSide(activeSessionID())) return
          setPreferences("recent", recentModels(next, preferences.recent))
          void repository.addRecent(next).catch(() => undefined)
        },
        set(model: ModelPreferenceModel, options?: { recent?: boolean; inherited?: boolean }) {
          batch(() => {
            if (!isModelValid(model)) return
            if (!selectModel(model, options?.inherited)) return
            if (options?.recent && !isSide(activeSessionID())) {
              setPreferences("recent", recentModels(model, preferences.recent))
              void repository.addRecent(model).catch(() => undefined)
            }
          })
        },
        toggleFavorite(model: { providerID: string; modelID: string }) {
          batch(() => {
            if (!isModelValid(model)) return
            const exists = preferences.favorite.some(
              (x) => x.providerID === model.providerID && x.modelID === model.modelID,
            )
            setPreferences("favorite", favoriteModels(model, preferences.favorite, !exists))
            void repository.setFavorite(model, !exists).catch(() => undefined)
          })
        },
        variant: {
          selected(sessionID?: string) {
            return (sessionID ? sessionSelection(sessionID) : currentSelection())?.variant
          },
          current(sessionID?: string) {
            return this.selected(sessionID)
          },
          list() {
            const m = currentSelection()
            if (!m) return []
            return findModel(m)?.variants?.map((variant) => variant.id) ?? []
          },
          set(value: string | undefined) {
            const m = currentSelection()
            if (!m) return
            const sessionID = activeSessionID()
            if (sessionID) {
              setSessionDraft(sessionID, { ...m, variant: normalizeModelVariant(value) })
            }
            if (isSide(sessionID)) return
            const current = agent.current()
            if (route.data.type === "home" && current)
              homeEdits.set(locationAgentKey(current.id), modelPreferenceKey(m))
            setPreferences("variant", modelPreferenceKey(m), value ?? "default")
            void repository.saveVariant(m, value).catch(() => undefined)
          },
          cycle() {
            const variants = this.list()
            if (variants.length === 0) return
            this.set(cycleModelVariant(this.current(), variants))
          },
        },
      }
    }

    const model = createModel()

    function createSession() {
      const [sessionStore, setSessionStore] = createStore<{
        ready: boolean
        pinned: string[]
      }>({
        ready: false,
        pinned: [],
      })

      const filePath = path.join(paths.state, "session.json")
      const state = {
        pending: false,
      }

      function save() {
        if (!sessionStore.ready) {
          state.pending = true
          return
        }
        state.pending = false
        void writeJsonAtomic(filePath, {
          pinned: sessionStore.pinned,
        })
      }

      readJson<unknown>(filePath)
        .then((x) => {
          if (!x || typeof x !== "object") return
          const pinned = (x as Record<string, unknown>).pinned
          if (Array.isArray(pinned))
            setSessionStore(
              "pinned",
              pinned.filter((item): item is string => typeof item === "string"),
            )
        })
        .catch(() => {})
        .finally(() => {
          setSessionStore("ready", true)
          if (state.pending) save()
        })

      createEffect(() => {
        if (config.tabs.enabled || client.connection.status() !== "connected") return
        for (const id of sessionStore.pinned) {
          if (data.session.get(id) || data.session.missing(id)) continue
          void data.session.sync(id).catch(() => undefined)
        }
      })

      const slots = createMemo(() =>
        sessionStore.pinned
          .filter((id) => {
            const session = data.session.get(id)
            return session && !session.parentID && !data.session.sideParent(id) && session.time.archived === undefined
          })
          .slice(0, 9),
      )

      function prune(sessionID: string) {
        batch(() => {
          if (sessionStore.pinned.includes(sessionID)) {
            setSessionStore(
              "pinned",
              sessionStore.pinned.filter((x) => x !== sessionID),
            )
          }
          save()
        })
      }

      event.on("session.deleted", (evt) => {
        prune(evt.data.sessionID)
      })

      return {
        get ready() {
          return sessionStore.ready
        },
        focused: focusedSession,
        focus(sessionID: string | undefined) {
          setFocusedSession(sessionID)
        },
        pinned() {
          return sessionStore.pinned
        },
        slots,
        isPinned(sessionID: string) {
          return sessionStore.pinned.includes(sessionID)
        },
        togglePin(sessionID: string) {
          batch(() => {
            const exists = sessionStore.pinned.includes(sessionID)
            const next = exists
              ? sessionStore.pinned.filter((x) => x !== sessionID)
              : [...sessionStore.pinned, sessionID]
            setSessionStore("pinned", next)
            save()
          })
        },
        quickSwitch(slot: number) {
          const target = slots()[slot - 1]
          if (!target) return
          if (route.data.type === "session" && route.data.sessionID === target) return
          route.navigate({ type: "session", sessionID: target })
        },
      }
    }

    const session = createSession()

    const result = {
      model,
      agent,
      session,
      permission,
    }
    return result
  },
})
