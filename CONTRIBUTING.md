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
ruff check .           # Python lint (pip install ruff; config in ruff.toml)
npm run lint           # JS/TS lint (eslint; config in eslint.config.mjs)
```

All five are expected green before review.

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

## Commit message template

This repository releases continuously: every merge to `main` cuts a
[semantic version](https://semver.org/) release from your commit message.
Every commit in a pull request follows this template - CI rejects commits
that deviate from it:

```
<type>(<scope>)?: <subject>

Optional body: the why behind the change, not the what, wrapped at 100
characters. Skip it when the subject says it all.

SEMVER_PATCH
```

### Subject line

- `<type>` (required, lowercase): `feat`, `fix`, `chore`, `docs`, `test`,
  `refactor`, `perf`, `ci`, `build`, `style`
- `<scope>` (optional, lowercase with `-` and `.`): the area, e.g. `bridge`,
  `runtime`, `ci`
- `<subject>` (required): imperative mood ("add", not "added"), no trailing
  period, at most **72 characters**

### Release token line (required)

The message ends with exactly one of these as a **standalone line**:

| Token line     | Release it cuts |
|----------------|-----------------|
| `SEMVER_MAJOR` | a major release |
| `SEMVER_MINOR` | a minor release |
| `SEMVER_PATCH` | a patch release |

Rules:

- Only a standalone line counts, so mentioning a token in prose has no
  versioning effect; a commit carrying more than one distinct token is
  rejected.
- The release takes the **highest** token among the commits being released.
- Type prefixes are a readability convention only - the token alone decides
  the bump. `BREAKING CHANGE` footers have no versioning effect.

### Pull requests

Squash-merging is the default, so your PR title becomes the commit on
`main`: write the title as the subject line and end the PR description with
the token line.

### Worked example

```
fix(runtime): resolve launcher discovery with the native realpath

The sync realpath keeps 8.3 short path components while production code
uses the native async realpath, which expands them; the test expectations
now use the same resolver as production code.

SEMVER_PATCH
```
