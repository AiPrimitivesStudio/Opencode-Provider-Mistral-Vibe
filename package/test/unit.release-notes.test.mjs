import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { changesLines } from "../../scripts/release-notes.mjs"

// The release notes are derived from the same commit-message changes lines
// that drive the semver policy (cd.yml): '- <type>(<scope>)?: <what>
// (SEMVER_...)'. The extractor is the notes half of that contract.

const LOG = [
  "feat(retry): forward rate-limit headers for OpenCode to honor",
  "",
  "Changes:",
  "- feat(retry): throw APICallError so OpenCode honors Retry-After on 429 (SEMVER_MINOR)",
  "- fix(bridge): read the HTTP status from raw_response on SDK errors (SEMVER_PATCH)",
  "",
  "chore(release): v0.3.0",
].join("\n")

test("changesLines extracts the itemized changes lines from a commit log", () => {
  assert.deepEqual(changesLines(LOG), [
    "- feat(retry): throw APICallError so OpenCode honors Retry-After on 429 (SEMVER_MINOR)",
    "- fix(bridge): read the HTTP status from raw_response on SDK errors (SEMVER_PATCH)",
  ])
})

test("standalone token lines, prose bullets and non-changes bullets are ignored", () => {
  assert.deepEqual(
    changesLines(["SEMVER_PATCH", "- updated some things", "- style: not a changes line", "(SEMVER_MINOR)"].join("\n")),
    [],
  )
})

test("empty or token-free logs produce no lines (patch default releases keep plain notes)", () => {
  assert.deepEqual(changesLines(""), [])
  assert.deepEqual(changesLines(["Merge pull request #2", "", "chore(release): v0.3.0"].join("\n")), [])
})

test("multiple commits keep git-log order (newest first)", () => {
  const multi =
    LOG +
    "\n" +
    ["feat(other): second commit", "", "Changes:", "- feat(other): older alpha (SEMVER_MINOR)", ""].join("\n")
  assert.deepEqual(changesLines(multi), [
    "- feat(retry): throw APICallError so OpenCode honors Retry-After on 429 (SEMVER_MINOR)",
    "- fix(bridge): read the HTTP status from raw_response on SDK errors (SEMVER_PATCH)",
    "- feat(other): older alpha (SEMVER_MINOR)",
  ])
})

test("CRLF commit text is tolerated", () => {
  const crlf = "- fix(x): a real changes line (SEMVER_PATCH)\r\n\r\n- prose\r\n"
  assert.deepEqual(changesLines(crlf), ["- fix(x): a real changes line (SEMVER_PATCH)"])
})

test("the CLI prints the changes lines from stdin for cd.yml to compose", () => {
  const script = fileURLToPath(new URL("../../scripts/release-notes.mjs", import.meta.url))
  const run = spawnSync(process.execPath, [script], { input: LOG, encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(
    run.stdout,
    "- feat(retry): throw APICallError so OpenCode honors Retry-After on 429 (SEMVER_MINOR)\n" +
      "- fix(bridge): read the HTTP status from raw_response on SDK errors (SEMVER_PATCH)\n",
  )
})

test("the CLI prints nothing for a token-free log (notes fall back to install text)", () => {
  const script = fileURLToPath(new URL("../../scripts/release-notes.mjs", import.meta.url))
  const run = spawnSync(process.execPath, [script], {
    input: ["chore(release): v0.2.1", ""].join("\n"),
    encoding: "utf8",
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, "")
})

test("SEMVER_NONE lines never appear in release notes (repo-infra alpha is not a package change)", () => {
  const noneOnly = [
    "ci(cd): split release and npm publishing",
    "",
    "Changes:",
    "- ci(cd): split the release pipeline (SEMVER_NONE)",
    "- ci(policy): allow SEMVER_NONE in the commit policy (SEMVER_NONE)",
    "",
  ].join("\n")
  assert.deepEqual(changesLines(noneOnly), [])
})

test("a mixed range keeps only the package-affecting lines", () => {
  const mixed = [
    "feat(x): package alpha",
    "",
    "Changes:",
    "- feat(x): real feature (SEMVER_MINOR)",
    "- ci(cd): pipeline restructure (SEMVER_NONE)",
    "",
  ].join("\n")
  assert.deepEqual(changesLines(mixed), ["- feat(x): real feature (SEMVER_MINOR)"])
})
