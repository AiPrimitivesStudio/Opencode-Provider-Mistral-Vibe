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

### 2. Sign in

Run inside OpenCode:

```text
/opencode-mistral-vibe:accounts login Mistral Vibe
```

A browser opens - sign in with your Mistral Vibe plan account. The command confirms in the session when the login lands. It works on every platform; on Windows it is the only path that can store the login the plugin reads ([why](docs/reference.md#manual-login)).

Upgrading from an earlier version of this plugin? Your existing login keeps working and your main-account model references are unchanged - namespaced references moved, see the [migration table](docs/reference.md#migrating-from-v1x).

### 3. Pick a model and go

`/connect` -> **Mistral Vibe** -> **Use Vibe login** -> pick a model in `/models`. (The connection badge may lag one refresh; reconnecting once clears it sooner.)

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

- The `main` account keeps the original `~/.vibe` login and its unprefixed model ids; a named account serves its models as `<slug>/<model>` (for example `work/mistral-medium-3.5`), with its own card in `/connect`, billed to its own plan. Adding an account never changes an existing model reference.
- Onboard, remove, rename or sign in again with `/opencode-mistral-vibe:accounts add|remove|rename|login` - adding launches the guided sign-in.
- From two accounts on, the `auto/` route appears: every account's authenticated models listed once as `auto/<model>`, the serving account picked per request by remaining budget and rate-limit headroom ([details](docs/reference.md#the-auto-route)).
- Moving from v1.x? Every account now lives inside the one provider as a namespace: the [migration table](docs/reference.md#migrating-from-v1x) maps every reference form.

Store naming, the onboarding flow and the per-account rules: [docs/reference.md](docs/reference.md#multiple-accounts).

## Windows: the OIDC browser-login fix

- On Windows the stock Vibe OIDC browser login cannot store its credential: Credential Manager rejects the token blob ([mistral-vibe#841](https://github.com/mistralai/mistral-vibe/issues/841)).
- This plugin ships the fix, and `/opencode-mistral-vibe:accounts login <account>` is the working login path on Windows.
- A login stored any other way (an API key, or an OIDC token in the OS keyring) does not carry over - sign in once; the [docs](docs/reference.md#manual-login) cover why, and the file-keyring manual login alternative.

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

Based on the original idea of [opencode-with-vibe](https://github.com/ilyhalight/opencode-with-vibe).
