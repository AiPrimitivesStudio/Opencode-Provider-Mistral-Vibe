# Internals - architecture and development

How the pieces fit, what the plugin deliberately does not do, and how to work
on it.

## Architecture

Every request crosses the plugin as one Python process speaking NDJSON over
stdio: OpenCode keeps ownership of the agent loop, Vibe keeps ownership of
transport and credentials, and the only thing that leaves the machine is the
HTTPS call Mistral's own Vibe adapter makes - metered against your plan.

The plugin reuses Vibe's runtime *library code* (the same Python modules the
`vibe` CLI calls into), never the `vibe` CLI binary itself. Concretely, per
model request:

- **OpenCode owns** instructions, history, tools, approvals, compaction and
  subagents; the bridge runs exactly one model call per request - there is no
  second agent loop and no flattening of conversation history.
- **Credentials stay inside the Python process.** The bridge resolves the
  OIDC credential through Vibe's own machinery (`~/.vibe` login store); probe
  responses carry model metadata and an authentication-presence flag, never
  tokens; the crash-path traceback dump is redacted before it is written to
  disk.
- **Billing identity is the design**: requests carry the same client metadata
  the vibe CLI sends (`call_source: vibe_code`, Vibe's user-agent, tenant
  headers), so Mistral meters them against the workspace balance / abo
  credits instead of a raw API budget.
- Cancellation terminates only the bridge process belonging to that request.
- OpenCode HTTP hooks do not intercept Python's model requests.

## Cost reporting

Costs are reported from a maintained price table (`API_PRICES` in
`package/src/index.ts`, official Mistral API rates per 1M tokens), because
Vibe bills the workspace balance at exactly those rates. A blank cost in
OpenCode means the model has no entry in the table yet - **not** free usage.

## Scope and limitations

- Local-server integration; not registered in remote workspaces.
- Lists Vibe's curated Mistral-hosted models and configured Mistral-backend
  models; generic third-party provider backends are not supported.
- Supports text, reasoning, image input, function tools and token/cache usage.
- Structured output and forced tool choice fail explicitly; unsupported
  sampling settings produce stream warnings; PDF/audio input is not supported.
- Uses OpenCode's system prompt rather than Vibe's product prompt.
- Credential presence is checked locally; a successful paid model request
  still depends on account access. No sign-in is performed automatically.

## Development and tests

The installable package lives in `package/` (that is what `::path:package`
points at):

```
package/
  src/        TypeScript plugin + the Python bridge
  test/       unit (offline), bridge (real Vibe plan) and e2e suites
```

From this directory, with Node.js installed:

```sh
cd package
npm install
npm run test:unit     # offline gate; no API spend
npm run typecheck
npm run coverage:unit # offline c8 gate: >= 85% lines AND branches
npm run coverage      # full c8 gate (includes the token-spending suites)
npm run test:e2e      # spends real Vibe tokens
```

The unit suite is fully offline: a scripted fake bridge stands in for the real
one, and every configuration value and test seam is injected explicitly (the
suite never drives production code through the environment). The e2e suites
run the real bridge against the real Vibe plan - and one test sends a real
message to the live OpenCode server (service URL and password from
`~/.config/opencode/service.json`) - so they spend real tokens; run them only
when you need that verification.

### Test seams

- `configure({ bridge, config })` on `src/process.ts` - substitute a scripted
  bridge (`test/fixtures/fake-bridge.py`) and inject the plugin options.
- `configure({ installer, base, lockPollMs, config })` on `src/runtime.ts` -
  substitute a scripted runtime installer, relocate the managed runtime, and
  speed up lock polling in tests.
- `_setLatestFetcher(fn)` on `src/update.ts` - substitute the npm registry
  fetch so the update telemetry stays offline and deterministic.
- `_setProbedVersion(python, version)` on `src/runtime.ts` - pre-seed the
  version-probe cache for hermetic resolution tests.
- `VibeModel`'s second constructor argument injects the bridge executor.
- `test/loader.mjs` is required by every test script (TS transform); name unit
  tests `unit.*.test.mjs`, bridge/e2e tests `bridge.*` / `e2e.*`.

Plugin configuration arrives ONLY via opencode.json plugin options
(`context.options`); there are no environment variables.
