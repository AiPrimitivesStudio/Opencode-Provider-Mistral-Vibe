# Opencode Provider Mistral-Vibe

[![npm package](https://img.shields.io/npm/v/@aiprimitivesstudio/opencode-mistral-vibe?label=npm&logo=npm)](https://www.npmjs.com/package/@aiprimitivesstudio/opencode-mistral-vibe)
[![GitHub release](https://img.shields.io/github/v/release/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe?label=release&logo=github)](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/releases)

Adds Mistral Vibe to OpenCode as a model provider, so your coding agent runs on the models your Vibe plan already pays for - not on a pay-per-token API key.

Bug reports, feedback and feature requests: [open an issue](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues) - it is the fastest way to reach the maintainer.

## Quick start

### 1. Install the plugin

On the machine running the OpenCode server:

```sh
opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest
```

`@latest` rides the newest release, and opencode's update check (about every 24 hours) takes new versions on its own.

### Updating

To update the configured plugin to the latest version:

```sh
opencode plugin update
```

### 2. Add an account and sign in

Every account is a named account with its own credential store. Run inside OpenCode:

```text
/opencode-mistral-vibe:accounts add Alpha
```

The agent adds the config entry and the guided sign-in launches: a browser opens - sign in with your Mistral Vibe plan account. The command confirms in the session when the login lands. It works on every platform.

- To sign in to a configured account again: `/opencode-mistral-vibe:accounts login Alpha`.
- Already signed in with the `vibe` CLI on this machine? Add the account with `--copy-login`: the existing login is copied into the new account's own store before the sign-in.
- The original store is only ever read, never modified.

### 3. Pick a model and go

Sign in: `/connect` -> **Mistral Vibe · <Account>** -> **Sign in to Mistral Vibe**, then pick a model in `/models`. The card runs the same headless Vibe login as `/opencode-mistral-vibe:accounts login <name>`. The card is one ACCOUNT of the single **Mistral Vibe** provider - never connect the built-in **Mistral** provider, which is a different thing and would add a second Mistral entry.

### 4. More (optional)

- Another Vibe plan: `/opencode-mistral-vibe:accounts add Beta` - the config entry and the guided sign-in happen for you, and its models appear as `beta/<model>` inside the Mistral Vibe provider ([multi-account guide](docs/reference.md#multiple-accounts)).
- Health at a glance: `/opencode-mistral-vibe:status` shows every account's live state in one place.
  - It first refreshes every account's budget and publishes the usage snapshot, the same zero-completion plan read the 5-minute cadence runs, so the TUI sidebar stays current.
  - Each account's line carries the session's identity email beside the account name when the ID token carries one.
  - The Budget line renders the account's remaining figure and reset, and gains a `windows:` segment when the payload carries windows that add information beyond the top-level budget.
  - Windows render verbatim (`week 61.20% used (resets in 5h 12m)`); a window mirroring the top-level figures renders once, never twice, and resets above 24 hours render as days plus hours (`resets in 14d 12h`).
  - The `Usage limit:` line is entered by the observed usage-limit error class, never a period name: the API's sentence and status verbatim, plus the hourly probe when limited, or `none`, or `unknown` with the state read's real failure.
  - A Paths section lists the machine- and account-specific paths: the interpreter, each account's credential store and session home, and the diagnostics log.
  - Your models with costs: `/opencode-mistral-vibe:models`. Every command: `/opencode-mistral-vibe:help`.
- Usage in the TUI: the session sidebar and the home and prompt footers surface the live figures.
  - The sidebar usage block carries a header line, new in v6.4.0: `▼ Mistral Vibe usage` when expanded, `▶ Mistral Vibe usage, N accounts` when collapsed.
  - A mouse click on the header collapses or expands the block; the choice persists across TUI restarts, and the default is expanded.
  - Each account renders two lines: line 1 the identity, line 2 the figures.
  - Line 1 is the account name plus the session's identity email when the ID token carries one, the account name alone otherwise.
  - Line 2 is the figures (`46.24%, 6d, $171.59 left`): percent left, the renewal-based days label, the remaining figure with its currency, the word left once at the end.
  - Under the auto route the same two-line aggregate renders per currency: `auto, 2 accounts (limited: Beta)` then `36.02%, 12d, €340.50 left` (percent remaining, the closest renewal, the summed remaining).
  - The home and prompt footers keep their one-line shape: the account serving the selected model (`Alpha: 46.24% left, 6d`) or the auto route's aggregated remaining.
  - Two commands, new in v6.4.0, toggle visibility: `/opencode-mistral-vibe:sidebar-usage` for the sidebar usage block, `/opencode-mistral-vibe:statusbar-usage` for the status bar usage lines.
  - Both settings persist, default to visible, and land at the next TUI restart or plugin reload.
  - Every state stays honest: `budget pending` until the first fetch lands, `limited` with the API's own sentence and status, and a failed fetch with its real cause.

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

- **OpenCode keeps owning** everything you already use: sessions, history, prompts, skills, tools, approvals, the agent loop.
- **The plugin adds exactly two things:**
  - the OIDC credential, obtained with the login command;
  - the plan-billed calls: each request goes out through Vibe's own completion adapter, so Mistral bills your plan, not a raw API budget.

Budget figures ride the same credential and stay always on: every configured account's budget is fetched when the plugin starts and refreshed every 5 minutes, the same fetch the auto route's ranking always used, now run for every account. A single-account setup has live figures too, and the TUI surfaces, `/opencode-mistral-vibe:status` and the auto route all read that one fetch.

Those background reads are the plan's own account figures and model lists, never your prompts.

Apart from those plan reads, the only thing that leaves the machine is that one HTTPS call.

## Configuration

All configuration lives in your OpenCode config file (`opencode.json` or `opencode.jsonc`) under the plugin's options - the complete options table and examples: [docs/reference.md](docs/reference.md#configuration).

## Multiple accounts

One provider, several Vibe accounts:

- Every account is a named account with its own credential store (`~/.vibe/file_keyring.<slug>.json`) and serves its models as `<slug>/<model>` (for example `beta/mistral-medium-3.5`), with its own card in `/connect`, billed to its own plan. Adding an account never changes an existing account's model references.
- Onboard, remove, rename or sign in again with `/opencode-mistral-vibe:accounts add|remove|rename|login` - adding launches the guided sign-in.
- From two accounts on, the `auto/` route appears: every account's authenticated models listed once as `auto/<model>`, the serving account picked per request by remaining budget and rate-limit headroom ([details](docs/reference.md#the-auto-route)).
- Moving from v1.x? Every account now lives inside the one provider as a namespace: the [migration table](docs/reference.md#migrating-from-v1x) maps every reference form.

Store naming, the onboarding flow and the per-account rules: [docs/reference.md](docs/reference.md#multiple-accounts).

## Update notifications

- A newer plugin version surfaces as a toast at most once every 30 days per client, showing the new version and the upgrade command. On a following install (`@aiprimitivesstudio/opencode-mistral-vibe@latest`) the update check then takes the new version on its own.
- `updateCheck: false` silences it; `/opencode-mistral-vibe:version` shows the installed and latest versions on demand.

## When something fails

- Errors are never masked: you see the real HTTP status, quota or auth cause. Error examples, rate limits (429) and the diagnostics log: [docs/reference.md](docs/reference.md#troubleshooting).
- For a bug report without the copy-paste legwork, `/opencode-mistral-vibe:report` hands the plugin's diagnostics to the local agent, which drafts the GitHub issue and posts it only after your approval.
- The plugin collects nothing: the diagnostics are assembled in your session, and nothing leaves your machine except the issue you approve.

## Documentation

| Doc                                    | What is inside                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [docs/reference.md](docs/reference.md) | Configuration (the complete options table and examples), runtime resolution, bootstrap and auto-install boundary, process behavior, multiple accounts (namespaces, credential naming, the onboarding flow, the v1.x migration table), all troubleshooting (errors, rate limits, diagnostics log) |
| [docs/internals.md](docs/internals.md) | Architecture (models, billing, credentials flow), multi-account internals (the single provider with account namespaces, the pool, the credential contract), cost reporting, scope and limitations, development and tests                                                                         |

## License

MIT. Vibe is installed separately and remains subject to its own license and service terms.

## Recommended extensions

For agent-driven workflows we recommend the [Plan-Execute-Review skill](https://github.com/AiPrimitivesStudio/Plan-Execute-Review): it takes an idea through planning, execution and an independent review without babysitting the session.

Not using opencode? To serve Mistral Vibe models over an OpenAI-compatible API to any harness that speaks the OpenAI protocol, use the OpenAi-Mistral-Vibe daemon, distributed as the npm package [`@aiprimitivesstudio/openai-mistral-vibe`](https://www.npmjs.com/package/@aiprimitivesstudio/openai-mistral-vibe): run `npx @aiprimitivesstudio/openai-mistral-vibe start` and point any OpenAI client at it.
