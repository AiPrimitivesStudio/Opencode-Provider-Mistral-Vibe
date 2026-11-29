import { z } from "zod"

// The ONLY configuration surface: opencode.json plugin options
// ("plugins": [{ "package": ..., "options": {...} }]), resolved once from
// context.options in setup(). Env variables are NOT supported - this module
// never reads the environment, and there are no overrides, aliases or
// compat shims for the removed environment variables
// (README's Configuration section carries the migration table).

export const PluginConfig = z.strictObject({
  /** Interpreter override: use this Python for the bridge (resolution first choice). */
  python: z.string().optional(),
  /** Path to the vibe launcher binary, when discovery should not scan. */
  vibePath: z.string().optional(),
  /** Keep a prewarmed bridge worker for the next request. Default: true. */
  prewarm: z.boolean().default(true),
  /** uv binary override for the managed-runtime bootstrap. */
  uv: z.string().optional(),
  /** Base Python for the managed-runtime venv installer. */
  basePython: z.string().optional(),
  /** Install the pinned runtime automatically when discovery fails. Default: true. */
  autoInstall: z.boolean().default(true),
  /** Check npm for plugin updates and notify. Default: true. */
  updateCheck: z.boolean().default(true),
})

export type ResolvedConfig = Readonly<z.infer<typeof PluginConfig>>

/** Resolve the plugin configuration from opencode.json options alone. */
export function resolveConfig(options: unknown): ResolvedConfig {
  return Object.freeze(PluginConfig.parse(options ?? {}))
}
