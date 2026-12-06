# Opencode Provider Mistral-Vibe

[![npm package](https://img.shields.io/npm/v/@aiprimitivesstudio/opencode-mistral-vibe?label=npm&logo=npm)](https://www.npmjs.com/package/@aiprimitivesstudio/opencode-mistral-vibe)
[![GitHub release](https://img.shields.io/github/v/release/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe?label=release&logo=github)](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/releases)

Adds Mistral Vibe to OpenCode as a model provider, so your coding agent runs on the models your Vibe plan already pays for - not on a pay-per-token API key.

Bug reports, feedback and feature requests: [open an issue](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues) - it is the fastest way to reach the maintainer.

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

### Option 1: Already using the vibe CLI

You are almost done if this machine already holds a Vibe plan login in `~/.vibe/file_keyring.json` - the file this plugin's login creates (or a manual login with the file-keyring environment, see [Manual login](docs/reference.md#manual-login)). Then `/connect` -> **Mistral Vibe** -> **Use Vibe login** -> pick a model in `/models`: credentials are read at request time, so models work immediately - no reconnect needed. (The connection badge may still read not-logged-in until the next refresh; reconnecting once simply clears it sooner.)

A vibe CLI that already works is not by itself evidence of that file: the plugin reads exactly one credential - the Vibe OIDC login in the shared file keyring. A CLI running on an API key, or an OIDC login stored in the OS keyring (macOS Keychain), does not carry over; use the one browser login in Option 2 instead.

### Option 2: Starting fresh with Vibe

There is no Vibe on this machine yet, so the plugin installs its own pinned runtime in the background on first load - give that a moment. Then log in with the plugin's command, which works everywhere.

Run `/opencode-mistral-vibe:login Mistral Vibe` inside OpenCode - it works on every platform, opens the browser sign-in, and confirms in the session when the login lands. On Windows this is the way: a bare `vibe --setup` in a terminal fails there (the OIDC browser-login bug, mistral-vibe#841) - the plugin ships the fix (details below).

It opens a browser to sign in to Mistral and stores the credential once in `~/.vibe` (shared with the vibe CLI, should you ever install it). Then `/connect` -> **Mistral Vibe** -> pick a model in `/models`, and start prompting. Prefer doing it from a terminal? That path - and why it must not be used on Windows - is in the [docs](docs/reference.md#manual-login).

Run `/opencode-mistral-vibe:help` any time to see every command the plugin offers with a short description of each, together with a compact summary of the options and links to the docs.

For a quick look at how things stand, `/opencode-mistral-vibe:status` shows every account's connection, budget and runtime health at a glance, `/opencode-mistral-vibe:models` lists each account's models with their costs, `/opencode-mistral-vibe:refresh` re-fetches the catalogs and budgets on demand, and `/opencode-mistral-vibe:doctor` diagnoses the setup and names every problem's real cause.

### Adding another account

A second Vibe plan? Each configured account becomes its own provider. Add one without editing anything by hand: run `/opencode-mistral-vibe:accounts add Work` inside OpenCode and the agent makes the one-line `accounts` entry in the plugin options for you, with the guided login following once OpenCode reloads the config. `remove <name> [--delete-credentials]` and `rename <old> <new>` work alongside, and `/opencode-mistral-vibe:config open` shows the config file in your OS default app - details in the [docs](docs/reference.md#multiple-accounts). From two configured accounts on, a `mistral-vibe-auto` provider also appears and picks the account per request (remaining budget + rate-limit awareness) - [the details](docs/reference.md#auto-provider).

Pin a version by pointing at a tag instead of the branch (`#v1.0.0::path:package`), or ride the newest release with `#latest` - it moves with every release. A tag install stays on the version it resolved until you run `opencode plugin update`; `#main` follows the branch instead.

## How it works

```mermaid
flowchart LR
    subgraph opencode["OpenCode - everything you already use"]
        loop["Sessions, prompts, skills, tools, agent loop"]
    end
    subgraph vibe["Mistral Vibe CLI - used for exactly two things"]
        cred["Your Vibe credential"]
        calls["Plan-billed model calls (Vibe's own completion adapter)"]
    end
    subgraph mistral["Mistral API"]
        metered["Metered against your Vibe plan"]
    end
    loop -->|"one bridge process per model request"| calls
    cred -.->|"signs the call"| calls
    calls -->|"HTTPS with Vibe's own client identity"| mistral
```

OpenCode keeps ownership of everything you already use: sessions, history, prompts, skills, tools, approvals and the agent loop. Vibe never manages any of it - it contributes exactly two things: the OIDC credential, and the completion adapter that sends each model call with Vibe's own client identity (so Mistral bills your plan, not a raw API budget). The only thing that leaves the machine is that one HTTPS call.

## Configuration

All configuration lives in your OpenCode config file (`opencode.json` or `opencode.jsonc`) under the plugin's options - the complete options table and examples: [docs/reference.md](docs/reference.md#configuration).

## Multiple accounts

One plugin, several Vibe accounts: list them under `accounts` and each becomes its own provider - its own model catalog, its own connection status in `/connect`, billed to its own plan. Onboard a new one with `/opencode-mistral-vibe:login <account>`; the `main` account keeps the original `~/.vibe` login and your current login is never touched. From two accounts on, a derived `mistral-vibe-auto` provider also appears: it lists every account's models once and picks the account per request by remaining budget and rate-limit headroom - [the details](docs/reference.md#auto-provider). Store naming, the onboarding flow and the per-account rules: [docs/reference.md](docs/reference.md#multiple-accounts).

## Windows: the OIDC browser-login fix

On Windows, the stock Vibe OIDC browser login cannot store its credential: Windows Credential Manager rejects the OIDC token blob (WinError 1783, [mistral-vibe#841](https://github.com/mistralai/mistral-vibe/issues/841)), so a bare `vibe --setup` always fails there. **This plugin ships the fix** - a file-based keyring backend that is part of the package itself (nothing to install by hand) - and every login it performs launches the browser setup with that backend selected: the first login (`/opencode-mistral-vibe:login <account>`) and every added account alike. A login that already lives in `~/.vibe/file_keyring.json` (created by this plugin, or by the file-keyring manual login in the [docs](docs/reference.md#manual-login)) is exactly what the plugin reads, so it keeps working as is; a `~/.vibe` login stored any other way (an API key, or an OIDC token in the OS keyring) is a different credential and does not carry over - sign in once with `/opencode-mistral-vibe:login`.

## Update notifications

When a newer version of the plugin is available, the plugin tells you - at most once every 30 days per client you use (CLI, desktop app or website). The toast shows the new version and the upgrade command; the desktop app adds an Upgrade button. Set `updateCheck: false` to silence all of it. On demand, the `/opencode-mistral-vibe:version` command shows the installed version, the latest on npm and the upgrade command.

## When something fails

Errors are never masked: you see the actual HTTP status, quota or auth error, and when OIDC credential resolution fails the plugin also reports what it observed on the network. Error examples, rate limits (429) and the bridge diagnostics log: see [docs/reference.md](docs/reference.md#troubleshooting). For a bug report without the copy-paste legwork, run `/opencode-mistral-vibe:report`: it collects the plugin version, platform, per-account connection statuses and the diagnostics-log pointers, and the agent drafts the GitHub issue with you and posts it only after your approval.

## Documentation

| Doc                                    | What is inside                                                                                                                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/reference.md](docs/reference.md) | Configuration (the complete options table and examples), runtime resolution, bootstrap and auto-install boundary, process behavior, multiple accounts (credential naming, the onboarding flow), all troubleshooting (errors, rate limits, diagnostics log) |
| [docs/internals.md](docs/internals.md) | Architecture (models, billing, credentials flow), multi-account internals (provider-per-account, the pool, the credential contract), cost reporting, scope and limitations, development and tests                                                          |

## License

MIT. Vibe is installed separately and remains subject to its own license and service terms.

Based on the original idea of [opencode-with-vibe](https://github.com/ilyhalight/opencode-with-vibe).
