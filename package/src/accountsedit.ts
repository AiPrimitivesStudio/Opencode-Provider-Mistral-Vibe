import { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync } from "node:fs"
import { homedir } from "node:os"
import process from "node:process"
import { dirname, join } from "node:path"
import type { Account } from "@aiprimitivesstudio/mistral-vibe-runtime/config"

// The accounts command's programmatic config editor. OpenCode's plugin API
// exposes options as Readonly - there is no sanctioned config-write path - so
// the command performs the surgical edit itself, the same edit the agent
// steer used to describe: find the config file that defines THIS plugin's
// `accounts` array, replace exactly that array, preserve every comment and
// every other byte, and write atomically with a timestamped backup first.
//
// NEVER GUESS, NEVER HALF-WRITE: discovery refuses ambiguity (two files
// defining the array) and the splice is validated by re-parsing - the only
// accepted delta is this plugin's accounts array, anchored on the accounts
// the plugin was actually configured with. Any failure returns
// { ok: false, cause } and writes NOTHING; the command then falls back to the
// agent steer with the real cause inline (never-masked).

/** A config entry: `{ "name": ... }` - the all-named shape, nothing else. */
export type AccountEntry = { name: string }

/** The filesystem/process seams, substitutable in tests (the _set* pattern). */
type Deps = {
  home: string
  cwd: string
  env: Record<string, string | undefined>
  existsSync: typeof existsSync
  readFileSync: typeof readFileSync
  writeFileSync: typeof writeFileSync
  renameSync: typeof renameSync
  copyFileSync: typeof copyFileSync
}

const realDeps: Deps = {
  home: homedir(),
  cwd: process.cwd(),
  env: process.env,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  copyFileSync,
}

let deps: Deps = realDeps

/** Test seam: substitute the filesystem and process roots (undefined restores). */
export function _setAccountsEditDeps(override: Partial<Deps> | undefined) {
  deps = override === undefined ? realDeps : { ...realDeps, ...override }
}

export type StagedWrite =
  | {
      ok: true
      /** Perform the backup + atomic write. Returns the real failure, never a mask. */
      apply: () => { ok: true; path: string; backup: string } | { ok: false; cause: string }
    }
  | { ok: false; cause: string }

const PLUGIN_ID = "opencode-mistral-vibe"

// --- JSONC -------------------------------------------------------------------

/** Strip line and block comments outside strings, so JSON.parse can read JSONC. */
function stripComments(text: string): string {
  let out = ""
  let index = 0
  let inString = false
  while (index < text.length) {
    const char = text[index]
    if (inString) {
      out += char
      if (char === "\\") {
        out += text[index + 1] ?? ""
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index += 1
      continue
    }
    if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index)
      index = end === -1 ? text.length : end
      continue
    }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    out += char
    index += 1
  }
  return out
}

function parseJsonc(
  path: string,
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(stripComments(text)) as Record<string, unknown> }
  } catch (error) {
    return {
      ok: false,
      error: `${path} could not be parsed (${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

// --- discovery ----------------------------------------------------------------

function candidatePaths(): string[] {
  const paths: string[] = []
  const explicit = deps.env["OPENCODE_CONFIG"]
  if (explicit) paths.push(explicit)
  const configDir = join(deps.home, ".config", "opencode")
  paths.push(join(configDir, "opencode.json"), join(configDir, "opencode.jsonc"))
  // The project config: from the working directory up to the project root
  // (the first directory that carries .git), opencode.json/.jsonc at each step.
  let dir = deps.cwd
  for (let steps = 0; steps < 16; steps += 1) {
    paths.push(join(dir, "opencode.json"), join(dir, "opencode.jsonc"))
    if (deps.existsSync(join(dir, ".git"))) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return paths
}

type PluginsArray = { package: string; options?: { accounts?: unknown } }[]

/** The plugin entry whose package spec names THIS plugin, or undefined. */
function ourEntry(parsed: Record<string, unknown>): { package: string; options?: { accounts?: unknown } } | undefined {
  const plugins = parsed["plugins"]
  if (!Array.isArray(plugins)) return undefined
  return (plugins as PluginsArray[])
    .flat()
    .find((entry) => typeof entry?.package === "string" && entry.package.includes(PLUGIN_ID))
}

function definesAccounts(parsed: Record<string, unknown>): boolean {
  const entry = ourEntry(parsed)
  return Array.isArray(entry?.options?.accounts)
}

// --- comparison ---------------------------------------------------------------

const sortedJson = (value: unknown): string => JSON.stringify(sortKeys(value))
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

const namesOf = (accounts: unknown): unknown =>
  Array.isArray(accounts) ? accounts.map((entry) => ({ name: (entry as { name: unknown }).name })) : accounts

/** Everything EXCEPT our plugin's accounts array, the "no other byte changed" check. */
function withoutOurAccounts(parsed: Record<string, unknown>): unknown {
  const plugins = parsed["plugins"]
  if (!Array.isArray(plugins)) return parsed
  const copy = [...(plugins as unknown[])]
  const index = copy.findIndex(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      String((entry as { package?: unknown }).package ?? "").includes(PLUGIN_ID),
  )
  if (index >= 0) {
    const entry = { ...(copy[index] as Record<string, unknown>) }
    const options = { ...((entry.options as Record<string, unknown>) ?? {}) }
    delete options.accounts
    entry.options = options
    copy[index] = entry
  }
  return { ...parsed, plugins: copy }
}

// --- the splice ---------------------------------------------------------------

/** From the value after `"accounts":`, scan to the closing `]` (strings, comments and nesting respected). */
function arraySpan(text: string, valueStart: number): number {
  let index = valueStart
  let depth = 0
  let inString = false
  while (index < text.length) {
    const char = text[index]
    if (inString) {
      if (char === "\\") index += 2
      else if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      index += 1
      continue
    }
    if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index)
      index = end === -1 ? text.length : end
      continue
    }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    if (char === "[" || char === "{") depth += 1
    else if (char === "]" || char === "}") {
      depth -= 1
      if (depth === 0 && char === "]") return index + 1
    }
    index += 1
  }
  return -1
}

function formatArray(entries: AccountEntry[], oldSpan: string, eol: string): string {
  const pretty = entries.map((entry) => `{ "name": ${JSON.stringify(entry.name)} }`)
  if (!oldSpan.includes("\n")) return `[${pretty.join(", ")}]`
  const accountLine = oldSpan.slice(0, oldSpan.indexOf("\n"))
  const baseIndent = /^[ \t]*/.exec(accountLine)?.[0] ?? ""
  const entryIndentMatch = /^[ \t]*/.exec(oldSpan.slice(oldSpan.indexOf("\n") + 1))
  const entryIndent = entryIndentMatch?.[0] ?? baseIndent
  if (entries.length === 0) return "[]"
  return `[${eol}${pretty.map((line) => `${entryIndent}${line}`).join(`,${eol}`)}${eol}${baseIndent}]`
}

// --- the public surface ---------------------------------------------------------

/**
 * Stage the accounts-array edit: discovery, splice and validation, with the
 * write held back so callers can order side effects (the rename flow renames
 * the store file first and rolls it back if the write then fails).
 * `current` is the plugin's configured accounts - the anchor that proves the
 * spliced entry is THIS plugin's and no other byte changes.
 */
export function stageAccountsWrite(entries: AccountEntry[], opts: { current: readonly Account[] }): StagedWrite {
  const found: { path: string; text: string; parsed: Record<string, unknown> }[] = []
  const failedParse: string[] = []
  for (const path of candidatePaths()) {
    if (!deps.existsSync(path)) continue
    let text: string
    try {
      text = deps.readFileSync(path, "utf8")
    } catch (error) {
      return {
        ok: false,
        cause: `${path} could not be read (${error instanceof Error ? error.message : String(error)})`,
      }
    }
    const parsed = parseJsonc(path, text)
    if (!parsed.ok) {
      failedParse.push(parsed.error)
      continue
    }
    if (definesAccounts(parsed.value)) found.push({ path, text, parsed: parsed.value })
  }
  if (found.length === 0)
    return {
      ok: false,
      cause:
        failedParse.length > 0 ? failedParse[0] : "no config file defines the opencode-mistral-vibe accounts array",
    }
  if (found.length > 1)
    return {
      ok: false,
      cause: `two config files define it (${found.map((f) => f.path).join(" and ")}); refusing to guess which to edit`,
    }
  const { path, text, parsed } = found[0]
  const entry = ourEntry(parsed)
  const oldAccounts = entry?.options?.accounts
  if (JSON.stringify(namesOf(oldAccounts)) !== JSON.stringify(opts.current.map((account) => ({ name: account.name }))))
    return {
      ok: false,
      cause: `the accounts array in ${path} does not match the configured accounts (the config changed since the plugin loaded); reload OpenCode and try again`,
    }
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  // Every `"accounts"` occurrence is tried; the validated delta is the proof.
  let search = 0
  for (;;) {
    const key = text.indexOf('"accounts"', search)
    if (key === -1) break
    search = key + 1
    const colon = text.indexOf(":", key)
    if (colon === -1) continue
    let valueStart = colon + 1
    while (valueStart < text.length && /\s/.test(text[valueStart])) valueStart += 1
    if (text[valueStart] !== "[") continue
    const end = arraySpan(text, valueStart)
    if (end === -1) continue
    const replacement = formatArray(entries, text.slice(valueStart, end), eol)
    const candidate = text.slice(0, valueStart) + replacement + text.slice(end)
    const reparsed = parseJsonc(path, candidate)
    if (!reparsed.ok) continue
    const newEntry = ourEntry(reparsed.value)
    if (JSON.stringify(namesOf(newEntry?.options?.accounts)) !== JSON.stringify(entries)) continue
    if (sortedJson(withoutOurAccounts(reparsed.value)) !== sortedJson(withoutOurAccounts(parsed))) continue
    return {
      ok: true,
      apply: () => {
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15)
        const backup = `${path}.bak-accounts-${stamp}`
        try {
          deps.copyFileSync(path, backup)
          const temp = `${path}.tmp-accounts`
          deps.writeFileSync(temp, candidate)
          deps.renameSync(temp, path)
        } catch (error) {
          return {
            ok: false,
            cause: `${path} could not be written (${error instanceof Error ? error.message : String(error)})`,
          }
        }
        return { ok: true, path, backup }
      },
    }
  }
  return { ok: false, cause: `the accounts array could not be located inside ${path}` }
}

/**
 * Rename an account's credential store (the rename verb's second half): a
 * plain file move, the bytes untouched. The target must not exist - a rename
 * must never overwrite a store - and a missing source reports its real path.
 */
export function renameCredentialStore(from: string, to: string): { ok: true } | { ok: false; cause: string } {
  if (!deps.existsSync(from)) return { ok: false, cause: `the account's credential store was not found at ${from}` }
  if (deps.existsSync(to))
    return { ok: false, cause: `a credential store already exists at ${to} - refusing to overwrite it` }
  try {
    deps.renameSync(from, to)
  } catch (error) {
    return {
      ok: false,
      cause: `${from} could not be renamed to ${to} (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  return { ok: true }
}
