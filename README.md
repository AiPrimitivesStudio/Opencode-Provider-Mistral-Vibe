# Opencode Provider Mistral-Vibe

[![npm package](https://img.shields.io/npm/v/@aiprimitivesstudio/opencode-mistral-vibe?label=npm&logo=npm)](https://www.npmjs.com/package/@aiprimitivesstudio/opencode-mistral-vibe)
[![GitHub release](https://img.shields.io/github/v/release/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe?label=release&logo=github)](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/releases)

Adds Mistral Vibe to OpenCode as a model provider, so your coding agent runs on
the models your Vibe plan already pays for - not on a pay-per-token API key.

## Quick start

On the machine running the OpenCode server, install the plugin:

```sh
opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe
```

or straight from the GitHub repository:

```sh
opencode plugin add "github:AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe#main::path:package"
```

Then, inside OpenCode:

### Already using the vibe CLI

You are logged in, so you are nearly done: `/connect` -> **Mistral Vibe** ->
**Use Vibe login** -> pick a model in `/models`. Credentials are read at request
time, so models work immediately - no reconnect needed. (The connection badge
may still read not-logged-in until the next refresh; reconnecting once simply
clears it sooner.)

### Starting fresh with Vibe

There is no Vibe on this machine yet, so the plugin installs its own pinned
runtime in the background on first load - give that a moment. Then log in:

- **macOS / Linux** - run the login command once from a terminal, exactly as
  the connection status names it (the plugin-managed vibe binary):

```sh
~/.config/opencode/mistral-vibe-runtime/<pinned version>/bin/vibe --setup
```

- **Windows** - use the plugin's command instead:
  `/opencode-mistral-vibe-login Mistral Vibe` inside OpenCode. A bare
  `vibe --setup` in a terminal fails on Windows (the OIDC browser-login bug,
  mistral-vibe#841) - the plugin ships the fix and launches the browser
  login with it (details below). It opens the same sign-in page and
  confirms in the session when the login lands.

Either way it opens a browser to sign in to Mistral and stores the
credential once in `~/.vibe` (shared with the vibe CLI, should you ever
install it). Then `/connect` -> **Mistral Vibe** -> pick a model in
`/models`, and start prompting.

Pin a version by pointing at a tag instead of the branch
(`#v1.0.0::path:package`), or ride the newest release with `#latest` - it moves
with every release. A tag install stays on the version it resolved until you
run `opencode plugin update`; `#main` follows the branch instead.

## How it works

```mermaid
flowchart LR
    subgraph opencode["OpenCode - everything you already use"]
        loop["Sessions, prompts, skills, tools, agent loop"]
    end
    subgraph vibe["Mistral Vibe - used for exactly two things"]
        cred["Your Vibe credential"]
        calls["Plan-billed model calls (Vibe's own completion adapter)"]
    end
    mistral["Mistral API - metered against your Vibe plan"]
    loop -->|"one bridge process per model request"| calls
    cred -.->|"signs the call"| calls
    calls -->|"HTTPS with Vibe's own client identity"| mistral
```

OpenCode keeps ownership of everything you already use: sessions, history,
prompts, skills, tools, approvals and the agent loop. Vibe never manages any of
it - it contributes exactly two things: the OIDC credential, and the completion
adapter that sends each model call with Vibe's own client identity (so Mistral
bills your plan, not a raw API budget). The only thing that leaves the machine
is that one HTTPS call.

## Configuration

All configuration lives in your OpenCode config file (`opencode.json` or
`opencode.jsonc`) under the plugin's options:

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

| Option        | Default          | What it does                                                                                                       |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `python`      | discovery        | An explicit interpreter path for the bridge, used as-is                                                            |
| `vibePath`    | discovery        | Path to a `vibe` launcher (otherwise PATH, then `~/.local/bin/vibe`)                                               |
| `prewarm`     | `true`           | Keep one idle bridge with Vibe already imported (~0.6 s faster per request); `false` starts cold for every request |
| `uv`          | `uv` on PATH     | The `uv` binary used to create the managed runtime's venv                                                          |
| `basePython`  | `py` / `python3` | The fallback Python for the managed venv (`uv` is preferred when present)                                          |
| `autoInstall` | `true`           | Install the pinned runtime automatically when nothing compatible exists                                            |
| `updateCheck` | `true`           | Check npm for plugin updates and notify when a newer version exists                                                |
| `accounts`    | single default   | Vibe accounts: `[{ "name": "...", "main": true }]` - one provider per account (see below)                          |

Runtime resolution, the bootstrap, the auto-install boundary and process
behavior: see [docs/reference.md](docs/reference.md).

## Multiple accounts

One plugin, several Vibe accounts: list them under `accounts` and each becomes
its own provider - its own model catalog, its own connection status in
`/connect`, billed to its own plan.

- At most one account sets `main: true`; it uses the original `~/.vibe` login.
  With no `accounts` at all you get exactly that one default account - the
  plugin behaves as a single-account setup, credentials untouched.
- Every other account gets its own credential file, derived from its name -
  your current login is never touched.
- **Onboarding is the plugin's job, not yours.** Run
  `/opencode-mistral-vibe-login Work` inside OpenCode: a browser opens, you
  sign in as the _Work_ account, and the login is written directly to Work's
  own store - no backup/restore dance, nothing else on the machine changes.
  The plugin confirms in the session when it lands; on Windows it also
  launches the setup with the environment a bare `vibe --setup` lacks (the
  Credential Manager bug, mistral-vibe#841).
- An account appears in `/connect` once its login exists: until it is
  onboarded, its provider has no models to show.
- Then `/connect` -> **Work** -> pick a model.

Names are matched case-insensitively by the login command; two names that
derive the same provider id are rejected at startup with a clear error.
Store naming and the onboarding flow in detail:
[docs/reference.md](docs/reference.md#multiple-accounts).

## Windows: the OIDC browser-login fix

On Windows, the stock Vibe OIDC browser login cannot store its credential:
Windows Credential Manager rejects the OIDC token blob (WinError 1783,
[mistral-vibe#841](https://github.com/mistralai/mistral-vibe/issues/841)),
so a bare `vibe --setup` always fails there. **This plugin ships the fix** -
a file-based keyring backend that is part of the package itself (nothing to
install by hand) - and every login it performs launches the browser setup
with that backend selected: the first login
(`/opencode-mistral-vibe-login <account>`) and every added account alike.
If you already have a working `~/.vibe` login, nothing changes for you.

## Update notifications

When a newer version of the plugin is available, the plugin tells you - at
most once every 30 days per client you use (CLI, desktop app or website). The
toast shows the new version and the upgrade command; the desktop app adds an
Upgrade button. Set `updateCheck: false` to silence all of it. On demand, the
`/opencode-mistral-vibe-version` command shows the installed version, the
latest on npm and the upgrade command.

## When something fails

Errors are never masked: you see the actual HTTP status, quota or auth error,
and when OIDC credential resolution fails the plugin also reports what it
observed on the network. Error examples, rate limits (429) and the bridge
diagnostics log: see [docs/reference.md](docs/reference.md#troubleshooting).

## Documentation

| Doc                                    | What is inside                                                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/reference.md](docs/reference.md) | Configuration (incl. the multi-account example), runtime resolution, bootstrap and auto-install boundary, process behavior, multiple accounts (credential naming, the onboarding flow), all troubleshooting (errors, rate limits, diagnostics log) |
| [docs/internals.md](docs/internals.md) | Architecture (models, billing, credentials flow), multi-account internals (provider-per-account, the pool, the credential contract), cost reporting, scope and limitations, development and tests                                                  |

## License

MIT. Vibe is installed separately and remains subject to its own license and
service terms.

Based on the original idea of [opencode-with-vibe](https://github.com/ilyhalight/opencode-with-vibe).
