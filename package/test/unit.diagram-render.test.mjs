import assert from "node:assert/strict"
import { test } from "node:test"
import { diagramSource, mmdcArgs } from "../../scripts/render-npm-diagram.mjs"

// The npm README's PNG is rendered LOCALLY with mermaid-cli (mmdc) - the
// diagram is never posted to a third-party renderer. The canvas stays
// transparent so the npm page's own theme shows through; the palette only
// colors boxes, text and lines (opaque dark fills, light text).

test("diagramSource prepends the theme directive without painting a background", () => {
  const code = "flowchart LR\n    a[Alpha] --> b[Beta]"
  const source = diagramSource(code)
  assert.ok(source.endsWith(code), "the mermaid source is kept verbatim after the directive")
  const directive = JSON.parse(source.match(/^%%\{init: (.*)\}%%$/m)[1])
  assert.equal(directive.theme, "base")
  assert.ok(!("background" in directive.themeVariables), "no painted background: the PNG canvas stays transparent")
  assert.equal(directive.themeVariables.primaryTextColor, "#e2e8f0", "light text on the dark boxes")
})

test("mmdc renders the diagram locally with a transparent background", () => {
  const args = mmdcArgs("in.mmd", "out.png")
  for (const [flag, value] of [
    ["-i", "in.mmd"],
    ["-o", "out.png"],
    ["-b", "transparent"],
  ]) {
    const index = args.indexOf(flag)
    assert.ok(index >= 0, `missing ${flag} flag`)
    assert.equal(args[index + 1], value)
  }
})
