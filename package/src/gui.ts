import { createKeyed, Plugin } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { credentialDeathMessage, credentialDeathTitle, markDeathNotified, type CredentialDeps } from "./credential.js"
import { checkUpdate, markNotified, pluginVersion, shouldNotify, type UpdateState } from "./update.js"

// The GUI part of the plugin (the ./gui-experimental bundle): the new-version
// toast in the desktop app, with an Upgrade action that opens the releases
// page, plus the same credential-death surfacing as the TUI part - one toast
// per never-notified death, gated by the 'credentialToast' option, with a
// Login action that copies the exact login command to the clipboard (the GUI
// cannot launch the server-side accounts command itself, so the copy hands
// the command to the user to run in any OpenCode session).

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

/** The credential-death store's shape: per-account entries keyed by account id. */
const CredentialDeathStateSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  at: Schema.Number,
  lastNotifiedAt: Schema.optional(Schema.NullOr(Schema.Number)),
})

/** The "credential-death" store's schema: per-account entries keyed by account id. */
const CredentialDeathsSchema = Schema.Record(Schema.String, CredentialDeathStateSchema)

export default Plugin.define({
  setup(ctx) {
    const config = resolveConfig(ctx.options)
    // The credential-death surfacing, gated by its OWN option (never by
    // updateCheck): the shared store is read once at setup and every death
    // that was never notified toasts exactly once, then stamps its
    // per-account gate via markDeathNotified.
    if (config.credentialToast !== false) {
      const deathsStore = ctx.storage.store("credential-death", {
        schema: CredentialDeathsSchema,
        initial: {},
      })
      const deps: CredentialDeps = {
        read: async (accountId) => {
          const death = deathsStore.value?.[accountId]
          if (death === undefined) return undefined
          // The schema null-normalizes the stamp; the helper contract takes
          // undefined-as-never-notified, never null.
          return { ...death, lastNotifiedAt: death.lastNotifiedAt ?? undefined }
        },
        write: async (accountId, state) => {
          deathsStore.update((draft) => {
            if (state === undefined) delete draft[accountId]
            else draft[accountId] = state
          })
        },
      }
      for (const [accountId, death] of Object.entries(deathsStore.value ?? {})) {
        if (death.lastNotifiedAt !== undefined) continue
        ctx.toast.show({
          title: credentialDeathTitle(death.name),
          description: credentialDeathMessage(death.name),
          variant: "error",
          actions: [
            {
              label: "Login",
              // Runnable: copies the exact login command the message names,
              // so the user can paste-send it in any OpenCode session (the
              // GUI host has no way to launch the server-side accounts
              // command itself).
              run: () => {
                void ctx.system.copy(`/opencode-mistral-vibe:accounts login ${death.name}`).catch(() => undefined)
              },
            },
          ],
        })
        void markDeathNotified(deps, accountId)
      }
    }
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
