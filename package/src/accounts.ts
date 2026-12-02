import { spawn } from "node:child_process"
import { join, dirname } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import type { Account } from "./config.js"

// The guided login: the PLUGIN launches `vibe --setup` with the environment
// the Windows OIDC keyring bug demands (mistralai/mistral-vibe#841: the
// default Windows Credential Manager rejects the ~2KB OIDC token blob,
// CredWrite WinError 1783 - a bare setup ALWAYS fails on Windows), and
// VIBE_FILE_KEYRING_PATH points the login DIRECTLY at the account's own
// store. The tokens land in the account's own file; the original store is
// never in the flow - no backup, no restore, never destructive by
// construction. All launch/time/filesystem operations are injectable, so
// the flow is testable offline and deterministically.

/** The original (default) Vibe credential store - the main account's login. */
export const originalStorePath = () => join(homedir(), ".vibe", "file_keyring.json")

/** The file-keyring backend SHIPS WITH THE PLUGIN (src/vibe_file_keyring.py - the #841 fix). */
const backendDir = () => dirname(fileURLToPath(import.meta.url))

export interface LoginDeps {
  /** Epoch clock for the wait deadline. Default: Date.now. */
  now?: () => number
  /** Poll interval in ms. Default: 2000. */
  pollMs?: number
  /** How long to wait for the login. Default: 10 minutes. */
  timeoutMs?: number
  /** The vibe binary to launch (defaults to the runtime-local binary next to the interpreter). */
  loginBinary?: () => Promise<string> | string
  /** Launch `vibe --setup` with the given env (injected for tests). */
  launch?: (binary: string, env: Record<string, string | undefined>) => Promise<void>
  /** Read a store's content, or undefined when absent (injected for tests). */
  read?: (path: string) => Promise<string | undefined>
}

export type LoginResult = "completed" | "timeout"

const readOptional = async (path: string) =>
  await readFile(path, "utf8").then(
    (content) => content,
    () => undefined,
  )

import { readFile } from "node:fs/promises"

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const launchDefault = (binary: string, env: Record<string, string | undefined>) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ["--setup"], { env: { ...process.env, ...env }, stdio: "ignore", detached: false })
    child.once("error", reject)
    child.once("close", () => resolve())
  })

/** The runtime-local vibe binary (next to the resolved interpreter). */
const loginBinaryDefault = async () => {
  const { python } = await import("./process.js")
  const interpreter = await python()
  return join(dirname(interpreter), process.platform === "win32" ? "vibe.exe" : "vibe")
}

/**
 * Run the guided login for an account (or the main account when undefined):
 * launch `vibe --setup` with the file-keyring environment (the Windows
 * bug #841 fix) plus VIBE_FILE_KEYRING_PATH for named accounts - the login
 * writes DIRECTLY into the account's own store - and wait for the store to
 * receive the new credential. Resolves "completed" once the store changed,
 * "timeout" after timeoutMs. The original store is never in the flow for
 * named accounts.
 */
export async function onboardLogin(account: Account | undefined, deps: LoginDeps = {}): Promise<LoginResult> {
  // The module test seam (_setLoginDeps) replaces the launch/read/time
  // wholesale when set - the command flow calls onboardLogin with no deps.
  const effective = overrideDeps ?? deps
  const storePath = account?.credentials ?? originalStorePath()
  const now = effective.now ?? Date.now
  const pollMs = effective.pollMs ?? 2000
  const deadline = now() + (effective.timeoutMs ?? 600_000)
  const sleep = sleepDefault
  const read = effective.read ?? readOptional
  const launch = effective.launch ?? launchDefault
  const resolveBinary = effective.loginBinary ?? loginBinaryDefault

  const before = await read(storePath)

  // The Windows keyring fix (#841): the file backend must be selected and
  // importable, or the OIDC save dies with WinError 1783. The bridge's own
  // environment() builds the same trio; the setup flow needs it too.
  const env: Record<string, string | undefined> = {
    VIBE_CLI_OIDC_ENABLED: "1",
    PYTHON_KEYRING_BACKEND: "vibe_file_keyring.FileKeyring",
    PYTHONPATH: [backendDir(), process.env.PYTHONPATH].filter(Boolean).join(";"),
  }
  if (account?.credentials !== undefined) env.VIBE_FILE_KEYRING_PATH = account.credentials

  const binary = await resolveBinary()
  await launch(binary, env)

  while (now() < deadline) {
    await sleep(pollMs)
    const current = await read(storePath)
    if (current !== undefined && current !== before) return "completed"
  }
  return "timeout"
}

// Test seam (the _set* pattern): substitute the login's launch/read/time so
// the guided command flow is testable offline. `undefined` restores production.
let overrideDeps: LoginDeps | undefined
export function _setLoginDeps(deps: LoginDeps | undefined) {
  overrideDeps = deps
}
