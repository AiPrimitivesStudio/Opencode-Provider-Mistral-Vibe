import { spawn, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { once } from "node:events"
import { vibePython } from "./helpers.mjs"

// The ISOLATED pre-release e2e harness: stages the working-tree plugin into
// a throwaway workspace, launches a PRIVATE opencode server there
// (opencode serve), and never touches the global config or the live plugin
// folder - the user's running sessions (including this suite's own agent)
// keep working. The staged instance uses the real credentials, the real
// pinned runtime and the real bridge, so it is the full pre-PR check.

const PLUGIN_DIR = dirname(fileURLToPath(new URL("..", import.meta.url)))

// Locate the opencode CLI executable (never a .cmd shim: we need the exe).
export function openCodeBinary() {
  if (process.env.OPENCODE_TEST_CLI) return process.env.OPENCODE_TEST_CLI
  if (process.platform === "win32") {
    // The npm shim resolves to the package's real exe next to node.exe.
    const nodeHome = dirname(process.execPath)
    return join(nodeHome, "node_modules", "@opencode", "cli", "bin", "opencode.exe")
  }
  return "opencode"
}

// Stage the working-tree plugin into a throwaway workspace with an
// opencode.json, launch `opencode serve` on a free port, wait until the API
// is ready, then run the callback with the server handle. Always tears down
// (server killed, workspace removed) - the live install is never touched.
export async function withIsolatedServer(options, fn) {
  const workspace = mkdtempSync(join(tmpdir(), "opencode-iso-e2e-"))
  const pluginStage = join(workspace, ".opencode", "plugins", "opencode-mistral-vibe")
  mkdirSync(pluginStage, { recursive: true })
  cpSync(join(PLUGIN_DIR, "package"), pluginStage, { recursive: true })
  rmSync(join(pluginStage, "test"), { recursive: true, force: true })
  // The runtime dependency (@aiprimitivesstudio/mistral-vibe-runtime) is
  // resolved from the LOCAL tree, never the registry: the staged install
  // rewrites the dependency to a file: tarball packed from the sibling
  // runtime package (the workspaces link shape). This keeps the staged
  // e2e hermetic AND independent of the runtime's publish state - the
  // staged copy is a throwaway, so the rewrite touches no published
  // surface. PLUGIN_DIR is the plugin's repo root, so the runtime package
  // is the sibling repo's package/ one level up the plugins tree.
  const runtimeDir = join(dirname(PLUGIN_DIR), "mistral-vibe-runtime", "package")
  // npm pack resolves the manifest from the CWD only (--prefix is ignored
  // for the manifest lookup, "Invalid package, must have name and version"),
  // so the pack runs with cwd inside the runtime package.
  const packed = spawnSync("npm", ["pack", "--pack-destination", workspace], {
    shell: true,
    encoding: "utf8",
    cwd: runtimeDir,
  })
  if (packed.status !== 0)
    throw new Error(
      `runtime pack for the isolated stage failed: ${packed.stderr ?? "(no stderr)"} ${packed.error?.message ?? "(no spawn error)"}`,
    )
  const packedName = (packed.stdout ?? "").trim().split(/\r?\n/).at(-1)
  if (!packedName || !packedName.endsWith(".tgz"))
    throw new Error(`the runtime pack printed no tarball name: ${packed.stdout}`)
  const runtimeTgz = join(workspace, packedName)
  if (!existsSync(runtimeTgz)) throw new Error(`the runtime tarball was not packed into ${workspace}`)
  const stagedManifest = JSON.parse(readFileSync(join(pluginStage, "package.json"), "utf8"))
  const runtimeRange = stagedManifest.dependencies?.["@aiprimitivesstudio/mistral-vibe-runtime"]
  if (runtimeRange) stagedManifest.dependencies["@aiprimitivesstudio/mistral-vibe-runtime"] = `file:${runtimeTgz}`
  writeFileSync(join(pluginStage, "package.json"), JSON.stringify(stagedManifest, null, 2))
  writeFileSync(
    join(workspace, "opencode.json"),
    // A PATH entry, not the bare package name: a bare name resolves through
    // the global plugins dir / npm (the published release would serve the
    // staged server instead of this working tree). The relative form matches
    // opencode's own path-entry convention (config dir-relative).
    // The `python` option is injected like a real user's config would: the
    // runtime discovery cannot find a Windows vibe install on its own (it
    // scans PATH for an extensionless `vibe`), and without an interpreter
    // every bridge request would fail. A test may still set its own.
    // `updateCheck: false` keeps the staged server from writing its update
    // telemetry into the shared plugin storage.
    JSON.stringify(
      {
        plugins: [
          {
            package: "./.opencode/plugins/opencode-mistral-vibe",
            options: { ...options, python: options.python ?? vibePython(), updateCheck: false },
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  )
  const install = spawn("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: pluginStage,
    shell: true,
    stdio: "ignore",
  })
  const [installCode] = await once(install, "exit")
  if (installCode !== 0) throw new Error(`isolated stage install failed (exit ${installCode})`)

  const port = await freePort()
  const out = []
  const server = spawn(openCodeBinary(), ["serve", "--port", String(port)], {
    cwd: workspace,
    stdio: ["ignore", "pipe", "pipe"],
    // Relocate the config dir so the user's GLOBAL config (its plugin
    // entries, instructions, MCP servers) never loads here: otherwise the
    // global npm release of this same plugin registers the same provider ids
    // alongside the staged copy and the assertions cannot attribute what
    // they see. The DATA dirs deliberately stay shared: the staged copy's
    // catalog storage seeds from the user's saved model lists (metadata
    // only, no credentials) because a fresh server has no active connection
    // record and so never probes. The plugin's managed runtime base and the
    // vibe credential stores are homedir()-based and unaffected either way.
    env: { ...process.env, XDG_CONFIG_HOME: join(workspace, ".xdg-config") },
  })
  server.stdout.on("data", (chunk) => out.push(chunk.toString()))
  // The server's stderr carries the plugin's own console diagnostics (a
  // failed refresh, a failed completion) - captured so a failure can surface
  // its real cause instead of vanishing.
  const errs = []
  server.stderr.on("data", (chunk) => errs.push(chunk.toString()))
  const stderrTail = () => {
    const text = errs.join("").trim()
    return text ? `\n--- isolated server stderr (tail) ---\n${text.slice(-2000)}` : ""
  }
  // The callback's failure is captured and re-thrown AFTER the teardown: a
  // `return` inside the cleanup path would discard the in-flight exception
  // and report a failed e2e as green.
  let failure
  try {
    // The server prints "server password <value>" on startup.
    const deadline = Date.now() + 60_000
    let password
    while (Date.now() < deadline) {
      password = /server password (\S+)/.exec(out.join(""))?.[1]
      if (password) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    if (!password) throw new Error("isolated server did not print its password within 60s")
    const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
    const url = `http://127.0.0.1:${port}`
    await ready(url, auth)
    await fn({ url, auth, workspace })
  } catch (error) {
    failure = error
  }
  server.kill("SIGKILL")
  await once(server, "exit").catch(() => {})
  // Windows: the server's children (npm, bridge workers) may hold handles
  // briefly. Retry the removal; if a lock still persists, leave the temp
  // dir to the OS cleanup rather than failing a passing test.
  let removed = false
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(workspace, { recursive: true, force: true })
      removed = true
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  }
  if (!removed) console.warn(`isolated e2e: could not remove ${workspace} (file lock); the OS will clean it up`)
  if (failure) throw new Error(`${failure.message}${stderrTail()}`, { cause: failure })
}

// Poll the API until it answers 2xx (the first minute the server warms up).
async function ready(url, auth) {
  const deadline = Date.now() + 180_000
  let last = ""
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/model`, { headers: { Authorization: auth } })
      if (response.ok) return
      last = `HTTP ${response.status}`
    } catch (error) {
      last = String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000))
  }
  throw new Error(`isolated server never became ready (${last})`)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address()
      srv.close(() => resolve(address.port))
    })
    srv.on("error", reject)
  })
}

// API fetch with the isolated server's auth, JSON-parsed.
export async function isoFetch(server, path, init) {
  const response = await fetch(server.url + path, {
    ...init,
    headers: { Authorization: server.auth, ...(init?.headers ?? {}) },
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
