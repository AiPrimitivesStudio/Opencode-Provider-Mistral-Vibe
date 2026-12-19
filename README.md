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

or straight from the GitHub repository:

```sh
opencode plugin add "github:AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe#main::path:package"
```

`@latest` rides the newest release, and opencode's update check (about every 24 hours) takes new versions on its own; a pinned version never moves on its own - it changes only when you edit the install spec (see [Pinning a version](#pinning-a-version)).

### 2. Add an account and sign in

Every account is a named account with its own credential store. Run inside OpenCode:

```text
/opencode-mistral-vibe:accounts add Personal
```

The agent adds the config entry and the guided sign-in launches: a browser opens - sign in with your Mistral Vibe plan account. The command confirms in the session when the login lands. It works on every platform. To sign in to a configured account again: `/opencode-mistral-vibe:accounts login Personal`. Already signed in with the `vibe` CLI on this machine? Add the account with `--copy-login` to copy that existing login into the new account's own store before the sign-in - the original store is only ever read, never modified.

Upgrading from an earlier version of this plugin? Every account is now a named account with its own credential store: the plugin no longer reads the original `~/.vibe` login, so sign in fresh into each account's own store (`accounts add <name> --copy-login` copies the existing login over once), and every unprefixed model reference moves - `mistral-vibe/<model>` becomes `mistral-vibe/<slug>/<model>`; see the [migration table](docs/reference.md#migrating-from-v1x).

### 3. Pick a model and go

Sign in: `/connect` -> **Mistral Vibe · <Account>** -> **Sign in to Mistral Vibe** (the card runs the same headless Vibe login as `/opencode-mistral-vibe:accounts login <name>`), then pick a model in `/models`. The card is one ACCOUNT of the single **Mistral Vibe** provider - never connect the built-in **Mistral** provider, which is a different thing and would add a second Mistral entry.

### 4. More (optional)

- Another Vibe plan: `/opencode-mistral-vibe:accounts add Work` - the config entry and the guided sign-in happen for you, and its models appear as `work/<model>` inside the Mistral Vibe provider ([multi-account guide](docs/reference.md#multiple-accounts)).
- Health at a glance: `/opencode-mistral-vibe:status`. Your models with costs: `/opencode-mistral-vibe:models`. Every command: `/opencode-mistral-vibe:help`.

### Pinning a version

Install from a tag (`#v1.1.0::path:package`, or the npm spec with an exact version) to stay on it: the updater never moves a pinned install - it changes only when you edit the install spec yourself. Ride the newest with `@aiprimitivesstudio/opencode-mistral-vibe@latest` or `#latest` - those the update check keeps current. `#main` follows the branch.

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

The only thing that leaves the machine is that one HTTPS call.

## Configuration

All configuration lives in your OpenCode config file (`opencode.json` or `opencode.jsonc`) under the plugin's options - the complete options table and examples: [docs/reference.md](docs/reference.md#configuration).

## Multiple accounts

One provider, several Vibe accounts:

- Every account is a named account with its own credential store (`~/.vibe/file_keyring.<slug>.json`) and serves its models as `<slug>/<model>` (for example `work/mistral-medium-3.5`), with its own card in `/connect`, billed to its own plan. Adding an account never changes an existing account's model references.
- Onboard, remove, rename or sign in again with `/opencode-mistral-vibe:accounts add|remove|rename|login` - adding launches the guided sign-in.
- From two accounts on, the `auto/` route appears: every account's authenticated models listed once as `auto/<model>`, the serving account picked per request by remaining budget and rate-limit headroom ([details](docs/reference.md#the-auto-route)).
- Moving from v1.x? Every account now lives inside the one provider as a namespace: the [migration table](docs/reference.md#migrating-from-v1x) maps every reference form.

Store naming, the onboarding flow and the per-account rules: [docs/reference.md](docs/reference.md#multiple-accounts).

## Update notifications

- A newer plugin version surfaces as a toast at most once every 30 days per client, showing the new version and the upgrade command. On a following install (`@aiprimitivesstudio/opencode-mistral-vibe@latest`, `#latest`, `#main`) the update check then takes the new version on its own; on a pinned install nothing moves by itself - the toast is the whole mechanism, and you take the update by editing the install spec.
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
