import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// The repo-root README is the single source of truth (the npm variant is
// generated from it by scripts/npm-readme.mjs on every publish), so these pins
// keep its optional-features section readable and its rendered examples
// honest: no bullet may grow back into a single-sentence wall, and every
// example must match what src/usage.ts and src/status.ts actually render.

const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8")
const lines = readme.split("\n")

const sectionStart = lines.findIndex((line) => line.startsWith("### 4."))
assert.ok(sectionStart !== -1, "the README must keep its section 4 (More (optional))")
const nextHeading = lines.findIndex((line, index) => index > sectionStart && line.startsWith("## "))
const sectionLines = lines.slice(sectionStart + 1, nextHeading === -1 ? undefined : nextHeading)

// The de-wall threshold: every physical line of section 4 stays at or under
// this length, so a bullet is a short lead-in sentence plus nested one-fact
// bullets, never a wall. 280 holds the current content with margin (the
// longest line is the kept accounts bullet) while rejecting any wall.
const MAX_LINE = 280

test("section 4 stays de-walled: every line is at most the threshold length", () => {
  const offenders = sectionLines.filter((line) => line.trim() !== "" && line.length > MAX_LINE)
  assert.deepEqual(
    offenders.map((line) => line.slice(0, 60)),
    [],
    `section 4 lines longer than ${MAX_LINE} characters must split into nested one-fact bullets`,
  )
})

test("the aggregate example carries no used qualifier: the percent is remaining", () => {
  assert.ok(
    !readme.includes("36.02% used"),
    "the sidebar aggregate renders the percent remaining, never percent used (src/usage.ts aggregateLine)",
  )
  assert.ok(
    readme.includes("36.02%, 12d, €340.50 left"),
    "the aggregate figures example must match src/usage.ts aggregateLine verbatim",
  )
})

test("the v6.4.0 collapse header is documented with its exact wording", () => {
  assert.ok(readme.includes("▼ Mistral Vibe usage"), "the expanded header must match src/usage.ts sidebarHeaderLine")
  assert.ok(
    readme.includes("▶ Mistral Vibe usage, N accounts"),
    "the collapsed header must match src/usage.ts sidebarHeaderLine",
  )
})

test("both v6.4.0 visibility commands are documented", () => {
  assert.ok(readme.includes("/opencode-mistral-vibe:sidebar-usage"), "the sidebar visibility command must appear")
  assert.ok(readme.includes("/opencode-mistral-vibe:statusbar-usage"), "the status bar visibility command must appear")
})

test("the rendered examples carry the code's two-decimal percents", () => {
  assert.ok(
    readme.includes("46.24%, 6d, $171.59 left"),
    "the per-account figures line must match src/usage.ts sidebarAccountLine",
  )
  assert.ok(readme.includes("Alpha: 46.24% left, 6d"), "the footer example must match src/usage.ts statusLine")
  assert.ok(!readme.includes("Alpha: 46% left,"), "the footer percent renders with two decimals, never a bare integer")
})
