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
[semantic version](https://semver.org/) release, and the release version is
derived from your commit messages. CI therefore rejects pull requests whose
commits do not follow the format:

```
<type>(<scope>)?: <subject>
```

Allowed types: `feat`, `fix`, `chore`, `docs`, `test`, `refactor`, `perf`,
`ci`, `build`, `style`.

The mapping to semantic versioning:

| Your commit                                        | Release bump    |
|---------------------------------------------------|-----------------|
| `BREAKING CHANGE:` footer, or `<type>!:`          | **SEMVER_MAJOR** |
| `feat:`                                           | **SEMVER_MINOR** |
| `fix:`                                            | **SEMVER_PATCH** |
| any other type from the list above                | **SEMVER_PATCH** |

Notes:

- Squash-merging is the default, so your PR title becomes the commit message
  on `main` - write the PR title in the same format.
- The release pipeline (`cd.yml`) reads exactly this mapping; there is no
  version file to bump by hand.
- A short imperative subject line, blank line, then the why.
