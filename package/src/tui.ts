import { Plugin } from "@opencode/plugin/tui"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import {
  credentialDeathMessage,
  credentialDeathTitle,
  markDeathNotified,
  type CredentialDeathState,
  type CredentialDeps,
} from "./credential.js"
import { checkUpdate, markNotified, pluginVersion, shouldNotify, type UpdateState } from "./update.js"
import { registerUsageSurfaces } from "./tui-usage.tsx"

// The TUI part of the plugin: the new-version toast and the credential-death
// toast, plus the usage surfaces (the sidebar per-account block and the two
// footer status lines, wired in src/tui-usage.tsx with all display wording in
// src/usage.ts). The checks and their gates live in src/update.ts and
// src/credential.ts (surface-agnostic); this part owns the display and its own
// durable stores. At most one update toast per 30-day window while an update is
// available (the 'updateCheck' option silences it), and exactly one toast per
// recorded credential death (the 'credentialToast' option silences that).

/** The credential-death store's shape: per-account entries keyed by account id. */
type CredentialDeaths = Record<string, CredentialDeathState>

export default Plugin.define({
  id: "opencode.mistral-vibe.tui",
  setup(context) {
    const config = resolveConfig(context.options)
    // The credential-death surfacing, gated by its OWN option (never by
    // updateCheck): the shared store is read once at setup and every death
    // that was never notified toasts exactly once, then stamps its
    // per-account gate via markDeathNotified.
    if (config.credentialToast !== false) {
      const [deaths, mutateDeaths] = context.storage.store<CredentialDeaths>("credential-death", {
        initial: {},
      })
      const deps: CredentialDeps = {
        read: async (accountId) => deaths[accountId],
        write: async (accountId, state) => {
          await mutateDeaths((draft) => {
            if (state === undefined) delete draft[accountId]
            else draft[accountId] = state
          })
        },
      }
      for (const [accountId, death] of Object.entries(deaths)) {
        if (death.lastNotifiedAt !== undefined) continue
        context.ui.toast.show({
          title: credentialDeathTitle(death.name),
          message: credentialDeathMessage(death.name),
          variant: "error",
        })
        void markDeathNotified(deps, accountId)
      }
    }
    // The usage surfaces (src/tui-usage.tsx), claimed after the toast setup: a
    // zero-account config claims nothing, so this is a no-op there.
    const unregisters = registerUsageSurfaces(context)
    const cleanup = () => {
      for (const off of unregisters) off()
    }
    if (!config.updateCheck) return cleanup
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
    return cleanup
  },
})
