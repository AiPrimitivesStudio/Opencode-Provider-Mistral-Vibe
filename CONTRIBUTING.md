# Contributing

Thanks for improving the Mistral Vibe provider for OpenCode. Fork away and
open a pull request - the setup below is all a contribution needs.

## Setup

```sh
git clone https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe.git
cd Opencode-Provider-Mistral-Vibe/package
npm install
```

Requirements: Node.js 22+ and Python 3.12+ on your PATH. No Vibe login, no
API keys, and no Mistral account are needed - the offline test suite is fully
self-contained.

## The gates your PR must pass

CI runs these on every pull request, and they are the same commands locally:

```sh
npm run typecheck      # tsc --noEmit
npm run test:unit      # offline unit suite, no API spend
npm run coverage:unit  # c8 gate: >= 85% lines AND >= 85% branches
```

All three are expected green before review.

The token-spending suites (`npm run test:e2e`, `npm run coverage`) hit the real
Mistral API through the real Vibe plan and are **not** run in CI and are not
required from contributors - the maintainer runs them before releasing.

## Ground rules

- **Test first.** Every behavior change lands with a failing test made green
  by the change. The suite is offline and fast; there is no excuse.
- **Never mask errors.** Any error the user sees must carry its real cause
  (HTTP status, quota, auth, network). Do not replace error text with generic
  "run setup" hints - the existing tests guard this and your PR should add
  to them, not relax them.
- **Do not weaken the coverage gate.** Below 85% lines or branches, add tests
  instead.
- **Keep the plugin self-contained.** Runtime bootstrap, credential handling
  and billing metadata are guarded invariants
  (`call_source = "vibe_code"`, forced OIDC flag, redaction); changes there
  need explicit tests proving the invariant still holds.

## Commit messages are the release policy

This repository releases continuously: every merge to `main` cuts a
[semantic version](https://semver.org/) release, and the version bump is
declared by your commit message. Each commit carries **exactly one** release
token:

| Token in the commit message | Release it cuts |
|-----------------------------|-----------------|
| `SEMVER_MAJOR`              | a major release |
| `SEMVER_MINOR`              | a minor release |
| `SEMVER_PATCH`              | a patch release |

Rules:

- CI rejects pull requests whose commits do not declare exactly one token.
- The release takes the **highest** token among the commits being released.
- Subjects still follow `<type>(<scope>)?: <subject>` with types `feat`,
  `fix`, `chore`, `docs`, `test`, `refactor`, `perf`, `ci`, `build`, `style` -
  for readable history only. The type does **not** determine the bump, and
  `BREAKING CHANGE` footers have no versioning effect: only the token does.
- Squash-merging is the default, so your PR title becomes the commit message
  on `main` - put the token in the title or description accordingly.
- Do not name token values you do not mean inside a commit body; the release
  scanner reads them literally.
