// Renders the npm README's diagram PNG locally with mermaid-cli (mmdc).
//
// The repo README keeps a theme-neutral mermaid block (GitHub renders it
// natively with the page's own theme). npm does not render mermaid, and the
// old pipeline handed the diagram to a third-party web renderer (a
// mermaid.ink URL) whose output came back with an opaque background that
// breaks dark themes. This script is the local replacement: it extracts the
// mermaid block from the repo README, injects the picture-only palette, and
// renders assets/npm-readme-diagram.png with a TRANSPARENT background. The
// palette's fills, text and lines stay opaque on purpose (dark boxes, light
// text), so the transparent canvas reads on light and dark npm themes
// alike. Re-run this after every change to the mermaid block and commit the
// refreshed PNG - npm-readme.mjs embeds the committed bytes into
// package/README.md at publish time, so a stale PNG ships a stale picture.
//
// Usage (from the plugin repo root): node scripts/render-npm-diagram.mjs
// npx downloads mermaid-cli (puppeteer + chromium) on first run.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";

// Pinned mermaid-cli: the version the committed PNG is rendered with, for
// reproducible renders across machines.
const MERMAID_CLI = "@mermaid-js/mermaid-cli@12.2.0";

// The npm picture's palette: dark slate boxes, soft light text, vivid
// sky-blue accents. "background" is deliberately ABSENT: the canvas must
// stay transparent (mmdc -b transparent below) so the npm page's own theme
// shows through. Everything else is opaque on purpose: dark fills with
// light text stay readable on light and dark themes alike.
export const PALETTE = {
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
};

// The diagram keeps its natural size: useMaxWidth would squeeze it into the
// renderer's viewport and shrink the text.
export function diagramSource(code) {
  const init = JSON.stringify({
    theme: "base",
    themeVariables: PALETTE,
    flowchart: { useMaxWidth: false },
  });
  return `%%{init: ${init}}%%\n${code}`;
}

// -b transparent is the whole point: an alpha-channel canvas instead of an
// opaque background. -s 2 renders at 2x for crisp display on npm.
export function mmdcArgs(input, output) {
  return ["-i", input, "-o", output, "-b", "transparent", "-s", "2"];
}

function main() {
  const root = new URL("../", import.meta.url);
  const source = readFileSync(new URL("README.md", root), "utf8");
  const match = source.match(/```mermaid\r?\n([\s\S]*?)```/);
  if (!match) {
    console.error(
      "render-npm-diagram: no mermaid block found in README.md - nothing to render",
    );
    process.exit(1);
  }
  const code = match[1].replace(/\r\n/g, "\n");
  const work = mkdtempSync(join(tmpdir(), "vibe-diagram-"));
  const input = join(work, "diagram.mmd");
  const output = join(work, "diagram.png");
  try {
    writeFileSync(input, diagramSource(code));
    // One composed command string (shell: true): npx is a .cmd shim on
    // Windows, and an args array with shell:true is deprecated (DEP0190).
    // The temp paths are the only variable parts and are quoted.
    const command = [
      "npx",
      "-y",
      "-p",
      MERMAID_CLI,
      "mmdc",
      ...mmdcArgs(input, output),
    ]
      .map((part) => (/\s/.test(part) ? `"${part}"` : part))
      .join(" ");
    const run = spawnSync(command, { stdio: "inherit", shell: true });
    if (run.status !== 0) {
      console.error(
        `render-npm-diagram: mmdc failed with exit code ${run.status}`,
      );
      process.exit(run.status ?? 1);
    }
    if (!existsSync(output)) {
      console.error(
        "render-npm-diagram: mmdc reported success but produced no PNG",
      );
      process.exit(1);
    }
    mkdirSync(new URL("assets/", root), { recursive: true });
    copyFileSync(output, new URL("assets/npm-readme-diagram.png", root));
    console.log(
      "render-npm-diagram: wrote assets/npm-readme-diagram.png (transparent background)",
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
