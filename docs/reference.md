# Reference - configuration and troubleshooting

Details that did not belong in the README: how the plugin resolves its Python
runtime, the automatic install and its boundaries, process behavior, and every
troubleshooting surface (real errors, rate limits, the diagnostics log).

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

## Troubleshooting

### Errors are never masked

You see the actual HTTP status, quota or auth error, and when OIDC credential
resolution fails the plugin also reports what it observed on the network -
for example:

```
OidcError: OIDC credential resolution failed; explicitly re-login
(network check to api.mistral.ai:443 failed: gaierror [Errno 11001] getaddrinfo failed)
```

means the machine is offline; "network reachable" in the same message means
the login store needs attention. Re-login always runs through the runtime
actually serving requests (the no-credential message names the exact binary).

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

When the bridge itself fails, it appends a redacted record to
`~/.vibe/opencode-mistral-vibe-errors.log` (rotating: at ~100 KB the file
shifts to `.1`, `.2`, `.3` and the oldest is dropped, so the footprint stays
bounded). Each record holds the traceback, the real HTTP status, the
allowlisted rate-limit response headers and the request URL - enough to see
exactly what Mistral returned without any credential material. The file is
yours to delete at any time; the plugin never reads it back.
