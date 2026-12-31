import { resolveConfig, type ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { pluginVersion } from "./update.js"

// The /opencode-mistral-vibe:help message builder: a PURE module that
// assembles the ONE steer message listing every command the plugin offers,
// a compact options summary and the documentation links (plan-help-command.md).
// Fully offline and deterministic: content from package metadata and static
// text only, zero network calls, zero environment reads. Single-source rules
// live in the tests, not in comments: the registered-command set is cross-
// checked by unit.index against COMMAND_SUMMARY, and the options defaults
// rendered here are asserted against resolveConfig({}) by unit.help.

/** One command's line in the Commands section. */
export interface CommandSummaryEntry {
  /** The command name without the opencode-mistral-vibe: prefix. */
  name: string
  /** The argument hint; empty for a bare run. */
  args: string
  /** One-line description. */
  description: string
}

/** One option's line in the Options section (the default is NOT duplicated here). */
export interface OptionSummaryEntry {
  name: string
  description: string
}

/** The commands that exist today, in display order. New commands must be added here. */
export const COMMAND_SUMMARY: readonly CommandSummaryEntry[] = [
  { name: "version", args: "", description: "the version report" },
  { name: "report", args: "[text]", description: "the bug-report handoff" },
  { name: "help", args: "", description: "this command" },
  {
    name: "status",
    args: "",
    description:
      "Show per-account connection, budget, usage limits, cooldowns, catalog sources, the runtime line and the zero-spend health probes",
  },
  { name: "models", args: "", description: "the per-account model list with costs" },
  { name: "refresh", args: "", description: "on-demand catalog and budget refresh" },
  {
    name: "accounts",
    args: "add <name> [--copy-login] | remove <name> [--delete-credentials] | rename <old> <new> | login <name>",
    description:
      "add, remove or rename a Vibe account, or run its guided login (the command edits the config itself; the agent steer is the fallback)",
  },
  {
    name: "sidebar-usage",
    args: "",
    description: "Toggle the TUI sidebar's Mistral Vibe usage block between shown and hidden",
  },
  {
    name: "statusbar-usage",
    args: "",
    description: "Toggle the TUI status bar's Mistral Vibe usage data between shown and hidden",
  },
]

/** The eight plugin options in display order; the defaults come from resolveConfig({}). */
export const OPTIONS_SUMMARY: readonly OptionSummaryEntry[] = [
  { name: "python", description: "the Python interpreter that runs the bridge" },
  { name: "vibePath", description: "the path to the vibe launcher binary, skipping discovery" },
  { name: "prewarm", description: "keep a prewarmed bridge worker ready for the next request" },
  { name: "uv", description: "the uv binary for the managed-runtime bootstrap" },
  { name: "basePython", description: "the base Python interpreter for the managed-runtime installer" },
  { name: "autoInstall", description: "install the pinned runtime automatically when discovery fails" },
  { name: "updateCheck", description: "check npm for plugin updates and mention them" },
  {
    name: "accounts",
    description:
      "the Mistral Vibe accounts; each named account serves its models as <slug>/<model> inside the single provider and 2+ accounts derive the auto/ route; leaving it unset or empty means the plugin serves no accounts until one is added",
  },
]

/** The documentation links, exactly as listed in the plan. */
export const HELP_LINKS = Object.freeze({
  repository: "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe",
  readme: "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/blob/main/README.md",
  reference: "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/blob/main/docs/reference.md",
  internals: "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/blob/main/docs/internals.md",
  issues: "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues",
})

type VersionResult = { ok: true; value: string } | { ok: false; cause: string }

// Test seam (mirrors _setReportDeps on report.ts): substitute the version
// reader so the suite stays offline. `undefined` restores the production
// default: pluginVersion() from update.ts.
let seam: { version?: () => string } | undefined
export function _setHelpDeps(substitute: { version?: () => string } | undefined): void {
  seam = substitute
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const readVersion = (deps?: { version?: () => string }): VersionResult => {
  try {
    return { ok: true, value: (deps?.version ?? seam?.version ?? pluginVersion)() }
  } catch (error) {
    return { ok: false, cause: describe(error) }
  }
}

const header = (version: VersionResult): string =>
  version.ok
    ? `opencode-mistral-vibe help - installed version ${version.value}`
    : `opencode-mistral-vibe help - installed version unknown (real cause: ${version.cause})`

const commandLine = (command: CommandSummaryEntry): string =>
  command.args
    ? `/opencode-mistral-vibe:${command.name} ${command.args} - ${command.description}`
    : `/opencode-mistral-vibe:${command.name} - ${command.description}`

const defaultLabel = (value: unknown): string => {
  if (value === undefined) return "unset"
  if (Array.isArray(value)) return value.map((account) => account.name).join(", ")
  return String(value)
}

const optionLine = (option: OptionSummaryEntry, config: ResolvedConfig): string =>
  `${option.name} (default: ${defaultLabel(config[option.name as keyof ResolvedConfig])}) - ${option.description}`

const linkLine: Record<keyof typeof HELP_LINKS, string> = {
  repository: "Repository",
  readme: "README",
  reference: "Options reference",
  internals: "Internals",
  issues: "Issues",
}

/**
 * Assembles the ONE help message: header, Commands, Options (with the
 * resolveConfig({}) defaults and the docs pointer), Links and the agent
 * footer. The version read is the only fallible input and its failure is
 * rendered inline with the real cause - the message is always assembled,
 * never thrown.
 */
export function buildHelpMessage(deps?: { version?: () => string }): string {
  const config = resolveConfig({})
  const lines = [
    header(readVersion(deps)),
    "",
    "Commands:",
    ...COMMAND_SUMMARY.map(commandLine),
    "",
    "Options:",
    ...OPTIONS_SUMMARY.map((option) => optionLine(option, config)),
    `Full option table and examples: ${HELP_LINKS.reference}`,
    "",
    "Links:",
    ...(Object.keys(linkLine) as (keyof typeof HELP_LINKS)[]).map((key) => `${linkLine[key]}: ${HELP_LINKS[key]}`),
    "",
    "The commands above are the plugin's complete surface - run the one that fits your task.",
  ]
  return lines.join("\n")
}
