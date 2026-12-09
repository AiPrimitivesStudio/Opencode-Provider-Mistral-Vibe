import { Plugin } from "@opencode/plugin/tui"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { checkUpdate, markNotified, pluginVersion, shouldNotify, type UpdateState } from "./update.js"

// The TUI part of the plugin: the new-version toast. The check and its
// gates live in src/update.ts (surface-agnostic); this part owns the
// display and its own durable store. At most one toast per 30-day window
// while an update is available, and the 'updateCheck' option silences it.

export default Plugin.define({
  id: "opencode.mistral-vibe.tui",
  setup(context) {
    const config = resolveConfig(context.options)
    if (!config.updateCheck) return
    const [state, mutate] = context.storage.store<UpdateState>("update", { initial: { lastCheck: 0 } })
    const deps = {
      read: async () => ({ ...state }) as UpdateState,
      write: async (next: UpdateState) =>
        void (await mutate((draft) => {
          draft.available = next.available
          draft.lastCheck = next.lastCheck
          draft.lastNotifiedAt = next.lastNotifiedAt
        })),
    }
    void checkUpdate(pluginVersion(), config.updateCheck, deps).then((update) => {
      if (!shouldNotify(update, Date.now())) return
      context.ui.toast.show({
        title: "opencode-mistral-vibe update available",
        message: `Version ${update.available} is available. Update with: opencode plugin update. Ride the rolling latest: opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest`,
        variant: "info",
      })
      void markNotified(deps)
    })
  },
})
