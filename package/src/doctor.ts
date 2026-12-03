import { spawn } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import type { Account } from "./config.js"
import { originalStorePath } from "./accounts.js"
import { environment, run } from "./process.js"
import { REQUIRED_VIBE_VERSION, isCompatible, probeVersion as runtimeProbeVersion } from "./runtime.js"
import type { Catalog as CatalogType } from "./protocol.js"
import { LOG_POINTERS, type Field } from "./report.js"

// The doctor probes (plan-visibility-commands.md T2): the subsystem health
// checks behind the /opencode-mistral-vibe:doctor command. Design contract:
// - five probes, each injectable through the module seam (the bridge probe and
//   the python spawn sit behind it, so unit tests never spawn anything);
// - every probe renders its state with its REAL cause - never masked, never
//   thrown - and the message is always assembled (the command layer steers it
//   once; that wiring is the registration slice);
// - privacy: the credential stores are existence-checked and JSON-parsed with
//   the content discarded (parse errors are content-redacted), the backend
//   probe imports the module only (no store is opened), and the diagnostics
//   log is stat-checked only (size, existence), never read.

/** A collected value or its real failure cause. */
export type { Field } from "./report.js"

/** What a catalog read yields: the source plus the per-model authentication state. */
export interface CatalogState {
  source: string | undefined
  authenticated: number
  total: number
  models: { id: string; authenticated: boolean }[]
}

const catalogStateOf = (catalog: CatalogType): CatalogState => ({
  source: catalog.source,
  authenticated: catalog.models.filter((model) => model.authenticated).length,
  total: catalog.models.length,
  models: catalog.models.map((model) => ({ id: model.id, authenticated: model.authenticated })),
})

/** The runtime probe result: the resolved interpreter, its probed version and the managed runtime. */
export interface RuntimeProbeResult {
  python: Field<string>
  version: Field<string | undefined>
  managed: Field<string | undefined>
}

/** One credential store's health: existence and JSON readability, content never read. */
export type StoreProbe =
  | { state: "exists-readable" }
  | { state: "exists-unparseable"; cause: string }
  | { state: "missing" }
  | { state: "unreadable"; cause: string }

/** One account's store-probe section. */
export interface StoreSection {
  name: string
  id: string
  main: boolean
  path: string
  probe: Field<StoreProbe>
}

/** The keyring-backend import probe result (no store is ever opened). */
export type BackendProbe = { ok: true } | { ok: false; cause: string }

/** One account's bridge-probe section. */
export interface BridgeSection {
  name: string
  id: string
  main: boolean
  probe: Field<CatalogState>
}

/** The diagnostics log's stat result (never read). */
export type LogProbe = { exists: true; size: number } | { exists: false; cause?: string }

/** Everything the doctor message is built from. */
export interface DoctorData {
  runtime: RuntimeProbeResult
  stores: Field<StoreSection[]>
  backend: Field<BackendProbe>
  bridges: Field<BridgeSection[]>
  log: Field<LogProbe>
}

/** Injectable probes; every field is optional and falls back to its production default. */
export interface DoctorDeps {
  /** The configured accounts in config order (config.accounts, via the wiring). */
  accounts?: () => Promise<readonly Account[]>
  /** The resolved interpreter, never installing (resolvePython, via the wiring). */
  python?: () => Promise<string>
  /** The mistral-vibe version probe. Production default: runtime.ts's probeVersion (the seedable cache). */
  probeVersion?: (python: string) => Promise<string | undefined>
  /** The managed runtime's interpreter, or undefined (managedRuntime(runtimeBase()), via the wiring). */
  managed?: () => string | undefined
  /** One store's health check. Production default: probeStore. */
  store?: (path: string) => Promise<StoreProbe>
  /** The backend import probe. Production default: probeBackend. */
  backend?: (python: string) => Promise<BackendProbe>
  /** One account's zero-spend bridge probe. Production default: probeBridge. */
  bridge?: (account: Account) => Promise<{ catalog: CatalogType | undefined }>
  /** The diagnostics log's stat. Production default: probeLog. */
  log?: (path: string) => Promise<LogProbe>
}

// Test seam (mirrors _setReportDeps on report.ts): substitute the production
// probes so the whole suite stays offline - the bridge probe and the python
// spawn sit behind it, so unit tests never spawn anything. `undefined`
// restores the production defaults.
let seam: DoctorDeps | undefined
export function _setDoctorDeps(substitute: DoctorDeps | undefined): void {
  seam = substitute
}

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

const defaultAccounts = async (): Promise<Account[]> => {
  throw new Error("the account reader is supplied by the command wiring (config.accounts)")
}

const defaultPython = async (): Promise<string> => {
  throw new Error("the interpreter reader is supplied by the command wiring (resolvePython from process.ts)")
}

const defaultManaged = (): string | undefined => {
  throw new Error("the managed-runtime reader is supplied by the command wiring (managedRuntime(runtimeBase()))")
}

// --- the production probe implementations (exported: the command wiring
// passes them explicitly; the hermetic ones are unit-tested directly against
// tmpdir fixtures, the spawning ones against the scripted fake bridge and the
// test interpreter) ---

/**
 * One credential store's health: existence and JSON parseability, with the
 * content read only to parse and then discarded. An unparseable store's real
 * cause is content-redacted: Node's JSON parse errors quote a content snippet
 * (V8: `Unexpected token 'x', "<snippet>" is not valid JSON`), and a snippet
 * of credential material must never reach the steered message.
 */
export const probeStore = async (path: string): Promise<StoreProbe> => {
  let content: string
  try {
    content = await readFile(path, "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "unreadable", cause: describe(error) }
  }
  try {
    JSON.parse(content)
    return { state: "exists-readable" }
  } catch (error) {
    return {
      state: "exists-unparseable",
      cause: describe(error).replace(/"[^"]*"/g, '"<store content redacted>"'),
    }
  }
}

/**
 * The keyring-backend import probe: spawn the resolved python with
 * `import vibe_file_keyring` under the plugin's bridge environment (the
 * environment() trio - the backend ships in the plugin's own src directory, so
 * a loadable probe proves the PYTHONPATH rode along). Zero store access: the
 * probe imports the module, nothing else.
 */
export const probeBackend = (python: string): Promise<BackendProbe> =>
  new Promise((resolve) => {
    const child = spawn(python, ["-c", "import vibe_file_keyring"], {
      windowsHide: true,
      env: JSON.parse(environment()) as NodeJS.ProcessEnv,
    })
    let stderr = ""
    child.stderr?.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => resolve({ ok: false, cause: describe(error) }))
    child.on("close", (code) =>
      resolve(code === 0 ? { ok: true } : { ok: false, cause: stderr.trim() || `exit code ${code}` }),
    )
  })

/**
 * One account's zero-spend bridge probe: a single `{"type": "probe"}` request
 * through the existing run() - one bridge spawn, never a completion. The
 * catalog event rides out verbatim; the caller derives source and counts.
 */
export const probeBridge = async (account: Account): Promise<{ catalog: CatalogType | undefined }> => {
  let catalog: CatalogType | undefined
  await run(
    { type: "probe" },
    (event) => {
      if (event.type === "catalog") catalog = event
    },
    AbortSignal.timeout(30_000),
    account,
  )
  return { catalog }
}

/** The diagnostics log's stat: existence and size only - the content is never read. */
export const probeLog = async (path: string): Promise<LogProbe> => {
  try {
    const stats = await stat(path)
    return { exists: true, size: stats.size }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { exists: false }
      : { exists: false, cause: describe(error) }
  }
}

type Wiring = Required<DoctorDeps>

const resolveDeps = (deps: DoctorDeps): Wiring => ({
  accounts: deps.accounts ?? seam?.accounts ?? defaultAccounts,
  python: deps.python ?? seam?.python ?? defaultPython,
  probeVersion: deps.probeVersion ?? seam?.probeVersion ?? runtimeProbeVersion,
  managed: deps.managed ?? seam?.managed ?? defaultManaged,
  store: deps.store ?? seam?.store ?? probeStore,
  backend: deps.backend ?? seam?.backend ?? probeBackend,
  bridge: deps.bridge ?? seam?.bridge ?? probeBridge,
  log: deps.log ?? seam?.log ?? probeLog,
})

const HEADER =
  "opencode-mistral-vibe doctor: five subsystem probes below; every failure carries its real cause and nothing here reads credential store content or the diagnostics log body."
const STORES_HEAD = "Credential stores (existence and JSON readability only - the content is never read or shown):"
const BACKEND_HEAD = "Keyring backend (module import only - no store is opened):"
const BRIDGES_HEAD = "Bridge probes (one zero-spend probe request per account - never a completion):"
const LOG_HEAD = "Diagnostics log (stat only - the content is never read):"

const notProbed = (cause: string) => `not probed (the interpreter could not be resolved: ${cause})`

/** Runs the five probes; every failure is captured with its real cause, never thrown. */
export async function collectDoctor(deps: DoctorDeps = {}): Promise<DoctorData> {
  const merged = resolveDeps(deps)
  const python = await captureAsync(merged.python)
  const version = python.ok
    ? await captureAsync(() => merged.probeVersion(python.value))
    : { ok: false as const, cause: notProbed(python.cause) }
  const managed = capture(merged.managed)
  const accounts = await captureAsync(merged.accounts)
  const storePath = (account: Account) => account.credentials ?? originalStorePath()
  const stores: Field<StoreSection[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            main: account.main,
            path: storePath(account),
            probe: await captureAsync(() => merged.store(storePath(account))),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  const backend: Field<BackendProbe> = python.ok
    ? await captureAsync(() => merged.backend(python.value))
    : { ok: false as const, cause: notProbed(python.cause) }
  const bridges: Field<BridgeSection[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            main: account.main,
            probe: await captureAsync(async () => {
              const { catalog } = await merged.bridge(account)
              if (!catalog) throw new Error("the probe completed but emitted no catalog")
              return catalogStateOf(catalog)
            }),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  const log = await captureAsync(() => merged.log(LOG_POINTERS.path))
  return { runtime: { python, version, managed }, stores, backend, bridges, log }
}

const renderVersionGate = (version: Field<string | undefined>): string => {
  if (!version.ok) return `mistral-vibe version: unknown (real cause: ${version.cause})`
  if (version.value === undefined)
    return `mistral-vibe version: not installed (the pinned runtime is ${REQUIRED_VIBE_VERSION})`
  return isCompatible(version.value)
    ? `mistral-vibe version: ${version.value} (compatible with the pinned 3.1.x gate)`
    : `mistral-vibe version: ${version.value} (INCOMPATIBLE: the pinned gate accepts the 3.1.x line only, pinned ${REQUIRED_VIBE_VERSION})`
}

const renderStoreProbe = (probe: Field<StoreProbe>): string => {
  if (!probe.ok) return `unknown (real cause: ${probe.cause})`
  switch (probe.value.state) {
    case "exists-readable":
      return "exists-readable"
    case "exists-unparseable":
      return `exists-unparseable (real cause: ${probe.value.cause})`
    case "missing":
      return "missing"
    case "unreadable":
      return `unreadable (real cause: ${probe.value.cause})`
  }
}

const renderStoreSection = (section: StoreSection): string =>
  `${section.name} (${section.id}${section.main ? ", main" : ""}): store ${section.path} ${renderStoreProbe(section.probe)}`

const renderBridgeProbe = (probe: Field<CatalogState>): string =>
  probe.ok
    ? `probe ok: catalog ${probe.value.source ?? "not recorded"}, ${probe.value.authenticated}/${probe.value.total} models authenticated`
    : `probe failed: ${probe.cause}`

const rotations = Array.from({ length: LOG_POINTERS.rotations }, (_, index) => `.${index + 1}`).join("/")
const capNote = `(cap ${LOG_POINTERS.maxBytes} bytes, rotations ${rotations} with the oldest dropped)`

const renderLog = (log: Field<LogProbe>): string => {
  if (!log.ok) return `${LOG_POINTERS.path}: stat failed (real cause: ${log.cause})`
  if (!log.value.exists) return `${LOG_POINTERS.path}: absent (no diagnostics written yet; ${capNote.slice(1, -1)})`
  return `${LOG_POINTERS.path}: present, ${log.value.size} bytes ${capNote}`
}

/**
 * Assembles the ONE doctor message: header, then one section per probe with
 * its state and real cause. The message is always assembled - never thrown.
 */
export function buildDoctorMessage(data: DoctorData): string {
  const pythonPath = data.runtime.python.ok ? data.runtime.python.value : ""
  const lines: string[] = [
    HEADER,
    "",
    "Runtime:",
    `Interpreter: ${data.runtime.python.ok ? data.runtime.python.value : `unknown (real cause: ${data.runtime.python.cause})`}`,
    renderVersionGate(data.runtime.version),
    `Managed runtime: ${
      data.runtime.managed.ok
        ? data.runtime.managed.value
          ? `present (${data.runtime.managed.value})`
          : "absent"
        : `unknown (real cause: ${data.runtime.managed.cause})`
    }`,
    "",
    STORES_HEAD,
    ...(data.stores.ok
      ? data.stores.value.map(renderStoreSection)
      : [`unavailable (real cause: ${data.stores.cause})`]),
    "",
    BACKEND_HEAD,
    data.backend.ok
      ? data.backend.value.ok
        ? `vibe_file_keyring under ${pythonPath}: loadable`
        : `vibe_file_keyring under ${pythonPath}: failed (real cause: ${data.backend.value.cause})`
      : `vibe_file_keyring: unknown (real cause: ${data.backend.cause})`,
    "",
    BRIDGES_HEAD,
    ...(data.bridges.ok
      ? data.bridges.value.map((section) => `${section.name} (${section.id}): ${renderBridgeProbe(section.probe)}`)
      : [`unavailable (real cause: ${data.bridges.cause})`]),
    "",
    LOG_HEAD,
    renderLog(data.log),
  ]
  return lines.join("\n")
}
