// Builds the npm-facing README from the repo README.
//
// GitHub renders the mermaid diagram natively with the page's own theme, so
// the repo README keeps a theme-neutral mermaid block. npm does not render
// mermaid, and npm's markdown rewriting does not reliably resolve relative
// image paths (npm/marky-markdown#432), so this script swaps the block for
// the committed diagram PNG (assets/npm-readme-diagram.png, rendered locally
// by scripts/render-npm-diagram.mjs with a transparent background) embedded
// as a base64 data URI: the npm page is fully self-contained, the diagram is
// never posted to a third-party renderer, and the transparent canvas lets
// the npm page's own theme show through. One source of truth: the repo
// README.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const root = new URL("../", import.meta.url);
const source = readFileSync(new URL("README.md", root), "utf8");
const mermaid = source.match(/```mermaid\r?\n([\s\S]*?)```/);

if (!mermaid) {
  writeFileSync(new URL("package/README.md", root), source);
  console.log("npm README: no mermaid block found, shipped verbatim");
} else {
  const png = new URL("assets/npm-readme-diagram.png", root);
  if (!existsSync(png)) {
    console.error(
      "npm README: the diagram asset assets/npm-readme-diagram.png is missing - render it with scripts/render-npm-diagram.mjs before publishing, otherwise the npm page would ship without the diagram",
    );
    process.exit(1);
  }
  const image = `![architecture diagram](data:image/png;base64,${readFileSync(png).toString("base64")})`;
  writeFileSync(
    new URL("package/README.md", root),
    source.replace(/```mermaid\r?\n[\s\S]*?```/, image),
  );
  console.log(
    "npm README: mermaid block replaced with the locally rendered transparent diagram PNG (data URI)",
  );
}
