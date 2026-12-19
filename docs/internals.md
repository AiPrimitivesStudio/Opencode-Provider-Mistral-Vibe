# Internals - architecture and development

How the pieces fit, what the plugin deliberately does not do, and how to work
on it.

## Architecture

Every request crosses the plugin as one Python process speaking NDJSON over
stdio: OpenCode keeps ownership of the agent loop, Vibe keeps ownership of
transport and credentials, and the only thing that leaves the machine is the
HTTPS call Mistral's own Vibe adapter makes - metered against your plan.

The plugin reuses Vibe's runtime _library code_ (the same Python modules the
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

## Multiple accounts

Each configured account is a fully separate vertical slice, keyed off `config.ts`'s `Account` normalization:

- **One provider, account namespaces**: `index.ts` registers ONE provider (`mistral-vibe`, the constant display name "Mistral Vibe") in a single `editor.add` - every model id is `<slug>/<model>` under its account's namespace (labeled with the account name; there is no unprefixed case), the auto union under `auto/<model>` from two accounts on. One sdk hook scoped to the provider parses the incoming model id with `config.ts`'s `parseModelRef` (the FIRST slash is the namespace boundary) and hands VibeModel the RAW catalog id with the executor bound to the routed account's bridge - nothing below the hook (bridge, `model.ts`, prices, efforts) ever sees a namespaced id, and an unknown namespace head is a loud error naming the configured namespaces and the auto route (never a silent drop). Catalogs and `refresh` are per-account.
- **Integrations stay per-account, with a real OAuth flow**: `/connect` shows one card per account (`mistral-vibe-<slug>`, named `Mistral Vibe · <Account>`) even though the provider is one - the plugin needs every account live simultaneously, each with its own connection state and `credential.switched` refresh, and the credentials live in Vibe's own stores. Each card registers `type: "oauth"` with an `authorize` that launches the shipped headless driver and relays its `AUTH_URL`, a `refresh` that re-stats the account's store, and a stable `label` - NEVER the `external` method, which stacked a new credential row per click (`Green 2`, `Green 3`) and could not sign anyone in.
- **The pool is keyed by account**: one idle prewarmed worker per account (`process.ts`); accounts never share workers, and an env-identity comparison guards reuse within an account.
- **The credential contract is `VIBE_FILE_KEYRING_PATH`**: every account's bridge and onboarding run with the variable pointing at that account's own store (`~/.vibe/file_keyring.<slug>.json`) - it is set unconditionally, there is no no-override case. `VIBE_HOME` is deliberately **not** used to relocate credentials: Vibe's fallback to the original store is hardcoded, so it cannot isolate accounts.
- **The file-keyring backend ships with the plugin** (`src/vibe_file_keyring.py`), selected via `PYTHON_KEYRING_BACKEND` with the plugin's own `src/` on `PYTHONPATH` - nothing to provision by hand. The onboarding flow (`accounts.ts` `onboardLogin`) launches the shipped headless sign-in driver (`src/oidc_login.py`, never the `vibe` TUI, which cannot run without an interactive terminal) through the interpreter the bridge resolves, with the same environment plus the account's `VIBE_FILE_KEYRING_PATH`; the driver opens the browser itself, relays its authorization URL into the session, and a failure rejects immediately with the child's real captured output, while the store poll remains the completion verdict. It polls the store directly, and never touches any other file - the backup/restore dance an earlier design used is gone by construction.
- An un-onboarded account serves no models, so its models are absent from the provider's list until its credential lands (pinned by `e2e.isolated`).
- **The auto selector** (`src/auto.ts`, pure, no options): from two accounts on the provider's model list gains the `auto/` namespace - the deduped union of the accounts' authenticated catalogs - and the single hook routes each `auto/<model>` request through the account the selector picks, running it on that account's bridge executor, so it reuses the per-account prewarm pool unchanged. It keeps a per-account in-process state store (last budget, last budget error, 429 cooldowns - wiped by `resetAutoState()` on plugin setup and teardown).
- **Budget and 429 awareness ride existing paths**: the selector's ranking input is a `type: "budget"` bridge request per account (`billing/budget` under that account's own OIDC credential, refreshed at setup, every 5 minutes and lazily when stale, failures recorded with their real cause), 429s are intercepted in `process.ts`'s error path (`noteRateLimit`, clamping the forwarded Retry-After to 1 s-15 min, default 60 s), and catalog freshness is the shared 30-minute per-account refresh plus one refresh-and-reselect when no account offers the requested model (rate-limited to once per 60 s).

## Cost reporting

Costs are reported from **live** prices, never a shipped table: on every
catalog probe the bridge fetches the public Mistral price list (models.dev,
which mirrors mistral.ai/pricing; USD per 1M tokens - the model-catalog
endpoint itself carries no pricing), matches each served model by id or
catalog alias, and attaches the price to the catalog event. The last good
payload is cached on disk next to Vibe's catalog cache
(`prices_source: remote|cache|none` on the event). `package/src/prices.ts`
is only a last-good store fed by those events, plus the `-vibe-free` suffix
rule: the named free tier is an explicit zero and is never alias-matched to
its paid sibling. Vibe bills the workspace balance at exactly these rates. A
blank cost in OpenCode means the model has no fetched price yet - **not**
free usage.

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
npm run coverage:unit # offline c8 gate: >= 95% lines AND >= 90% branches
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
