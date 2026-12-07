import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** The Vibe tool's Python interpreter: explicit override, else the uv tool layout per platform. */
export function vibePython() {
  if (process.env.OPENCODE_VIBE_PYTHON) return process.env.OPENCODE_VIBE_PYTHON
  const candidates =
    process.platform === "win32"
      ? [join(process.env.APPDATA ?? "", "uv", "tools", "mistral-vibe", "Scripts", "python.exe")]
      : [join(homedir(), ".local", "share", "uv", "tools", "mistral-vibe", "bin", "python")]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    "The mistral-vibe Python interpreter was not found in the uv tool directory. " +
      "Set OPENCODE_VIBE_PYTHON to the tool's python executable to run the Python-spawning tests.",
  )
}

/** The opencode service endpoint and Basic auth credentials. */
export function opencodeService() {
  // homedir(), never process.env.USERPROFILE (Windows-only; see the runtime's bridge.accounts suite).
  const service = JSON.parse(readFileSync(join(homedir(), ".config", "opencode", "service.json"), "utf8"))
  const port = process.env.OPENCODE_PORT ?? "28894"
  const url = `http://127.0.0.1:${port}`
  const auth = "Basic " + Buffer.from(`opencode:${service.password}`).toString("base64")
  return { url, auth }
}

export async function opencodeFetch(path, { method = "GET", body, auth } = {}) {
  const { url, auth: defaultAuth } = opencodeService()
  const headers = { Authorization: auth ?? defaultAuth }
  if (process.env.OPENCODE_TEST_DIRECTORY) headers["x-opencode-directory"] = process.env.OPENCODE_TEST_DIRECTORY
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const response = await fetch(url + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: response.status, json }
}

/** Poll a predicate against the opencode API until it returns a truthy value. */
export async function poll(fn, { timeoutMs = 90_000, intervalMs = 2000, label = "condition" } = {}) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
