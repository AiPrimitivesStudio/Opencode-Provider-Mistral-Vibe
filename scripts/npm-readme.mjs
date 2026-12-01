// Builds the npm-facing README from the repo README.
//
// GitHub renders the mermaid diagram natively with the page's own theme, so
// the repo README keeps a theme-neutral mermaid block. npm does not render
// mermaid, so this script swaps the block for a rendered image URL
// (mermaid.ink) - and injects a picture-only palette into the encoded
// diagram, never into the repo file. One source of truth: the repo README.
import { readFileSync, writeFileSync } from "node:fs"

const root = new URL("../", import.meta.url)
const source = readFileSync(new URL("README.md", root), "utf8")
const mermaid = source.match(/```mermaid\r?\n([\s\S]*?)```/)

// The npm picture's palette: deep slate-navy canvas, soft blue text, vivid
// sky-blue accents. Injected into the encoded image only - the repo's
// mermaid block never carries colors, so GitHub's theme keeps governing it.
const PALETTE = {
  background: "#0f172a",
  primaryColor: "#1e293b",
  primaryTextColor: "#e2e8f0",
  primaryBorderColor: "#38bdf8",
  lineColor: "#38bdf8",
  secondaryColor: "#334155",
  tertiaryColor: "#16223a",
  clusterBkg: "#16223a",
  clusterBorder: "#3b82f6",
  edgeLabelBackground: "#0f172a",
  fontSize: "15px",
}

if (!mermaid) {
  writeFileSync(new URL("package/README.md", root), source)
  console.log("npm README: no mermaid block found, shipped verbatim")
} else {
  const code = mermaid[1].replace(/\r\n/g, "\n")
  const picture = `%%{init: {"theme": "base", "themeVariables": ${JSON.stringify(PALETTE)}}}%%\n${code}`
  const encoded = encodeURIComponent(Buffer.from(picture, "utf8").toString("base64"))
  const image = `![architecture diagram](https://mermaid.ink/img/${encoded})`
  writeFileSync(
    new URL("package/README.md", root),
    source.replace(/```mermaid\r?\n[\s\S]*?```/, image),
  )
  console.log("npm README: mermaid block replaced with a rendered image (picture-only palette)")
}
