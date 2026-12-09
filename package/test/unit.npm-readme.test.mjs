import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// cd.yml runs scripts/npm-readme.mjs before npm publish to build the npm
// variant of the README. npm renders no mermaid and cannot reliably resolve
// repo-relative image paths (npm/marky-markdown#432), so the variant swaps
// the mermaid block for the committed, locally rendered PNG (transparent
// background) embedded as a data URI: the diagram never leaves the machine
// and no third-party renderer is involved in the npm page.

const script = fileURLToPath(new URL("../../scripts/npm-readme.mjs", import.meta.url))
const scriptSource = readFileSync(script, "utf8")

// A tiny fixed 1x1 transparent PNG: the script only reads and embeds bytes,
// so the exact pixels do not matter - the identity of the bytes does.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
)

function fixture(withAsset, withMermaid = true) {
  const root = mkdtempSync(join(tmpdir(), "vibe-npm-readme-"))
  mkdirSync(join(root, "scripts"), { recursive: true })
  mkdirSync(join(root, "package"), { recursive: true })
  writeFileSync(join(root, "scripts", "npm-readme.mjs"), scriptSource)
  const lines = ["# header", ""]
  if (withMermaid) {
    lines.push("```mermaid", "flowchart LR", "    a[Alpha] --> b[Beta]", "```", "")
  }
  lines.push("trailing prose", "")
  writeFileSync(join(root, "README.md"), lines.join("\n"))
  if (withAsset) {
    mkdirSync(join(root, "assets"), { recursive: true })
    writeFileSync(join(root, "assets", "npm-readme-diagram.png"), PNG_BYTES)
  }
  return root
}

function run(root) {
  return spawnSync(process.execPath, [join(root, "scripts", "npm-readme.mjs")], { encoding: "utf8" })
}

test("the npm README embeds the committed PNG as a data URI instead of the mermaid block", () => {
  const root = fixture(true)
  try {
    const run_ = run(root)
    assert.equal(run_.status, 0, run_.stderr)
    const out = readFileSync(join(root, "package", "README.md"), "utf8")
    assert.ok(!out.includes("```mermaid"), "the mermaid block must not reach the npm README")
    assert.ok(!out.includes("mermaid.ink"), "no third-party renderer may appear in the npm README")
    const match = out.match(/!\[architecture diagram\]\(data:image\/png;base64,([A-Za-z0-9+/=]+)\)/)
    assert.ok(match, "the npm README must carry the rendered PNG as a data URI")
    assert.deepEqual(Buffer.from(match[1], "base64"), PNG_BYTES, "the embedded bytes must be the committed asset")
    assert.ok(out.includes("# header"), "prose before the diagram survives")
    assert.ok(out.includes("trailing prose"), "prose after the diagram survives")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a missing PNG asset fails loudly with the real cause (never a broken npm page)", () => {
  const root = fixture(false)
  try {
    const run_ = run(root)
    assert.notEqual(run_.status, 0, "a missing asset must fail the build, not ship a broken image")
    assert.match(run_.stderr, /npm-readme-diagram\.png/, run_.stderr)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a README without a mermaid block ships verbatim", () => {
  const root = fixture(true, false)
  try {
    const run_ = run(root)
    assert.equal(run_.status, 0, run_.stderr)
    const out = readFileSync(join(root, "package", "README.md"), "utf8")
    assert.equal(out, readFileSync(join(root, "README.md"), "utf8"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("package.json declares no prepack and builds the npm README on prepublishOnly", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.scripts.prepack, undefined, "a prepack breaks the opencode github install route")
  assert.match(
    pkg.scripts.prepublishOnly ?? "",
    /npm-readme\.mjs/,
    "the npm README generator must run on every publish via prepublishOnly",
  )
})

test("the npm README builds via prepublishOnly and the package declares no prepack", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  // The opencode github: install route (a bun git-dependency install) runs a
  // package's lifecycle scripts during "git dep preparation" and dies on any
  // prepack/prepare ("Unrecognized flag" in the spawned package manager, the
  // PR #27 CI evidence), so the package must declare NO prepack; the npm
  // README builds instead on prepublishOnly, which only real publishes run.
  assert.equal(pkg.scripts.prepack, undefined, "a prepack breaks the opencode github install route")
  assert.match(
    pkg.scripts.prepublishOnly ?? "",
    /npm-readme\.mjs/,
    "the npm README generator must run on every publish via prepublishOnly",
  )
})
