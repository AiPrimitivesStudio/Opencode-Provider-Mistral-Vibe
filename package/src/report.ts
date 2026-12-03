import { arch, homedir, platform, release } from "node:os"
import { join } from "node:path"
import { pluginVersion } from "./update.js"

// The /opencode-mistral-vibe:report draft builder: a PURE module that collects
// the plugin-side diagnostics and assembles the ONE steer message. Design
// contract (plan-report-issue-execution.md T1, citing D1/D2/D3):
// - every read is injectable and every failure is captured as a Field with its
//   real cause, rendered inline - never masked, never thrown;
// - the message carries pointer facts and instructions only: the builder
//   performs NO file reads beyond the plugin's own package metadata (there is
//   deliberately no log-read seam, so this command can never open the
//   diagnostics log);
// - delivery is agent-side: the plugin collects and instructs, the agent drafts
//   and posts under opencode's permission machinery.

/** A collected value or its real failure cause. */
export type Field<T> = { ok: true; value: T } | { ok: false; cause: string }

/** Platform facts as node:os reports them. */
export interface ReportPlatformInfo {
  platform: string
  release: string
  arch: string
}

/** One account's last-known connection state (no fresh probe is ever run). */
export interface AccountReport {
  name: string
  id: string
  main: boolean
  connected: Field<boolean>
  authenticated: Field<boolean>
  note?: string
}

/** Everything the draft is built from. */
export interface ReportData {
  titleSeed: string | undefined
  pluginVersion: Field<string>
  platform: Field<ReportPlatformInfo>
  opencodeVersion: Field<string>
  accounts: Field<AccountReport[]>
}

/** Injectable reads; every field is optional and falls back to its production default. */
export interface ReportDeps {
  titleSeed?: string
  version?: () => string
  os?: () => ReportPlatformInfo
  appVersion?: () => string
  accounts?: () => Promise<AccountReport[]>
}

// Mirrors bridge.py lines 518-520 (DUMP_FILE_NAME, DUMP_MAX_BYTES, DUMP_ROTATIONS).
// Must stay in sync with crash_dump_path() at bridge.py lines 523-525: the
// report command points the agent at this log, it never reads it.
export const LOG_POINTERS: { path: string; maxBytes: number; rotations: number } = {
  path: join(homedir(), ".vibe", "opencode-mistral-vibe-errors.log"),
  maxBytes: 100_000,
  rotations: 3,
}

// The exact D3 text (phase-1, block D3): byte-exact, never rewrapped.
export const REPORT_INSTRUCTIONS = `INSTRUCTIONS FOR DRAFTING AND DELIVERING THIS ISSUE

Target repository: AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe. Issues URL: https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues. New-issue URL: https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues/new.

Template: bug_report.yml, the label bug applies itself. The ten field ids: what-happened, steps, error, os, opencode-version, install, runtime, login, env, checks. The data draft labels every section with the form field id it maps to: fill the matching field from the section, carry the remaining sections into the issue body, fill what-happened/steps/error from the user in this session, ask about install/runtime/login/env/checks if not covered.

Privacy: never include credential material of any kind. The diagnostics log is redacted by design but include only what the user approves; the user is the final privacy gate.

Approval: before posting anything, show the user the complete draft (title and full body), state which GitHub account you will post as, get the user's explicit approval. Nothing is posted without that approval.

Logs: the data draft lists the bridge diagnostics log path, its size cap, its rotation and the redaction guarantee. If the report needs log evidence, read the tail of that log and its .1 .2 .3 rotations yourself with your own file tools; every tool call is visible to the user. OpenCode's own managed plugin logs are an additional source. Never paste credential material even from logs.

Delivery: deliver with whatever tooling you have available: an MCP server, the gh CLI (for example gh issue create --repo AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe --title "<title>" --body "<body>" --label bug), the shell, or the browser via the new-issue URL with query parameters (template=bug_report.yml plus one parameter per form field id). If posting is impossible from here, hand the user the new-issue URL together with the complete draft, so nothing is lost.`

const HEADER =
  "opencode-mistral-vibe report: collected data below, delivery instructions at the end - nothing has been posted, the agent drafts the issue with you and posts it only after your explicit approval."

const AGENT_PLACEHOLDER = "<fill from the user in this session>"

const PLATFORM_NAMES: Record<string, string> = { win32: "Windows", darwin: "macOS", linux: "Linux" }

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const capture = <T>(read: () => T): Field<T> => {
  try {
    return { ok: true, value: read() }
  } catch (error) {
    return { ok: false, cause: describe(error) }
  }
}

const captureAsync = async <T>(read: () => Promise<T>): Promise<Field<T>> => {
  try {
    return { ok: true, value: await read() }
  } catch (error) {
    return { ok: false, cause: describe(error) }
  }
}

const osDefault = (): ReportPlatformInfo => ({ platform: platform(), release: release(), arch: arch() })

const defaultAppVersion = (): string => {
  throw new Error("the OpenCode version is supplied by the command wiring (ctx.app.version)")
}

const defaultAccounts = async (): Promise<AccountReport[]> => {
  throw new Error("the account reader is supplied by the command wiring (config.accounts + storage + connection state)")
}

// Test seam (mirrors _setLatestFetcher on update.ts): substitute the production
// reads so the whole suite stays offline. `undefined` restores the production
// defaults: version = pluginVersion(), os = node:os, appVersion = ctx.app.version
// (passed by the index.ts command closure, which also owns the account reader).
let seam: ReportDeps | undefined
export function _setReportDeps(substitute: ReportDeps | undefined): void {
  seam = substitute
}

/** Collects the report data: every read injectable, every failure captured, never thrown. */
export async function collectReport(deps: ReportDeps): Promise<ReportData> {
  const seed = (deps.titleSeed ?? seam?.titleSeed)?.trim()
  const pluginVersionField = capture(() => (deps.version ?? seam?.version ?? pluginVersion)())
  const platformField = capture(() => (deps.os ?? seam?.os ?? osDefault)())
  const opencodeVersionField = capture(() => (deps.appVersion ?? seam?.appVersion ?? defaultAppVersion)())
  const accountsField = await captureAsync(() => (deps.accounts ?? seam?.accounts ?? defaultAccounts)())
  return {
    titleSeed: trimmedSeed(seed),
    pluginVersion: pluginVersionField,
    platform: platformField,
    opencodeVersion: opencodeVersionField,
    accounts: accountsField,
  }
}

const trimmedSeed = (seed: string | undefined): string | undefined => {
  const trimmed = seed?.trim()
  return trimmed ? trimmed : undefined
}

/** Assembles the ONE message in the D1 order: header, draft, pointers, instructions. */
export function buildReportMessage(data: ReportData): string {
  const lines: string[] = [HEADER]
  if (data.titleSeed) lines.push(`Suggested issue title: "${data.titleSeed}"`)
  lines.push("")
  lines.push(renderOs(data.platform))
  lines.push("")
  lines.push(renderField("opencode-version", data.opencodeVersion))
  lines.push("")
  lines.push(renderField("Plugin version", data.pluginVersion))
  lines.push("")
  lines.push(renderPlatformDetails(data.platform))
  lines.push("")
  lines.push(...renderAccounts(data.accounts))
  lines.push("")
  for (const id of ["what-happened", "steps", "error"]) lines.push(`${id}: ${AGENT_PLACEHOLDER}`)
  lines.push("")
  lines.push(...logPointerLines())
  lines.push("")
  lines.push(REPORT_INSTRUCTIONS)
  return lines.join("\n")
}

const renderField = (label: string, field: Field<string>): string =>
  field.ok ? `${label}: ${field.value}` : `${label}: unknown (real cause: ${field.cause})`

const renderOs = (platform: Field<ReportPlatformInfo>): string =>
  platform.ok
    ? `os: ${PLATFORM_NAMES[platform.value.platform] ?? platform.value.platform}`
    : `os: unknown (real cause: ${platform.cause})`

const renderPlatformDetails = (platform: Field<ReportPlatformInfo>): string =>
  platform.ok
    ? `Platform: release ${platform.value.release}, arch ${platform.value.arch}`
    : `Platform: unknown (real cause: ${platform.cause})`

const renderAccount = (account: AccountReport): string => {
  const state = account.connected.ok
    ? account.connected.value
      ? "connected"
      : "not connected"
    : `connection status unavailable (real cause: ${account.connected.cause})`
  if (account.connected.ok && !account.connected.value) return `Account "${account.name}": ${state}`
  const authenticated = account.authenticated.ok
    ? account.authenticated.value
      ? "authenticated"
      : "not authenticated"
    : account.authenticated.cause
  const note = account.note ? ` (note: ${account.note})` : ""
  return `Account "${account.name}": ${state}, ${authenticated}${note}`
}

const renderAccounts = (accounts: Field<AccountReport[]>): string[] => {
  if (!accounts.ok) return [`Account statuses: unavailable (real cause: ${accounts.cause})`]
  if (accounts.value.length === 0) return ["Account statuses: no accounts are configured"]
  return ["Account statuses:", ...accounts.value.map(renderAccount)]
}

const logPointerLines = (): string[] => {
  const kb = LOG_POINTERS.maxBytes / 1000
  const rotations = Array.from({ length: LOG_POINTERS.rotations }, (_, index) => `.${index + 1}`).join("/")
  return [
    "Diagnostics log pointers (facts only; this command never reads the log itself):",
    `Path: ${LOG_POINTERS.path}`,
    `Cap: ${LOG_POINTERS.maxBytes} bytes (${kb} KB) per file`,
    `Rotation: ${rotations} with the oldest dropped`,
    "Redaction: every record passes redact_secrets before it is written; credential material appears as <redacted>",
    `Footprint: at most ${LOG_POINTERS.rotations + 1} files x ${kb} KB`,
    "OpenCode's own managed plugin logs are an additional agent-consultable source.",
  ]
}
