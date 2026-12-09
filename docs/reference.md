# Reference - configuration and troubleshooting

Details that did not belong in the README: how the plugin resolves its Python
runtime, the automatic install and its boundaries, process behavior, and every
troubleshooting surface (real errors, rate limits, the diagnostics log).

## Configuration

All configuration lives in OpenCode's config file (`opencode.json` or `opencode.jsonc`) under the plugin's options:

```json
{
  "plugins": [
    {
      "package": "@aiprimitivesstudio/opencode-mistral-vibe",
      "options": {
        "python": "C:/path/to/python.exe",
        "vibePath": "C:/path/to/vibe.exe",
        "prewarm": true,
        "uv": "C:/path/to/uv.exe",
        "basePython": "C:/path/to/python.exe",
        "autoInstall": true,
        "updateCheck": true,
        "accounts": [{ "name": "Personal", "main": true }, { "name": "Work" }]
      }
    }
  ]
}
```

Every option is optional; this is the complete list:

| Option        | Default          | What it does                                                                                                                                                                                                                                                                  |
| ------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `python`      | discovery        | An explicit interpreter path for the bridge, used as-is                                                                                                                                                                                                                       |
| `vibePath`    | discovery        | Path to a `vibe` launcher (otherwise PATH, then `~/.local/bin/vibe`)                                                                                                                                                                                                          |
| `prewarm`     | `true`           | Keep one idle bridge with Vibe already imported (~0.6 s faster per request); `false` starts cold for every request                                                                                                                                                            |
| `uv`          | `uv` on PATH     | The `uv` binary used to create the managed runtime's venv                                                                                                                                                                                                                     |
| `basePython`  | `py` / `python3` | The fallback Python for the managed venv (`uv` is preferred when present)                                                                                                                                                                                                     |
| `autoInstall` | `true`           | Install the pinned runtime automatically when nothing compatible exists                                                                                                                                                                                                       |
| `updateCheck` | `true`           | Check npm for plugin updates and notify when a newer version exists                                                                                                                                                                                                           |
| `accounts`    | single default   | Vibe accounts: `[{ "name": "...", "main": true }]` - each named account serves its models as `<slug>/<model>` inside the one provider, and from two accounts on the `auto/` route appears (see [Multiple accounts](#multiple-accounts) and [The auto route](#the-auto-route)) |

`Personal` (the `main` account) uses the original `~/.vibe` login; `Work` gets its own credential store and serves its models under its own namespace (`work/<model>`) inside the one Mistral Vibe provider. Without `accounts`, the plugin is the single-account setup against the original store. Runtime resolution, the bootstrap, the auto-install boundary and process behavior: the sections below. Naming, the onboarding flow and the per-account rules: [Multiple accounts](#multiple-accounts).

## Runtime resolution and the bootstrap

The plugin speaks Vibe's internal Python adapter API, so it is deliberately
**pinned to one tested runtime version** - never floating. The pin lives in a
single source constant (`REQUIRED_VIBE_VERSION` in `package/src/runtime.ts`);
the managed runtime, the automatic install and the compatibility gate all
derive from it, and a runtime outside the pinned line fails with an explicit
error naming the version it needs instead of guessing. At startup it picks a
runtime in this order:

1. the `python` option - an explicit interpreter path, used as-is;
2. the plugin-managed runtime it installed itself
   (`~/.config/opencode/mistral-vibe-runtime/<pinned version>/`);
3. any Vibe you already have - **but only if its version is on the pinned
   runtime's line**.

If nothing compatible exists, the plugin installs its own pinned copy in the
background: atomically (temp dir + swap), behind a cross-process lock, without
ever upgrading, downgrading or otherwise touching a Vibe you already use. Your
own tool keeps working for your CLI use, whatever version it runs; OpenCode
uses its private pinned copy. Installs never block server startup, and a
failed install surfaces its real cause.

### The auto-install boundary

Automatic installs stay inside the runtime's major version line: patch and
minor pins install automatically; a **major crossing refuses loudly**, naming
both the version you have and the version the plugin wants, with the explicit
path forward (remove the old managed runtime, or point the `python` option at
a compatible interpreter). A machine must not decide a breaking upgrade.

Set `autoInstall: false` in the plugin options to disable the bootstrap; the
plugin then fails loudly instead of silently using an incompatible runtime.

## Paths and process behavior

- Model requests spawn one bridge process each; the bridge's stdio is a
  private NDJSON protocol and its stderr is deliberately ignored (every real
  failure crosses as a structured error event).
- By default one idle bridge with Vibe already imported waits for the next
  model request (`prewarm` option; ~0.6 s faster per request, ~85 MB of
  memory, stops after 10 idle minutes). Each request still runs in its own
  process and reads configuration and credentials at request time. Set
  `prewarm: false` to start cold for every request.
- `VIBE_HOME` is honored by Vibe itself for user configuration and
  authentication.

### Manual login

The one login path that works on every platform is the plugin's accounts command in its login form: `/opencode-mistral-vibe:accounts login <account>` inside OpenCode. It launches the shipped headless sign-in driver (`src/oidc_login.py`) through the same interpreter the bridge resolves, with the file-keyring environment injected (the fix the plugin ships): the driver needs no terminal, opens the browser itself, and relays the authorization URL into the session as soon as it has it. The plugin waits for the login to land in the account's store, and confirms in the session; a driver failure surfaces its real captured output immediately.

For those who prefer the terminal, the same setup can be run by hand - but only with that environment, because a bare `vibe --setup` never writes the store the plugin reads: on Windows it always fails (WinError 1783, mistral-vibe#841), on macOS the token lands in the Keychain which the plugin cannot read (it forces the file backend in every bridge process), and on Linux/WSL there is no OS keyring at all, so the save fails. The honest manual command is:

```sh
VIBE_CLI_OIDC_ENABLED=1 \
PYTHON_KEYRING_BACKEND=vibe_file_keyring.FileKeyring \
PYTHONPATH=<the live plugin's src dir, e.g. ~/.config/opencode/plugins/mistral-vibe/src - the live folder keeps the mistral-vibe name> \
~/.config/opencode/mistral-vibe-runtime/<pinned version>/bin/vibe --setup
```

For a named account add `VIBE_FILE_KEYRING_PATH=~/.vibe/file_keyring.<slug>.json` so the login lands in that account's own store. On WSL the browser does not have to run inside WSL: open the printed authorization URL in any browser (for example on the Windows host) - the `127.0.0.1:8766` callback is relayed into WSL by WSL's own localhost forwarding (`wslrelay.exe`). The by-hand setup needs an interactive terminal, which is exactly why the plugin's own command does not use it.

When something fails, `/opencode-mistral-vibe:report` collects the plugin version, platform, per-account connection statuses and the diagnostics-log pointers, and the agent drafts the GitHub issue with you and posts it only after your approval - see [Troubleshooting](#troubleshooting).

Everything the command collects stays in your session - it is handed to the local agent, not to the plugin's maintainers and not to anyone else: the plugin has no telemetry, no uploads, and no collection of any kind. The only data that ever leaves your machine is the GitHub issue you explicitly approve, and your own agent posts it through your own tooling.

For an overview of every command in one place, `/opencode-mistral-vibe:help` prints the full command list with a one-line description each, the options summary with its defaults, and the documentation links.

Three commands give the setup its visibility, and they are steer-only: `/opencode-mistral-vibe:status` prints the in-memory snapshot - per-account connection state, authenticated model counts, remaining budget with its resets-in time, 429 cooldowns, where each catalog came from, and the resolved runtime line - assembled entirely from state the plugin already holds, with zero fetches, followed by the five health probes (the runtime gate against the pinned version, each credential store's existence and parseability - never its content - the keyring backend import, a zero-spend bridge probe per account, and the diagnostics log's stat only), every probe and snapshot line reporting its real cause, never a mask; `/opencode-mistral-vibe:models` lists each account's models with their authenticated state and their live fetched costs (input, output, cache read and write per 1M tokens, from the public price list the bridge fetches with each catalog probe - never a static table), and a model with no fetched price says so honestly - a blank cost never means free; each account's list is the plan's curated catalog plus every chat-capable model the account's own `/v1/models` list adds on top - the uncovered ids merge into the catalog itself, so the models complete rather than only list - as conservative entries marked `curated: false`; and `/opencode-mistral-vibe:refresh` re-fetches catalogs and budgets on demand by reusing the same functions the 30-minute and 5-minute intervals run, and states its skip reason when no auto route exists (below two accounts).

## Multiple accounts

The `accounts` option adds Vibe accounts inside the one **Mistral Vibe** provider - the provider's identity never changes with your config. Each account brings its own model catalog, its own connection card in `/connect` and its own plan billing; the accounts are told apart by their model ids: the main account's models keep their unprefixed ids, a named account's models appear under its namespace as `<slug>/<model>`, and the auto route (from two accounts on) as `auto/<model>`. The full setup example is in [Configuration](#configuration); the option's shape:

```json
"accounts": [{ "name": "Personal", "main": true }, { "name": "Work" }]
```

- **At most one account** may set `main: true` - the account that uses the original `~/.vibe` login. More than one is a startup error naming them. A `main: true` entry may omit the name; it defaults to "Mistral Vibe".
- Absent `accounts` entirely = the single default account, which is exactly that original store. Nothing about the single-account setup changes.
- **The array merges the default main account in**: when no entry sets `main: true`, the default main account (the original `~/.vibe` login, named "Mistral Vibe") is resolved in front of your named accounts - configuring named accounts can never drop the original store's account. Adding an account never changes an existing model reference: the main account's ids stay unprefixed either way.
- A named account serves its models as `<slug>/<model>` - for example `Work` serves `work/mistral-medium-3.5` - labeled "Mistral Medium 3.5 (Work)" in the model picker. Two accounts deriving the same account id are a startup error - give them distinct names. An account whose name derives the reserved `auto` namespace is rejected: that namespace belongs to the auto route.

### Selecting an account

To use an account for a session, pick its labeled model in the model picker, or set the model reference in your opencode config. To make an account your default, write its namespaced reference into the config defaults you rely on (`model`, per-agent `models`); there is deliberately no global account switch, because written references must keep meaning the same thing forever. To let the plugin pick the account for you, use the auto models, e.g. `mistral-vibe/auto/mistral-medium-3.5`.

### Migrating from v1.x

One provider now holds every account as a model-id namespace, so the v1.x reference forms move:

| v1.x reference                | v2.0.0 reference                   |
| ----------------------------- | ---------------------------------- |
| `mistral-vibe/<model>`        | unchanged - `mistral-vibe/<model>` |
| `mistral-vibe-<slug>/<model>` | `mistral-vibe/<slug>/<model>`      |
| `mistral-vibe-auto/<model>`   | `mistral-vibe/auto/<model>`        |

Written references in your opencode config (the default `model`, per-agent `models`) are yours to update by hand - a namespace move is never done silently. The main account's references are the anchor: they are byte-identical in both versions, and with the merged main an accounts array that only names accounts leaves them untouched.

### The accounts command

`/opencode-mistral-vibe:accounts` is the no-hand-edit path through the rules above: the plugin validates the request and steers exactly one instruction message, and the agent performs the surgical, comment-preserving config edit under OpenCode's permission machinery - the plugin itself never writes config files. The four verbs:

- `add <name>` - the agent sets the `accounts` array to the complete proposal - the main entry first with `"main": true`, then every existing named account, then the new one - so the visible config never lies (and with the merged main, even a sloppy edit that drops the main entry resolves identically). The guided browser sign-in launches with the add: the account appears in `/connect` once OpenCode reloads the config, already logged in, and its models appear under the Mistral Vibe provider as `<slug>/<model>` (see [The onboarding flow](#the-onboarding-flow)). An already-configured name (matched case-insensitively) adds nothing - the answer points at `login <name>` instead.
- `remove <name> [--delete-credentials]` - the agent removes the config entry; the account's credential store is **kept** and its path is named in the instruction. With `--delete-credentials` the agent deletes that store file as well, but only after your explicit confirmation in the session (OpenCode's permission machinery is the backstop) - the plugin never deletes credential stores. The main account's store is the original `~/.vibe/file_keyring.json`, which the vibe CLI itself uses.
- `rename <old> <new>` - for a named account, the agent edits the config entry AND renames the store file `~/.vibe/file_keyring.<old-slug>.json` to `~/.vibe/file_keyring.<new-slug>.json` (a plain file rename - nothing inside the file changes, so the login survives). The account's id changes with the name (`mistral-vibe-<slug>`), so reconnect the account in `/connect` after the reload - and the model namespace moves with it: references `mistral-vibe/<old-slug>/<model>` become `mistral-vibe/<new-slug>/<model>`, so update every saved reference. For the main account it is a config edit only: the original store stays untouched whatever the account is called, and the rename is cosmetic - no model reference changes, because the main account's models keep their unprefixed ids.
- `login <name>` - runs the guided sign-in for a configured account: the plugin launches the shipped headless sign-in driver (`src/oidc_login.py`, never the `vibe` TUI) through the interpreter the bridge resolves, with the file-keyring environment, waits for the login to land in the account's store (up to 10 minutes) and confirms in the session (see [The onboarding flow](#the-onboarding-flow)). A name that is not configured proposes creating the account instead: accept by running `add <name>` (it performs both), or do nothing - nothing has been changed.

OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229).

### Credential file naming

| Account        | Store                                                         |
| -------------- | ------------------------------------------------------------- |
| main / default | `~/.vibe/file_keyring.json` (the original - never overridden) |
| named          | `~/.vibe/file_keyring.<slug>.json`                            |

The slug is the account name lowercased with every non-alphanumeric run
collapsed to a single hyphen (`"Work"` -> `work`, `"Side Project"` ->
`side-project`). Named accounts read and write **only** their own file; the
original store is never in their flow.

### The onboarding flow

You never run `vibe --setup` by hand for a named account - the plugin owns the
flow:

1. `/opencode-mistral-vibe:accounts login <account>` inside OpenCode (the account
   name is matched case-insensitively; a bare `/opencode-mistral-vibe:accounts`
   lists the configured accounts).
2. The plugin launches the shipped headless sign-in driver (`src/oidc_login.py`, never the `vibe` TUI) through the interpreter the bridge resolves, with the file-keyring environment (`PYTHON_KEYRING_BACKEND` + the backend that ships with the plugin on `PYTHONPATH` - on Windows a bare setup in a terminal fails with WinError 1783, mistral-vibe#841) and `VIBE_FILE_KEYRING_PATH` pointing directly at the account's own store; the driver needs no terminal, opens the browser itself, and relays the authorization URL into the session as soon as it has it.
3. A browser opens; you sign in as **that** account. The tokens land in the
   account's own file - no backup, no restore, nothing else is touched.
4. The plugin polls the store (up to 10 minutes) and confirms in the session:
   the account is added, and reconnecting it in `/connect` loads its models.
   On timeout or error it says so and changes nothing - re-running the
   command is safe at any time.

For the main account the same command performs the original login (into the
original store) with the same Windows keyring environment.

The account itself is configured with `/opencode-mistral-vibe:accounts add <name>`, the no-hand-edit entry (see [The accounts command](#the-accounts-command)): the add steers the config edit and launches the flow above immediately - the account appears in `/connect` once OpenCode has reloaded the config, already logged in.

### The auto route

With two or more accounts configured, one more model namespace appears inside the provider: the **auto route**, `auto/<model>`. It exists only from two accounts on - with zero or one account there is no auto route - and it has no options of its own: it is derived entirely from `accounts`, so it appears, updates and disappears with that list.

Its model list is the union of the accounts' catalogs: only the models an account is actually authenticated for, deduplicated by model id, labeled "(Auto)", recomputed on every refresh.

Each request through it is served by the account the auto selector picks. The ranking is remaining Vibe plan budget first - the account with the most budget left serves - then rate-limit history: an account that just answered 429 cools down and is skipped whenever another viable account exists.

The budget is read from the account itself: the bridge fetches `billing/budget` under that account's own credential, so no key or token ever leaves the bridge. Budgets are fetched at setup, refreshed every 5 minutes, and lazily whenever an account's budget is stale.

A failed budget fetch never breaks serving: the last good budget stays in use, the real cause is logged with its HTTP status, and the account keeps serving - ranked as budget-blind, which makes it lowest priority while it stays usable.

A 429 cooldown lasts as long as Mistral asked for (the forwarded `Retry-After`, clamped to between 1 second and 15 minutes, 60 seconds when Mistral sends none). If every model-bearing account is cooling down at once, the one whose cooldown ends soonest serves anyway - so a 429 that keeps recurring surfaces to you unmasked instead of being hidden behind the rotation.

Catalogs stay fresh without a restart: every account's catalog refreshes every 30 minutes, and when you request a model no account currently offers, the selector triggers one extra refresh (rate-limited to once per 60 seconds), retries selection once with the fresh catalogs, and only then surfaces the real error if the model exists nowhere.

None of this costs anything: budget and catalog requests are not completions, so the auto route's housekeeping spends zero tokens against your plans.

### An account that is not onboarded yet

A configured account whose credential file does not exist yet has no models to serve, so its card stays out of `/connect` and its models out of the list until its login lands. That is expected, not a bug - run `/opencode-mistral-vibe:accounts login <name>` and it appears.

## Troubleshooting

### Errors are never masked

You see the actual HTTP status, quota or auth error, and when OIDC credential
resolution fails the plugin also reports what it observed on the network -
for example:

```
OidcError: OIDC credential resolution failed; explicitly re-login
(network check to api.mistral.ai:443 failed: gaierror [Errno 11001] getaddrinfo failed)
```

means the machine is offline; "network reachable" in the same message means the login store needs attention. Re-login always goes through the plugin's accounts command in its login form, `/opencode-mistral-vibe:accounts login <account>`, which launches the runtime actually serving requests with the file-keyring environment selected.

### Rate limits (429)

OpenCode owns retries, and the bridge cooperates with it: on a 429 the bridge
forwards Mistral's own `Retry-After` / `retry-after-ms` and `x-ratelimit-*`
response headers, so OpenCode's retry schedule waits at least the delay
Mistral asked for instead of guessing. Mistral's capacity errors (codes
`3505`/`3801`, not your rate limit) are also reported with their status and
retry later. A 429 whose rate-limit headers say the model's per-minute limit
is 0 is not something any retry can fix - that model is capped by the plan, so
pick a different model or plan.

### The bridge diagnostics log

When the bridge itself fails, it appends a redacted record to `~/.vibe/opencode-mistral-vibe-errors.log` (rotating: at ~100 KB the file shifts to `.1`, `.2`, `.3` and the oldest is dropped, so the footprint stays bounded). Each record holds the traceback, the real HTTP status, the allowlisted rate-limit response headers and the request URL - enough to see exactly what Mistral returned without any credential material. The file is yours to delete at any time; the plugin itself never reads it back, but `/opencode-mistral-vibe:report` points the agent at it (path, rotation, redaction) so the agent can read the tail with its own tools when drafting the issue.
