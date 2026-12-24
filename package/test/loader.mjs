// Node's TypeScript type stripping does not map "./protocol.js" to "./protocol.ts"
// the way Bun (which opencode uses) does. This hook adds that mapping so the unit
// tests can import the plugin's real source files with plain `node --test`.
//
// The .tsx extension (src/tui-usage.tsx, design D2) needs more than a specifier
// remap: node refuses to load unknown extensions, and its type stripping does
// not transform JSX anyway. So the load hook below transpiles .tsx sources with
// typescript's transpileModule (react-jsx emit against the @opentui/solid JSX
// runtime), and the resolve hook redirects the emitted
// "@opentui/solid/jsx-runtime" imports to the test-only descriptor stub
// (test/fixtures/jsx-runtime-stub.mjs): no renderer needed at test time.
import { registerHooks } from "node:module"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import ts from "typescript"

const JSX_RUNTIME_STUB_URL = new URL("./fixtures/jsx-runtime-stub.mjs", import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opentui/solid/jsx-runtime") {
      return { url: JSX_RUNTIME_STUB_URL, shortCircuit: true }
    }
    if ((specifier.startsWith(".") || specifier.startsWith("file:")) && specifier.endsWith(".js")) {
      const parentDir = context.parentURL ? dirname(fileURLToPath(context.parentURL)) : process.cwd()
      const candidate = specifier.slice(0, -3) + ".ts"
      try {
        if (existsSync(join(parentDir, candidate))) return nextResolve(candidate, context)
      } catch {
        // fall through to the default resolution
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx")) {
      const source = readFileSync(fileURLToPath(url), "utf8")
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
          jsxImportSource: "@opentui/solid",
        },
      })
      return { format: "module", source: outputText, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})
