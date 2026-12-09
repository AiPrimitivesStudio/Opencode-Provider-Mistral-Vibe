import { createKeyed, Plugin } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { checkUpdate, markNotified, pluginVersion, shouldNotify, type UpdateState } from "./update.js"

// The GUI part of the plugin (the ./gui-experimental bundle): the new-version
// toast in the desktop app, with an Upgrade action that opens the releases
// page. The check and its gates live in src/update.ts (surface-agnostic);
// this part owns the display and its own schema-validated durable store.
// At most one toast per 30-day window; the 'updateCheck' option silences it.

const UpdateStateSchema = Schema.Struct({
  available: Schema.NullOr(Schema.String),
  lastCheck: Schema.Number,
  lastNotifiedAt: Schema.NullOr(Schema.Number),
})

type Persisted = { available: string | null; lastCheck: number; lastNotifiedAt: number | null }

const fromPersisted = (stored: Persisted): UpdateState => ({
  available: stored.available ?? undefined,
  lastCheck: stored.lastCheck,
  lastNotifiedAt: stored.lastNotifiedAt ?? undefined,
})

const toPersisted = (state: UpdateState): Persisted => ({
  available: state.available ?? null,
  lastCheck: state.lastCheck,
  lastNotifiedAt: state.lastNotifiedAt ?? null,
})

const RELEASES_URL = "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/releases"

export default Plugin.define({
  setup(ctx) {
    const config = resolveConfig(ctx.options)
    if (!config.updateCheck) return
    const store = ctx.storage.store("update", {
      schema: UpdateStateSchema,
      initial: { available: null, lastCheck: 0, lastNotifiedAt: null },
    })
    // The durable store loads async in a window: run the check keyed on the
    // loaded value, the documented way to run async work from a sync setup.
    createKeyed(
      () => store.value,
      (stored) => {
        const deps = {
          read: async () => fromPersisted(stored),
          write: async (next: UpdateState) => store.set(toPersisted({ ...fromPersisted(stored), ...next })),
        }
        void checkUpdate(pluginVersion(), config.updateCheck, deps).then((update) => {
          if (!shouldNotify(update, Date.now())) return
          ctx.toast.show({
            title: "opencode-mistral-vibe update available",
            description: `Version ${update.available} is available. Update with: opencode plugin update. Ride the rolling latest: opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest`,
            variant: "default",
            actions: [{ label: "Upgrade", run: () => ctx.system.openExternal(RELEASES_URL) }],
          })
          void markNotified(deps)
        })
      },
    )
  },
})
